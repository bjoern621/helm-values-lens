import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { mkdir, readdir, readFile, stat, utimes } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import { promisify } from "node:util"
import { type CheckoutOf, normalizeRepoURL } from "./argo"
import { PULL_RETRY_DELAY_MS, safeName } from "./chart"
import type { CheckoutHead } from "./gitHead"
import { isMissingProgram } from "./helmBinary"
import { isInside } from "./paths"
import { clock, durationSince, type Log, SILENT } from "./log"
import { dropStalePartials, moveIntoPlace, partialPath, removeTree } from "./move"
import {
    differsFromCheckout,
    type GitRevision,
    type MirrorRefs,
    resolveRevision,
    revisionText
} from "./revision"

const run = promisify(execFile)

/**
 * How long a mirror counts as fresh after a fetch, across restarts of VS Code.
 * A branch moves on in the cache once a discovery after a save finds the mirror older than this, and on `Reload Releases`.
 */
export const GIT_FETCH_INTERVAL_MS = 10 * 60_000

/** How long a clone or a fetch may take before it counts as failed. A host out of reach would otherwise hold its releases for minutes. */
const GIT_NETWORK_TIMEOUT_MS = 120_000

/** How long a command on the mirror alone may take, such as writing out the files of a commit. */
const GIT_LOCAL_TIMEOUT_MS = 60_000

/** The most output that `git for-each-ref` may write, for a mirror with many tags and pull request refs. */
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

/**
 * A commit folder or a mirror that no window used for this long gets deleted.
 * Every workspace shares the folder. None knows which revisions the others read.
 */
export const GIT_UNUSED_LIFETIME_MS = 30 * 24 * 60 * 60_000

/**
 * How many times a fetch runs while another git process holds a lock on the mirror.
 * Two windows that fetch one mirror at once clash on its refs.
 * The second try of the later one finds the refs moved on.
 */
const GIT_LOCK_MAX_TRIES = 3

/** The wait before each further try of a fetch that met a lock. */
const GIT_LOCK_RETRY_WAIT_MS = 2_000

/**
 * How long a mirror waits for its next fetch after each try met a lock, such as one that a crashed git process left behind.
 * The lock says nothing about the remote, which a failure waits `PULL_RETRY_DELAY_MS` for.
 */
export const GIT_LOCK_RETRY_DELAY_MS = 60_000

/** What git writes where another git process holds a lock on a file or a ref that it has to change. */
const LOCKED_FILE = /Unable to create '([^']+\.lock)': File exists/
const MOVED_REF = /cannot lock ref '([^']+)': is at [0-9a-f]+ but expected/

/** How many characters of a commit a message shows, as `git log --oneline` does. */
const SHORT_COMMIT_LENGTH = 7

/**
 * Keeps git from asking on a terminal or in a window, which nobody answers from the extension host.
 * Credentials come from the credential helper or the SSH agent that git and ssh find on their own.
 * `ext::` and other transports that run a command stay refused.
 * A Git LFS file stays a pointer, as Argo CD checks it out without `lfs`.
 */
const GIT_ENV: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh",
    GIT_LFS_SKIP_SMUDGE: "1",
    // `gitReason` matches the English messages of git.
    LC_ALL: "C"
}

/** git did not start: no program named `git` on the PATH of VS Code. */
export class GitNotFoundError extends Error {
    constructor() {
        super("git did not start. Install Git and put it on the PATH of VS Code.")
    }
}

/** What the cache knows of a source at a revision. */
export type GitAnswer =
    | { kind: "ready"; dir: string; commit: string }
    | { kind: "failed"; reason: string }
    | { kind: "pending" }

/** What `state.json` keeps of a repository across restarts. */
interface RepoState {
    /** The URL as the first source that asked for the repository wrote it, which git clones. */
    url: string
    /** When the last clone or fetch succeeded. 0 before the first. */
    fetchedAt: number
    /** When a discovery last read the repository, for `prune`. */
    usedAt: number
    /**
     * The last clone or fetch that failed, which no try repeats before `retryAt`.
     * Without `retryAt`, the next try waits for `PULL_RETRY_DELAY_MS` after `at`.
     */
    failure?: { at: number; message: string; retryAt?: number }
}

