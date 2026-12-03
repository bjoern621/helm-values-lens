import { randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import { cp, readdir, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"

/**
 * The codes of a rename that Windows refuses while another process holds a file inside open, such as a virus scanner or the search indexer.
 * The lock goes away once that process lets go, mostly within a second.
 */
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

/** The wait before the second try of a refused rename. Each later wait doubles it. */
export const MOVE_FIRST_RETRY_DELAY_MS = 50

/** How long the tries of a refused rename may wait in all before the move copies in place of renaming. */
export const MOVE_RETRY_DURATION_MS = 5_000

/** How often a removal tries again where Windows refuses it, waiting `REMOVE_RETRY_DELAY_MS` longer before each try. */
const REMOVE_MAX_RETRIES = 5
const REMOVE_RETRY_DELAY_MS = 100

/**
 * How old a partial download or render gets before it counts as left behind by a window that closed or crashed mid-write.
 * A download runs for `PULL_TIMEOUT_MS` at most.
 */
export const PARTIAL_LIFETIME_MS = 60 * 60_000

/** The steps of a move on the file system, which a test replaces to refuse a step. */
export interface MoveSteps {
    rename(from: string, to: string): Promise<void>
    copy(from: string, to: string): Promise<void>
    /** Removes a file or a folder with all it holds. A missing path counts as removed. */
    remove(path: string): Promise<void>
    isFolder(path: string): Promise<boolean>
    wait(ms: number): Promise<void>
}

const DISK: MoveSteps = {
    rename,
    copy: (from, to) => cp(from, to, { recursive: true, force: true }),
    remove: removeTree,
    isFolder: async (path) => (await stat(path)).isDirectory(),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}

/** Thrown by `moveIfFree` where `to` exists, such as a download that another window put in place first. */
export class TargetTakenError extends Error {
    constructor(readonly target: string) {
        super(`${target} exists`)
    }
}

/**
 * Moves a file or a folder to `to`, replacing what `to` holds.
 * A file replaces `to` in one step. A reader of `to` never sees half a file.
 * A folder replaces `to` by removing it first, since a rename cannot replace a folder.
 * A rename that Windows refuses for a lock gets tried again for up to `MOVE_RETRY_DURATION_MS`, then the move copies `from` and removes it.
 * Where the move fails, it removes `from` and a half copy at `to`, then throws the error.
 */
export function moveIntoPlace(from: string, to: string, steps: MoveSteps = DISK): Promise<void> {
    return move(from, to, steps, true)
}

/**
 * Like `moveIntoPlace`, for a `to` that does not exist.
 * Where `to` exists, or another process puts it in place during the move, it removes `from` and throws `TargetTakenError`.
 * The folder at `to` stays as it is, since another window may read it.
 */
export function moveIfFree(from: string, to: string, steps: MoveSteps = DISK): Promise<void> {
    return move(from, to, steps, false)
}

async function move(from: string, to: string, steps: MoveSteps, replace: boolean): Promise<void> {
    try {
        if (replace) {
            if (await steps.isFolder(from)) await steps.remove(to)
        } else if (await taken(to, steps)) {
            throw new TargetTakenError(to)
        }
        if (await renamed(from, to, steps, replace)) return
        if (!replace && (await taken(to, steps))) throw new TargetTakenError(to)
        try {
            await steps.copy(from, to)
        } catch (error) {
            // A half copy of a chart may hold its Chart.yaml, which marks a download as complete.
            await steps.remove(to).catch(() => undefined)
            throw error
        }
    } catch (error) {
        await steps.remove(from).catch(() => undefined)
        throw error
    }
    // `to` holds the copy. A source that stays locked gets removed by `dropStalePartials` later.
    await steps.remove(from).catch(() => undefined)
}

/**
 * Renames `from` to `to`, trying again while Windows refuses it for a lock. Returns false once the tries ran out.
 * Without `replace`, a refusal while `to` exists throws `TargetTakenError`.
 * Linux refuses to rename onto a folder that holds files, Windows onto any folder.
 */
async function renamed(
    from: string,
    to: string,
    steps: MoveSteps,
    replace: boolean
): Promise<boolean> {
    let delay = MOVE_FIRST_RETRY_DELAY_MS
    let waited = 0
    for (;;) {
        try {
            await steps.rename(from, to)
            return true
        } catch (error) {
            if (!replace && (await taken(to, steps))) throw new TargetTakenError(to)
            if (!BUSY_CODES.has(String((error as { code?: unknown }).code))) throw error
            if (waited + delay > MOVE_RETRY_DURATION_MS) return false
        }
        await steps.wait(delay)
        waited += delay
        delay *= 2
    }
}

function taken(path: string, steps: MoveSteps): Promise<boolean> {
    return steps.isFolder(path).then(
        () => true,
        () => false
    )
}

/** Removes a file or a folder with all it holds, trying again for a while where Windows refuses it for a lock. */
export function removeTree(path: string): Promise<void> {
    return rm(path, {
        recursive: true,
        force: true,
        maxRetries: REMOVE_MAX_RETRIES,
        retryDelay: REMOVE_RETRY_DELAY_MS
    })
}

/**
 * Like `removeTree`, for a removal that has to finish before the next write to that path, such as a records file.
 * It blocks the thread while it waits for Windows to let go of a lock.
 */
export function removeTreeSync(path: string): void {
    rmSync(path, {
        recursive: true,
        force: true,
        maxRetries: REMOVE_MAX_RETRIES,
        retryDelay: REMOVE_RETRY_DELAY_MS
    })
}

/** Marks the partials of this load of the module, apart from those of another window or of a test that loads it afresh. */
const WRITER = `${process.pid}-${randomBytes(3).toString("hex")}`

/** Ends the name of each partial, which `dropStalePartials` looks for. */
export const PARTIAL_SUFFIX = ".partial"

let partials = 0

/**
 * The path that a download or a write for `target` goes to before it moves to `target`.
 * Each call hands out a path of its own, since windows of VS Code share the cache.
 * One window may run two writes of one target at once as well.
 * Two writes on one path would remove or move each other's.
 */
export function partialPath(target: string): string {
    partials += 1
    return `${target}.${WRITER}-${partials}${PARTIAL_SUFFIX}`
}

/** Removes each partial download or write in `dir` older than `PARTIAL_LIFETIME_MS`. A partial that another window removes meanwhile gets skipped. */
export async function dropStalePartials(dir: string, now = Date.now()): Promise<void> {
    let names: string[]
    try {
        names = await readdir(dir)
    } catch {
        return
    }
    for (const name of names) {
        if (!name.endsWith(PARTIAL_SUFFIX)) continue
        const path = join(dir, name)
        try {
            if ((await stat(path)).mtimeMs < now - PARTIAL_LIFETIME_MS) await removeTree(path)
        } catch {
            continue
        }
    }
}
