import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { mkdir, readdir, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { sha256 } from "./hash"
import { clock, durationSince } from "./log"
import {
    dropStalePartials,
    moveIfFree,
    moveIntoPlace,
    PARTIAL_SUFFIX,
    partialPath,
    removeTree,
    removeTreeSync,
    TargetTakenError
} from "./move"

/** The folder of each cache under `storage`, the global storage of the extension that every window and workspace shares. */
export function cacheFolders(storage: string) {
    return {
        /** Downloaded charts, version ranges, dependency builds and the records of their failures. */
        charts: join(storage, "charts"),
        /** Packaged dependencies under `charts/` of a chart, unpacked. */
        dependencies: join(storage, "dependencies"),
        /** The output of `helm template` for each release. */
        renders: join(storage, "renders"),
        /** A mirror and the files of each commit read, per Git repository. */
        git: join(storage, "git"),
        /** The releases that the last read found, per set of workspace folders. */
        releases: join(storage, "releases")
    }
}

/**
 * Hands out a partial path for `target`, after creating the folder of `target` and removing the partials in it that a closed window left behind.
 * The partial path does not exist yet.
 * The caller fills it and moves it to `target` with `placeInto`, or removes it.
 */
export async function freshPartial(target: string): Promise<string> {
    const parent = dirname(target)
    await mkdir(parent, { recursive: true })
    await dropStalePartials(parent)
    return partialPath(target)
}

/**
 * Moves `from` to `target`.
 * Without `isComplete`, `from` replaces `target`.
 * With it, a `target` that it accepts stays, since another window may read it. `from` goes.
 * Such a window may put `target` in place while this move runs: the move then counts as done.
 * A `target` that `isComplete` refuses, such as one that an older version of the extension left half written, gets replaced.
 */
export async function placeInto(
    from: string,
    target: string,
    isComplete?: (target: string) => boolean
): Promise<void> {
    if (isComplete?.(target) === true) {
        await removeTree(from)
        return
    }
    try {
        if (isComplete === undefined || existsSync(target)) await moveIntoPlace(from, target)
        else await moveIfFree(from, target)
    } catch (error) {
        await removeTree(from)
        if (!(error instanceof TargetTakenError) || isComplete?.(target) !== true) throw error
    }
}

/**
 * Marks an entry of the cache as read for `pruneUnread`, which goes by the modification time.
 * Another window may have deleted the entry meanwhile.
 */
export function touch(path: string, now = Date.now()): void {
    const time = new Date(now)
    try {
        utimesSync(path, time, time)
    } catch {
        return
    }
}

/**
 * Deletes each entry in `dir` that nobody wrote or touched for `lifetimeMs`.
 * `among` limits the prune to the entries whose name it accepts.
 * A partial stays for `dropStalePartials`.
 * An entry that another window deletes or replaces meanwhile gets skipped.
 */
export async function pruneUnread(
    dir: string,
    lifetimeMs: number,
    now = Date.now(),
    among: (name: string) => boolean = () => true
): Promise<void> {
    let names: string[]
    try {
        names = await readdir(dir)
    } catch {
        return
    }
    for (const name of names) {
        if (name.endsWith(PARTIAL_SUFFIX) || !among(name)) continue
        const path = join(dir, name)
        try {
            if ((await stat(path)).mtimeMs < now - lifetimeMs) await removeTree(path)
        } catch {
            continue
        }
    }
}

/**
 * Writes an entry of the cache at `target`: `fill` writes a partial path, which then moves to `target` with `placeInto`.
 * A reader of `target` sees the whole entry or none, in this window and in every other.
 * Where `fill` fails, the partial goes and the error gets thrown.
 */
export async function writeIntoPlace(
    target: string,
    fill: (partial: string) => Promise<void>,
    isComplete?: (target: string) => boolean
): Promise<void> {
    const partial = await freshPartial(target)
    try {
        await fill(partial)
    } catch (error) {
        await removeTree(partial)
        throw error
    }
    await placeInto(partial, target, isComplete)
}

/**
 * How long a failed download, clone or fetch stays failed before the next try, across restarts of VS Code.
 * A registry out of reach, such as one behind a VPN, would otherwise hold every start for the timeout of helm or git.
 */
export const PULL_RETRY_DELAY_MS = 60 * 60_000

/** A download, clone or fetch that failed, kept on disk until its next try. */
export interface Failure {
    at: number
    message: string
    /** When the next try may run. Without it, the next try waits `PULL_RETRY_DELAY_MS` after `at`. */
    retryAt?: number
}

/** When the next try after `failure` may run. */
export function retryAt(failure: Failure): number {
    return failure.retryAt ?? failure.at + PULL_RETRY_DELAY_MS
}

/** Tells whether `failure` still holds at `now`, so that no try runs. */
export function backedOff(failure: Failure | undefined, now = Date.now()): boolean {
    return failure !== undefined && now < retryAt(failure)
}

/** The message of a failure that still holds, with the time of its try and the way to try again. */
export function retryText(failure: Failure): string {
    return `${failure.message}. Last try at ${clock(failure.at)}. Reload Releases tries again.`
}

/** The log line of a fresh failure: its message, how long the try since `started` ran and when the next try may run. */
export function failedTryLine(failure: Failure, started: number): string {
    return `${failure.message} (after ${durationSince(started)}). The next try waits until ${clock(retryAt(failure))} or Reload Releases.`
}

/**
 * The longest folder name in the cache, below the 255 bytes that common file systems take.
 * The name of a dependency of a dependency holds the path of its parent's folder in the cache.
 */
const MAX_NAME_LENGTH = 200

/** A folder name for `text`, such as a URL or a path. A longer one keeps its start and ends on a hash of the whole text. */
export function safeName(text: string): string {
    const name = text.replace(/^[a-z]+:\/\//, "").replace(/[^\w.-]+/g, "_")
    if (name.length <= MAX_NAME_LENGTH) return name
    const hash = sha256(text, 16)
    return `${name.slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`
}

/**
 * Runs `work` for `key`, or hands out the run for `key` that `inFlight` holds, so that callers that ask for one entry at once share one download or write.
 * The run leaves `inFlight` once it settles, so that a later call runs `work` again.
 */
export function shared<T>(
    inFlight: Map<string, Promise<T>>,
    key: string,
    work: () => Promise<T>
): Promise<T> {
    const running = inFlight.get(key)
    if (running !== undefined) return running
    const run = work().finally(() => inFlight.delete(key))
    inFlight.set(key, run)
    return run
}

/** The JSON value in the file `path`. A missing file or one that does not parse gives `undefined`. */
export function readJson<T>(path: string): T | undefined {
    try {
        return JSON.parse(readFileSync(path, "utf8")) as T
    } catch {
        return undefined
    }
}

/** Writes `value` as JSON to the file `path`, after creating its folder. */
export function writeJson(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(value))
}

/**
 * Records by the path of a cache entry, kept in memory and in one JSON file per cache folder, such as the failed downloads of a folder of charts.
 * The file of a folder gets read on the first use of that folder.
 * A record in memory wins over one in the file, which another window may have written since.
 * Each change saves every record of its folder.
 */
export class FolderRecords<T> {
    private readonly records = new Map<string, T>()
    /** The folders whose file got read. */
    private readonly read = new Set<string>()

    /** @param fileName the name of the file in each folder, such as `failed-pulls.json` */
    constructor(private readonly fileName: string) {}

    get(path: string): T | undefined {
        this.load(dirname(path))
        return this.records.get(path)
    }

    set(path: string, record: T): void {
        const dir = dirname(path)
        this.load(dir)
        this.records.set(path, record)
        this.save(dir)
    }

    /** Removes the record of `path`. Nothing happens where it has none. */
    delete(path: string): void {
        const dir = dirname(path)
        this.load(dir)
        if (this.records.delete(path)) this.save(dir)
    }

    /** Removes every record of the folder `dir` and its file. */
    clear(dir: string): void {
        for (const path of [...this.records.keys()])
            if (dirname(path) === dir) this.records.delete(path)
        removeTreeSync(join(dir, this.fileName))
    }

    /** Replaces each record of the folder `dir` with what `change` returns for it. */
    replaceEach(dir: string, change: (record: T) => T): void {
        this.load(dir)
        const own = this.own(dir)
        if (own.length === 0) return
        for (const [path, record] of own) this.records.set(path, change(record))
        this.save(dir)
    }

    private own(dir: string): [string, T][] {
        return [...this.records].filter(([path]) => dirname(path) === dir)
    }

    private load(dir: string): void {
        if (this.read.has(dir)) return
        this.read.add(dir)
        const saved = readJson<Record<string, T>>(join(dir, this.fileName)) ?? {}
        for (const [path, record] of Object.entries(saved))
            if (!this.records.has(path)) this.records.set(path, record)
    }

    private save(dir: string): void {
        writeJson(join(dir, this.fileName), Object.fromEntries(this.own(dir)))
    }
}