interface Known {
    answer: GitAnswer
    /** The `fetchedAt` of the mirror that the answer came from. A fetch since then makes it stale. */
    fetchedAt: number
}

interface Wanted {
    url: string
    revisions: Map<string, GitRevision>
}

/**
 * Keeps a bare mirror of each Git repository that a source names and the files of each commit that a source reads.
 * The folder layout under `root`: `<repository>/mirror.git` and `<repository>/commits/<commit>/`.
 * `lookup` answers at once from memory and notes each revision that it cannot answer yet.
 * `fetchPending` clones, fetches and writes out what the lookups noted.
 */
export class GitCache {
    private states: Record<string, RepoState> | undefined
    /** The answer of each revision by repository key and revision key. */
    private readonly known = new Map<string, Map<string, Known>>()
    private readonly wanted = new Map<string, Wanted>()
    /** The refresh of each repository in flight, which a later refresh of the same repository waits for. */
    private readonly refreshing = new Map<string, Promise<void>>()
    /** The commit folders being written, so that two sources of one commit share one export. */
    private readonly exporting = new Map<string, Promise<void>>()
    /** The repositories that fetch on their next refresh whatever their age, after `forget`. */
    private readonly forced = new Set<string>()
    /** The commit folders that this window marked as used, once per folder. */
    private readonly touched = new Set<string>()
    private pruned = false

    constructor(
        readonly root: string,
        private readonly now: () => number = Date.now,
        /** Waits between the tries of a fetch that met a lock. */
        private readonly wait: (ms: number) => Promise<void> = (ms) =>
            new Promise((resolve) => setTimeout(resolve, ms))
    ) {}

    /**
     * Answers from memory where the source at `revision` reads its files.
     * A revision without an answer, and with `refresh` one resolved from a mirror older than `GIT_FETCH_INTERVAL_MS`, comes back pending and waits for `fetchPending`.
     * A repository whose clone failed answers with the failure until the next try, `PULL_RETRY_DELAY_MS` later.
     */
    lookup(repoURL: string, revision: GitRevision, refresh = false): GitAnswer {
        const key = normalizeRepoURL(repoURL)
        if (key === "" || repoURL.trim().startsWith("-"))
            return { kind: "failed", reason: `${repoURL} names no Git repository` }
        // The mirror and state.json would keep the URL, and with it the password, on disk.
        if (/^[a-z+]+:\/\/[^@/]*:[^@/]*@/i.test(repoURL.trim()))
            return {
                kind: "failed",
                reason: `${displayURL(repoURL)} carries a password, which the Git cache keeps off the disk. Give it to git through a credential helper and leave it out of the URL`
            }
        const state = this.stateOf(key)
        const known = this.known.get(key)?.get(revisionKey(revision))
        if (known !== undefined && known.fetchedAt === (state?.fetchedAt ?? 0)) {
            const stale =
                refresh &&
                state !== undefined &&
                this.now() - state.fetchedAt >= GIT_FETCH_INTERVAL_MS &&
                !this.backedOff(state)
            if (!stale) return known.answer
        }
        if (state !== undefined && state.fetchedAt === 0 && this.backedOff(state))
            return { kind: "failed", reason: retryText(state.failure!) }
        let wanted = this.wanted.get(key)
        if (wanted === undefined)
            this.wanted.set(key, (wanted = { url: repoURL, revisions: new Map() }))
        wanted.revisions.set(revisionKey(revision), revision)
        return { kind: "pending" }
    }

    /** Whether a lookup since the last `fetchPending` came back pending. */
    hasPending(): boolean {
        return this.wanted.size > 0
    }

