import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { isFile, isFolder } from "./paths"

/** How deep `[include] path` may nest, as git limits it. */
const MAX_INCLUDE_DEPTH = 10

/** How many characters of a commit a message shows, as `git log --oneline` does. */
const SHORT_COMMIT_LENGTH = 7

/** The start of `commit` that a message shows. */
export function shortCommit(commit: string): string {
    return commit.slice(0, SHORT_COMMIT_LENGTH)
}

/** One variable of a Git config file, with its section and subsection as git reads them. */
export interface ConfigEntry {
    /** Lower case, such as `remote` or `url`. */
    section: string
    /** Case kept, such as `origin` of `[remote "origin"]`. Undefined for a section without one. */
    subsection: string | undefined
    /** Lower case, such as `url` or `insteadof`. */
    key: string
    value: string
}

/**
 * Reads the variables of a Git config text in their order.
 * It follows git's syntax: quoted values, escapes, `#` and `;` comments and the old `[section.subsection]` form.
 * A key without `=` reads as `true`.
 */
export function parseGitConfig(text: string): ConfigEntry[] {
    const entries: ConfigEntry[] = []
    let section = ""
    let subsection: string | undefined
    const lines = text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index++) {
        let line = lines[index]!
        const header = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/.exec(line)
        if (header !== null) {
            const name = header[1]!
            if (header[2] !== undefined) {
                section = name.toLowerCase()
                subsection = header[2].replace(/\\(.)/g, "$1")
            } else {
                const dot = name.indexOf(".")
                section = (dot < 0 ? name : name.slice(0, dot)).toLowerCase()
                subsection = dot < 0 ? undefined : name.slice(dot + 1).toLowerCase()
            }
            line = header[3]!
        }
        const variable = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(=?)(.*)$/.exec(line)
        if (variable === null || section === "") continue
        let rest = variable[3]!
        // A backslash at the end of a line carries the value on to the next line.
        while (/(^|[^\\])(\\\\)*\\$/.test(rest) && index + 1 < lines.length)
            rest = rest.slice(0, -1) + lines[++index]!
        entries.push({
            section,
            subsection,
            key: variable[1]!.toLowerCase(),
            value: variable[2] === "=" ? configValue(rest) : "true"
        })
    }
    return entries
}

/** Reads a value after `=`: quotes drop out, escapes resolve and a comment outside quotes ends it. */
function configValue(raw: string): string {
    let value = ""
    let quoted = false
    let pendingSpace = ""
    for (let at = 0; at < raw.length; at++) {
        const char = raw[at]!
        if (char === "\\") {
            const next = raw[++at] ?? ""
            value += pendingSpace + ({ n: "\n", t: "\t", b: "\b" }[next] ?? next)
            pendingSpace = ""
        } else if (char === '"') {
            value += pendingSpace
            pendingSpace = ""
            quoted = !quoted
        } else if (!quoted && (char === "#" || char === ";")) {
            break
        } else if (!quoted && /\s/.test(char)) {
            if (value !== "") pendingSpace += char
        } else {
            value += pendingSpace + char
            pendingSpace = ""
        }
    }
    return value
}

/** A config file with every file that its `[include] path` entries pull in, in the order that git reads them. */
interface ReadConfig {
    entries: ConfigEntry[]
    /** Every file read or looked for, with its mtime, or -1 for a file that does not exist. */
    stamps: Map<string, number>
}

function readConfigFile(file: string, home: string, read: ReadConfig, depth = 0): void {
    read.stamps.set(file, mtimeOf(file))
    let text: string
    try {
        text = readFileSync(file, "utf8")
    } catch {
        return
    }
    for (const entry of parseGitConfig(text)) {
        read.entries.push(entry)
        if (
            entry.section === "include" &&
            entry.subsection === undefined &&
            entry.key === "path" &&
            depth < MAX_INCLUDE_DEPTH
        )
            readConfigFile(includedFile(entry.value, file, home), home, read, depth + 1)
    }
}

/** Resolves the path of `[include] path` as git does: `~/` from the home folder, a relative path from the folder of the including file. */
function includedFile(path: string, from: string, home: string): string {
    if (path.startsWith("~/")) return join(home, path.slice(2))
    return resolve(dirname(from), path)
}

export function mtimeOf(file: string): number {
    try {
        return statSync(file).mtimeMs
    } catch {
        return -1
    }
}

/** True while each file or folder keeps the mtime it had when read, -1 standing for one that did not exist. */
export function stampsHold(stamps: ReadonlyMap<string, number>): boolean {
    for (const [file, stamp] of stamps) if (mtimeOf(file) !== stamp) return false
    return true
}

/** A rule of `url.<base>.insteadOf`: a URL that starts with `prefix` gets that prefix replaced by `base`. */
export interface InsteadOf {
    base: string
    prefix: string
}

