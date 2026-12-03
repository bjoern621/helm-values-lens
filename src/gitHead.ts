import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { inflateSync } from "node:zlib"
import { gitDirsOf, stampsHold } from "./git"
import { mtimeOf } from "./paths"

/** How many annotated tags or symbolic refs a ref may lead through before its commit counts as unknown. */
const MAX_REF_DEPTH = 5

/** The folders under `refs` whose refs Argo CD can name: branches, tags and the branches of each remote. */
const REF_FOLDERS = ["heads", "tags", "remotes"]

/** What a checkout holds: the commit of HEAD, the branch it follows and the refs that name commits. */
export interface CheckoutHead {
    /** The branch that HEAD follows, such as `main`. Undefined for a detached HEAD. */
    branch: string | undefined
    /** The commit of HEAD, in lower case. Undefined on a branch without a commit. */
    commit: string | undefined
    /** Each branch, tag and remote branch by its full name, such as `refs/tags/v1.2.0`. */
    refs: readonly string[]
    /**
     * The commit that a ref points at, through each annotated tag on the way, in lower case.
     * Undefined for a ref that does not exist and for a tag whose object sits in a pack file.
     */
    commitOf(ref: string): string | undefined
}

/** A HEAD read once, with the mtime of each file and folder that a commit, a checkout or a fetch changes. */
export interface CachedHead {
    head: CheckoutHead | undefined
    stamps: Map<string, number>
}

/**
 * Reads HEAD and the refs of a checkout from its Git folder, without a `git` process.
 * A worktree reads its HEAD from its own Git folder and its refs from the folder it shares.
 * `cache` keeps each reading until a file or folder of it changes.
 * Undefined for a folder without `.git`.
 */
export function checkoutHead(
    checkout: string,
    cache: Map<string, CachedHead>
): CheckoutHead | undefined {
    const cached = cache.get(checkout)
    if (cached !== undefined && stampsHold(cached.stamps)) return cached.head
    const read = readHead(checkout)
    cache.set(checkout, read)
    return read.head
}

function readHead(checkout: string): CachedHead {
    const stamps = new Map<string, number>()
    const dotGit = join(checkout, ".git")
    stamps.set(dotGit, mtimeOf(dotGit))
    const dirs = gitDirsOf(checkout)
    if (dirs === undefined) return { head: undefined, stamps }
    const headFile = join(dirs.gitDir, "HEAD")
    const packedFile = join(dirs.commonDir, "packed-refs")
    stamps.set(headFile, mtimeOf(headFile))
    stamps.set(packedFile, mtimeOf(packedFile))
    let head: string
    try {
        head = readFileSync(headFile, "utf8").trim()
    } catch {
        return { head: undefined, stamps }
    }

    const packed = readPackedRefs(packedFile)
    const loose = new Map<string, string>()
    for (const folder of REF_FOLDERS)
        readLooseRefs(join(dirs.commonDir, "refs", folder), `refs/${folder}`, loose, stamps)
    const objects = join(dirs.commonDir, "objects")
    const commitOf = (ref: string, depth = 0): string | undefined => {
        const value = loose.get(ref) ?? packed.refs.get(ref)
        if (value === undefined || depth > MAX_REF_DEPTH) return undefined
        const target = /^ref:\s*(\S+)$/.exec(value)?.[1]
        if (target !== undefined) return commitOf(target, depth + 1)
        if (!ref.startsWith("refs/tags/")) return value
        if (!loose.has(ref) && packed.peeled.has(ref)) return packed.peeled.get(ref)
        const object = peelObject(objects, value)
        if (object !== undefined) return object
        // `fully-peeled` lists the commit of every annotated tag. A packed tag without one points at its commit.
        return !loose.has(ref) && packed.fullyPeeled ? value : undefined
    }

    const symbolic = /^ref:\s*(\S+)$/.exec(head)?.[1]
    let commit: string | undefined
    if (symbolic === undefined) commit = /^[0-9a-f]{40,64}$/i.test(head) ? head : undefined
    else {
        const branchFile = join(dirs.commonDir, ...symbolic.split("/"))
        stamps.set(branchFile, mtimeOf(branchFile))
        commit = commitOf(symbolic)
    }
    return {
        head: {
            branch: symbolic?.replace(/^refs\/heads\//, ""),
            commit: commit?.toLowerCase(),
            refs: [...new Set([...packed.refs.keys(), ...loose.keys()])],
            commitOf: (ref) => commitOf(ref)?.toLowerCase()
        },
        stamps
    }
}

interface PackedRefs {
    refs: Map<string, string>
    /** The commit of each annotated tag, from the `^` line below it. */
    peeled: Map<string, string>
    /** True where the file lists the commit of every annotated tag. */
    fullyPeeled: boolean
}

function readPackedRefs(file: string): PackedRefs {
    const packed: PackedRefs = { refs: new Map(), peeled: new Map(), fullyPeeled: false }
    let text: string
    try {
        text = readFileSync(file, "utf8")
    } catch {
        return packed
    }
    let last: string | undefined
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("#")) packed.fullyPeeled ||= / fully-peeled\b/.test(line)
        else if (line.startsWith("^") && last !== undefined) packed.peeled.set(last, line.slice(1))
        else {
            const match = /^([0-9a-f]{40,64}) (\S+)$/i.exec(line)
            last = match?.[2]
            if (match !== null) packed.refs.set(match[2]!, match[1]!)
        }
    }
    return packed
}

/** Reads each ref file under `dir`, at any depth, as `refs/heads/feature/web` for `heads/feature/web`. Each folder gets a stamp. */
function readLooseRefs(
    dir: string,
    name: string,
    refs: Map<string, string>,
    stamps: Map<string, number>
): void {
    stamps.set(dir, mtimeOf(dir))
    let entries
    try {
        entries = readdirSync(dir, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) readLooseRefs(path, `${name}/${entry.name}`, refs, stamps)
        else if (!entry.name.endsWith(".lock")) {
            try {
                refs.set(`${name}/${entry.name}`, readFileSync(path, "utf8").trim())
            } catch {
                // A ref that vanished since the listing names nothing.
            }
        }
    }
}

/** The commit that a loose object leads to: itself for a commit, the object it names for a tag. Undefined for an object in a pack file. */
function peelObject(objects: string, sha: string, depth = 0): string | undefined {
    if (depth > MAX_REF_DEPTH || !/^[0-9a-f]{40,64}$/i.test(sha)) return undefined
    let data: Buffer
    try {
        data = inflateSync(readFileSync(join(objects, sha.slice(0, 2), sha.slice(2))))
    } catch {
        return undefined
    }
    const header = data.subarray(0, data.indexOf(0)).toString()
    if (header.startsWith("commit ")) return sha
    if (!header.startsWith("tag ")) return undefined
    const target = /^object ([0-9a-f]+)$/m.exec(data.subarray(header.length + 1).toString())?.[1]
    return target === undefined ? undefined : peelObject(objects, target, depth + 1)
}