    /**
     * Clones, fetches and writes out each revision that a lookup could not answer, so that the next lookup answers it.
     * Waits as well for the refreshes that an earlier call started, which may hold a revision that a lookup since then asked for.
     * `onFetch` gets each clone, fetch and export with the name of the repository, such as `web` or `web v1.2.0`.
     * A failure ends up in the answer of each revision that it concerns. Nothing throws.
     * Can be called concurrently.
     */
    async fetchPending(
        log: Log = SILENT,
        onFetch?: (name: string, work: Promise<unknown>) => void
    ): Promise<void> {
        const wanted = [...this.wanted]
        this.wanted.clear()
        for (const [key, each] of wanted) {
            const before = this.refreshing.get(key) ?? Promise.resolve()
            const refresh = before
                .then(() => this.refresh(key, each, log, onFetch))
                .catch(() => undefined)
            this.refreshing.set(key, refresh)
            void refresh.then(() => {
                if (this.refreshing.get(key) === refresh) this.refreshing.delete(key)
            })
        }
        await Promise.all(this.refreshing.values())
        if (!this.pruned) {
            this.pruned = true
            void this.prune().catch(() => undefined)
        }
    }

    /** Lets every repository fetch again on its next lookup and forgets the failures, for `Reload Releases`. */
    forget(): void {
        this.known.clear()
        const states = this.readStates()
        for (const [key, state] of Object.entries(states)) {
            this.forced.add(key)
            delete state.failure
        }
        this.writeStates()
    }

    /** True for a path inside the folder of the cache. */
    holds(path: string): boolean {
        return isInside(path, this.root)
    }

    /** The repository and the commit whose folder holds `path`. Undefined for a path outside the commit folders. */
    commitOf(path: string): { url: string; commit: string; dir: string } | undefined {
        const rel = relative(this.root, path)
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined
        const [folder, commits, commit] = rel.split(sep)
        if (commits !== "commits" || commit === undefined || !/^[0-9a-f]{40,64}$/.test(commit))
            return undefined
        const states = this.readStates()
        const key = Object.keys(states).find((each) => safeName(each) === folder)
        if (key === undefined) return undefined
        return { url: states[key]!.url, commit, dir: join(this.root, folder!, commits, commit) }
    }

    /** Deletes each commit folder and each mirror that no window used for `GIT_UNUSED_LIFETIME_MS`. */
    async prune(): Promise<void> {
        const cutoff = this.now() - GIT_UNUSED_LIFETIME_MS
        const states = this.readStates()
        for (const [key, state] of Object.entries(states)) {
            const dir = join(this.root, safeName(key))
            if (state.usedAt < cutoff) {
                delete states[key]
                await removeTree(dir)
                continue
            }
            const commits = join(dir, "commits")
            let names: string[]
            try {
                names = await readdir(commits)
            } catch {
                continue
            }
            for (const name of names) {
                const path = join(commits, name)
                try {
                    if ((await stat(path)).mtimeMs < cutoff) await removeTree(path)
                } catch {
                    // Another window deleted it meanwhile.
                }
            }
        }
        this.writeStates()
    }