function insteadOfRules(entries: readonly ConfigEntry[]): InsteadOf[] {
    return entries.flatMap((entry) =>
        entry.section === "url" && entry.subsection !== undefined && entry.key === "insteadof"
            ? [{ base: entry.subsection, prefix: entry.value }]
            : []
    )
}

/**
 * Rewrites a URL with the rule of the longest matching prefix, as git does for a remote.
 * A URL that no rule matches stays as it is.
 */
export function applyInsteadOf(url: string, rules: readonly InsteadOf[]): string {
    let best: InsteadOf | undefined
    for (const rule of rules)
        if (url.startsWith(rule.prefix) && rule.prefix.length > (best?.prefix.length ?? -1))
            best = rule
    return best === undefined ? url : best.base + url.slice(best.prefix.length)
}

/**
 * The global config files of git in the order that git reads them.
 * `GIT_CONFIG_GLOBAL` takes the place of both, as it does for git.
 */
function globalConfigFiles(env: NodeJS.ProcessEnv): { files: string[]; home: string } {
    const home = env.HOME ?? homedir()
    if (env.GIT_CONFIG_GLOBAL !== undefined) return { files: [env.GIT_CONFIG_GLOBAL], home }
    const xdg = env.XDG_CONFIG_HOME || join(home, ".config")
    return { files: [join(xdg, "git", "config"), join(home, ".gitconfig")], home }
}

let globalRules: { key: string; stamps: Map<string, number>; rules: InsteadOf[] } | undefined

/**
 * The `insteadOf` rules of the global Git config, read again once a file of it changes, appears or vanishes.
 * The system config and `[includeIf]` stay out.
 */
export function globalInsteadOf(env: NodeJS.ProcessEnv = process.env): InsteadOf[] {
    const { files, home } = globalConfigFiles(env)
    const key = JSON.stringify([files, home])
    if (globalRules !== undefined && globalRules.key === key && stampsHold(globalRules.stamps))
        return globalRules.rules
    const read: ReadConfig = { entries: [], stamps: new Map() }
    for (const file of files) readConfigFile(file, home, read)
    globalRules = { key, stamps: read.stamps, rules: insteadOfRules(read.entries) }
    return globalRules.rules
}

/** The Git folder of a checkout and the folder that holds its config and refs, which a worktree shares with its main checkout. */
export interface GitDirs {
    gitDir: string
    commonDir: string
}

/**
 * Finds the Git folder of a checkout.
 * A worktree or a submodule names its Git folder in a `.git` file.
 * A worktree names the shared folder in `commondir`.
 */
export function gitDirsOf(checkout: string): GitDirs | undefined {
    const dotGit = join(checkout, ".git")
    try {
        if (isFolder(dotGit)) return { gitDir: dotGit, commonDir: dotGit }
        const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"))?.[1]
        if (named === undefined) return undefined
        const gitDir = resolve(checkout, named)
        const common = join(gitDir, "commondir")
        const commonDir = isFile(common)
            ? resolve(gitDir, readFileSync(common, "utf8").trim())
            : gitDir
        return { gitDir, commonDir }
    } catch {
        return undefined
    }
}

/** The remote URLs of a checkout and the `insteadOf` rules of its own config. */
interface LocalRemotes {
    stamps: Map<string, number>
    urls: string[]
    rules: InsteadOf[]
}

const localRemotes = new Map<string, LocalRemotes>()

/**
 * The remote URLs of a checkout as git uses them: each `url` and `pushurl`, rewritten by the longest `insteadOf` prefix of its own config or the global one.
 * The URL as written stays in the list as well.
 * Reading the files spares a `git` process per checkout, which held the extension host on each start.
 */
export function remotesOf(checkout: string, env: NodeJS.ProcessEnv = process.env): string[] {
    const dirs = gitDirsOf(checkout)
    if (dirs === undefined) return []
    let local = localRemotes.get(checkout)
    if (local === undefined || !stampsHold(local.stamps)) {
        const read: ReadConfig = { entries: [], stamps: new Map() }
        readConfigFile(join(dirs.commonDir, "config"), globalConfigFiles(env).home, read)
        local = {
            stamps: read.stamps,
            urls: remoteURLsOf(read.entries),
            rules: insteadOfRules(read.entries)
        }
        localRemotes.set(checkout, local)
    }
    const rules = [...local.rules, ...globalInsteadOf(env)]
    return [...new Set(local.urls.flatMap((url) => [applyInsteadOf(url, rules), url]))]
}

/** The `url` and `pushurl` of each `[remote "…"]` section of a Git config. */
export function remoteURLs(config: string): string[] {
    return remoteURLsOf(parseGitConfig(config))
}

function remoteURLsOf(entries: readonly ConfigEntry[]): string[] {
    return entries.flatMap((entry) =>
        entry.section === "remote" &&
        entry.subsection !== undefined &&
        (entry.key === "url" || entry.key === "pushurl")
            ? [entry.value]
            : []
    )
}