    private async refresh(
        key: string,
        wanted: Wanted,
        log: Log,
        onFetch: ((name: string, work: Promise<unknown>) => void) | undefined
    ): Promise<void> {
        const states = this.readStates()
        const state = (states[key] ??= { url: wanted.url, fetchedAt: 0, usedAt: 0 })
        state.usedAt = this.now()
        const dir = join(this.root, safeName(key))
        const mirror = join(dir, "mirror.git")
        const name = repositoryName(key)
        const answer = (revision: string, value: GitAnswer, fetchedAt = state.fetchedAt) => {
            let answers = this.known.get(key)
            if (answers === undefined) this.known.set(key, (answers = new Map()))
            answers.set(revision, { answer: value, fetchedAt })
        }
        let fetched = false
        const sync = async (): Promise<boolean> => {
            const work = this.sync(key, state, mirror, log)
            onFetch?.(name, work)
            try {
                await work
                fetched = true
                return true
            } catch (error) {
                if (error instanceof GitNotFoundError) throw error
                return false
            }
        }
        try {
            const mirrored = existsSync(join(mirror, "HEAD"))
            const due =
                !mirrored ||
                this.forced.has(key) ||
                (this.now() - state.fetchedAt >= GIT_FETCH_INTERVAL_MS && !this.backedOff(state))
            if (due) await sync()
            if (!existsSync(join(mirror, "HEAD"))) {
                const reason = retryText(state.failure ?? { at: this.now(), message: "" })
                for (const revision of wanted.revisions.keys())
                    answer(revision, { kind: "failed", reason })
                return
            }
            let refs = await mirrorRefs(mirror)
            let open = [...wanted.revisions]
            for (let round = 0; open.length > 0; round++) {
                const missing: typeof open = []
                for (const [revisionKey, revision] of open) {
                    const commit = await commitOf(mirror, revision, refs)
                    if (commit === undefined) {
                        missing.push([revisionKey, revision])
                        continue
                    }
                    const commitDir = join(dir, "commits", commit)
                    await this.exported(mirror, commitDir, commit, (work) =>
                        onFetch?.(`${name} ${revisionText(revision)}`, work)
                    )
                    const before = this.known.get(key)?.get(revisionKey)?.answer
                    if (before?.kind !== "ready" || before.commit !== commit)
                        log.info(`${name}: ${revisionText(revision)} resolved to ${commit}`)
                    answer(revisionKey, { kind: "ready", dir: commitDir, commit })
                }
                open = missing
                // A revision that the mirror lacks may have come to the remote since the last fetch.
                if (open.length === 0 || fetched || round > 0 || this.backedOff(state)) break
                if (!(await sync())) break
                refs = await mirrorRefs(mirror)
            }
            for (const [revisionKey, revision] of open)
                answer(revisionKey, {
                    kind: "failed",
                    reason: `${displayURL(state.url)} has no branch, tag or commit that ${revisionText(revision)} names`
                })
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            // Installing git has to work at once, so the answer stays unknown and the next lookup tries again.
            if (error instanceof GitNotFoundError) {
                log.warn(reason)
                for (const revision of wanted.revisions.keys())
                    answer(revision, { kind: "failed", reason }, -1)
                return
            }
            log.warn(`${name}: ${reason}`)
            for (const revision of wanted.revisions.keys())
                answer(revision, { kind: "failed", reason })
        } finally {
            this.writeStates()
        }
    }

    /** Clones the mirror, or fetches into it, and keeps the time or the failure in `state`. Throws the failure. */
    private async sync(key: string, state: RepoState, mirror: string, log: Log): Promise<void> {
        const started = this.now()
        const cloning = !existsSync(join(mirror, "HEAD"))
        const verb = cloning ? "clone" : "fetch"
        log.info(`${cloning ? "Cloning" : "Fetching"} ${displayURL(state.url)}`)
        try {
            if (cloning) {
                const partial = partialPath(mirror)
                await mkdir(join(mirror, ".."), { recursive: true })
                await dropStalePartials(join(mirror, ".."))
                await removeTree(partial)
                await git(
                    ["clone", "--mirror", "--quiet", "--", state.url, partial],
                    GIT_NETWORK_TIMEOUT_MS
                )
                await moveInto(partial, mirror)
            } else {
                await this.fetch(mirror)
            }
            state.fetchedAt = this.now()
            delete state.failure
            this.forced.delete(key)
            log.info(
                `${cloning ? "Cloned" : "Fetched"} ${displayURL(state.url)} in ${durationSince(started)}`
            )
        } catch (error) {
            if (error instanceof GitNotFoundError) throw error
            const message = `${displayURL(state.url)} did not ${verb}: ${gitReason(error)}`
            const retryAt =
                this.now() + (isLockClash(error) ? GIT_LOCK_RETRY_DELAY_MS : PULL_RETRY_DELAY_MS)
            state.failure = { at: this.now(), message, retryAt }
            this.forced.delete(key)
            log.warn(
                `${message} (after ${durationSince(started)}). The next try waits until ${clock(retryAt)} or Reload Releases.${cloning ? "" : " The releases read the mirror as it stands."}`
            )
            throw new Error(message)
        }
    }

    /**
     * Fetches into the mirror and points its HEAD at the default branch of the remote.
     * Tries again while another git process holds a lock on the mirror, up to `GIT_LOCK_MAX_TRIES` times.
     */
    private async fetch(mirror: string): Promise<void> {
        for (let tries = 1; ; tries++) {
            try {
                const head = await remoteHead(mirror)
                await git(
                    ["--git-dir", mirror, "fetch", "--prune", "--quiet", "origin"],
                    GIT_NETWORK_TIMEOUT_MS
                )
                if (head !== undefined) await pointHead(mirror, head)
                return
            } catch (error) {
                if (tries >= GIT_LOCK_MAX_TRIES || !isLockClash(error)) throw error
                await this.wait(GIT_LOCK_RETRY_WAIT_MS)
            }
        }
    }

    /** Writes out the files of `commit` into `commitDir` once, and marks the folder as used once per window. */
    private async exported(
        mirror: string,
        commitDir: string,
        commit: string,
        onExport: (work: Promise<unknown>) => void
    ): Promise<void> {
        if (!existsSync(commitDir)) {
            let work = this.exporting.get(commitDir)
            if (work === undefined) {
                work = this.export(mirror, commitDir, commit).finally(() =>
                    this.exporting.delete(commitDir)
                )
                this.exporting.set(commitDir, work)
                onExport(work)
            }
            await work
        } else if (!this.touched.has(commitDir)) {
            const now = new Date(this.now())
            await utimes(commitDir, now, now).catch(() => undefined)
        }
        this.touched.add(commitDir)
    }

    /**
     * Checks out the tree of `commit` as Argo CD and Flux check it out: `export-ignore` of `.gitattributes` keeps its files, unlike `git archive`.
     * A partial folder takes the files first, so that a failed or a parallel export leaves no half folder under the commit.
     */
    private async export(mirror: string, commitDir: string, commit: string): Promise<void> {
        const partial = partialPath(commitDir)
        const index = `${commitDir}.${process.pid}.index`
        await mkdir(join(commitDir, ".."), { recursive: true })
        await dropStalePartials(join(commitDir, ".."))
        await removeTree(partial)
        await mkdir(partial)
        try {
            await git(
                [
                    "-c",
                    "core.autocrlf=false",
                    "--git-dir",
                    mirror,
                    "--work-tree",
                    partial,
                    "read-tree",
                    "-u",
                    "--reset",
                    commit
                ],
                GIT_LOCAL_TIMEOUT_MS,
                { GIT_INDEX_FILE: index }
            )
            await moveInto(partial, commitDir)
        } catch (error) {
            await removeTree(partial)
            if (error instanceof GitNotFoundError) throw error
            throw new Error(
                `commit ${commit.slice(0, SHORT_COMMIT_LENGTH)} did not check out: ${gitReason(error)}`
            )
        } finally {
            await removeTree(index)
        }
    }

    private backedOff(state: RepoState): boolean {
        const { failure } = state
        if (failure === undefined) return false
        return this.now() < (failure.retryAt ?? failure.at + PULL_RETRY_DELAY_MS)
    }

    private stateOf(key: string): RepoState | undefined {
        return this.readStates()[key]
    }

    private readStates(): Record<string, RepoState> {
        if (this.states !== undefined) return this.states
        try {
            this.states = JSON.parse(readFileSync(this.statesFile(), "utf8")) as Record<
                string,
                RepoState
            >
        } catch {
            this.states = {}
        }
        return this.states
    }

    private writeStates(): void {
        try {
            mkdirSync(this.root, { recursive: true })
            writeFileSync(this.statesFile(), JSON.stringify(this.readStates()))
        } catch {
            // A state that does not save costs a fetch after the next start.
        }
    }

    private statesFile(): string {
        return join(this.root, "state.json")
    }
}

/**
 * Wraps `checkoutOf` so that a source reads its files from the Git cache where the workspace lacks its repository or holds it at another revision.
 * A source whose checkout holds the revision, or where the checkout cannot tell, keeps reading the workspace.
 * A revision that the cache has not answered yet calls `onPending` and gets the checkout, or undefined, until `fetchPending` ends.
 * A revision that failed keeps its checkout as well, and `fetchFailure` names the failure.
 */
export function cachedCheckouts(
    base: CheckoutOf,
    cache: GitCache,
    headOf: (checkout: string) => CheckoutHead | undefined,
    refresh: boolean,
    onPending: () => void
): CheckoutOf {
    const failures = new Map<string, string>()
    const lookup = (repoURL: string, revision?: GitRevision) => {
        const checkout = base(repoURL)
        if (revision === undefined) return checkout
        if (checkout !== undefined) {
            const head = headOf(checkout)
            if (head === undefined || !differsFromCheckout(revision, head)) return checkout
        }
        const answer = cache.lookup(repoURL, revision, refresh)
        if (answer.kind === "ready") return answer.dir
        if (answer.kind === "failed") failures.set(failureKey(repoURL, revision), answer.reason)
        else onPending()
        return checkout
    }
    return Object.assign(lookup, {
        ...(base.headOf === undefined ? {} : { headOf: base.headOf }),
        gitCache: true as const,
        fetchFailure: (repoURL: string, revision: GitRevision) =>
            failures.get(failureKey(repoURL, revision))
    })
}

function failureKey(repoURL: string, revision: GitRevision): string {
    return `${normalizeRepoURL(repoURL)}\0${revisionKey(revision)}`
}

/**
 * The folder in the workspace checkout that matches a folder of the Git cache, such as `…/web/charts/api` for `…/commits/<commit>/charts/api`.
 * Undefined for a folder outside the cache and for a repository that the workspace lacks.
 */
export function workspaceTwin(dir: string, cache: GitCache, base: CheckoutOf): string | undefined {
    const found = cache.commitOf(dir)
    if (found === undefined) return undefined
    const checkout = base(found.url)
    return checkout === undefined ? undefined : join(checkout, relative(found.dir, dir))
}

function revisionKey(revision: GitRevision): string {
    return JSON.stringify(revision)
}

/** Reads the branches, tags and other refs of a mirror with the commit of each, and the branch of its HEAD. */
async function mirrorRefs(mirror: string): Promise<MirrorRefs> {
    const listing = await git(
        [
            "--git-dir",
            mirror,
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(*objectname)"
        ],
        GIT_LOCAL_TIMEOUT_MS
    )
    const commits = new Map<string, string>()
    for (const line of listing.split("\n")) {
        const [ref, object, peeled] = line.split("\0")
        if (ref === undefined || object === undefined || object === "") continue
        commits.set(ref, (peeled || object).toLowerCase())
    }
    return { head: await mirrorHead(mirror), commits }
}

/** The branch that HEAD of the mirror names. Undefined for a HEAD that names no branch. */
async function mirrorHead(mirror: string): Promise<string | undefined> {
    try {
        return /^ref:\s*(\S+)/.exec(await readFile(join(mirror, "HEAD"), "utf8"))?.[1]
    } catch {
        return undefined
    }
}

/**
 * The branch that HEAD of the remote names, such as `refs/heads/main`, which Argo CD reads through `ls-remote` for an empty revision and `HEAD`.
 * `git clone --mirror` sets HEAD of the mirror once.
 * A fetch with git 2.47 or earlier leaves it there after the remote changes its default branch.
 * Undefined for a remote without a branch at HEAD, such as an empty one.
 */
async function remoteHead(mirror: string): Promise<string | undefined> {
    const listing = await git(
        ["--git-dir", mirror, "ls-remote", "--symref", "origin", "HEAD"],
        GIT_NETWORK_TIMEOUT_MS
    )
    return /^ref: (refs\/\S+)\tHEAD$/m.exec(listing)?.[1]
}

/** Points HEAD of the mirror at `ref`, where it names another branch. */
async function pointHead(mirror: string, ref: string): Promise<void> {
    if ((await mirrorHead(mirror)) === ref) return
    await git(["--git-dir", mirror, "symbolic-ref", "HEAD", ref], GIT_LOCAL_TIMEOUT_MS)
}

/**
 * The full commit that a revision names in the mirror, the start of a commit completed by the objects of the mirror.
 * Undefined for a revision that names nothing the mirror holds.
 */
async function commitOf(
    mirror: string,
    revision: GitRevision,
    refs: MirrorRefs
): Promise<string | undefined> {
    const resolved = resolveRevision(revision, refs)
    if (resolved === undefined) return undefined
    const wanted = "commit" in resolved ? resolved.commit : resolved.abbreviated
    try {
        const commit = await git(
            [
                "--git-dir",
                mirror,
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                `${wanted}^{commit}`
            ],
            GIT_LOCAL_TIMEOUT_MS
        )
        return commit.trim().toLowerCase() || undefined
    } catch (error) {
        if (error instanceof GitNotFoundError) throw error
        return undefined
    }
}

/** Moves a finished folder into place. A folder that another window put there first stays, since that window may read it, and the copy goes. */
async function moveInto(partial: string, target: string): Promise<void> {
    if (existsSync(target)) await removeTree(partial)
    else await moveIntoPlace(partial, target)
}

/** Runs git with `GIT_ENV` and hands back its output. A missing git throws `GitNotFoundError`. */
async function git(args: string[], timeout: number, env: NodeJS.ProcessEnv = {}): Promise<string> {
    const { GIT_ASKPASS: _askpass, ...inherited } = process.env
    try {
        const { stdout } = await run("git", args, {
            timeout,
            maxBuffer: GIT_MAX_OUTPUT_BYTES,
            env: { ...inherited, ...GIT_ENV, ...env },
            windowsHide: true
        })
        return stdout
    } catch (error) {
        if (isMissingProgram(error)) throw new GitNotFoundError()
        throw error
    }
}

/** True where git failed on a lock that another git process holds on the mirror, which says nothing about the remote. */
export function isLockClash(error: unknown): boolean {
    const { stderr } = error as { stderr?: string }
    return stderr !== undefined && (LOCKED_FILE.test(stderr) || MOVED_REF.test(stderr))
}

/** Names why git failed in words that point at the fix, such as missing credentials. */
export function gitReason(error: unknown): string {
    const { stderr, killed } = error as { stderr?: string; killed?: boolean }
    if (killed === true) return `no answer within ${GIT_NETWORK_TIMEOUT_MS / 1000} s`
    const text = stderr ?? String(error)
    if (
        /terminal prompts disabled|could not read (Username|Password)|Authentication failed|Permission denied \(publickey|Host key verification failed|HTTP Basic: Access denied|returned error: 40[13]/i.test(
            text
        )
    )
        return "git has no credentials that the server accepts. Store them with a credential helper or load the SSH key into the SSH agent, then run Reload Releases"
    const lockFile = LOCKED_FILE.exec(text)?.[1]
    if (lockFile !== undefined)
        return `git found the lock file ${lockFile}, which another git process holds or a crashed one left behind. Delete it once no git process runs on the mirror`
    const movedRef = MOVED_REF.exec(text)?.[1]
    if (movedRef !== undefined)
        return `another git process moved ${movedRef} in the mirror at the same time`
    const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
    // The first fatal line names the cause. The lines after it, such as "Please make sure you have the correct access rights", repeat a generic hint.
    const fatal = lines.find((line) => /^(fatal|error):/.test(line)) ?? lines.at(-1)
    return fatal?.replace(/^(fatal|error):\s*/, "") ?? "git failed without a message"
}

/** A URL without the user name or the token that it may carry, for a log line or a message. */
function displayURL(url: string): string {
    return url.replace(/^([a-z+]+:\/\/)[^@/]+@/i, "$1")
}

/** The last segment of a repository key, such as `web` for `git.example.com/team/web`. */
function repositoryName(key: string): string {
    return key.split("/").at(-1) ?? key
}

function retryText(failure: { at: number; message: string }): string {
    return `${failure.message}. Last try at ${clock(failure.at)}. Reload Releases tries again.`
}
