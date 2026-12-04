import { readdirSync, realpathSync, type Stats, statSync } from "node:fs"
import { join, posix, win32 } from "node:path"
import { offThread } from "./offThread"

/**
 * True if `a` and `b` name the same file. False where either is undefined.
 * On Windows the comparison ignores case, since `C:\Git\Values.yaml` and `c:\git\values.yaml` open one file.
 */
export function sameFile(
    a: string | undefined,
    b: string | undefined,
    platform: string = process.platform
): boolean {
    if (a === undefined || b === undefined) return false
    if (platform !== "win32") return a === b
    return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase()
}

/** Whether a path leads to a folder. False for a file and for a path that does not exist. */
export function isFolder(fsPath: string): boolean {
    return statSync(fsPath, { throwIfNoEntry: false })?.isDirectory() === true
}

/** Whether a path leads to a file. False for a folder and for a path that does not exist. */
export function isFile(fsPath: string): boolean {
    return statSync(fsPath, { throwIfNoEntry: false })?.isFile() === true
}

/** When a file or a folder got modified last, in milliseconds since the epoch. -1 for a path that does not exist or that the user may not read. */
export function mtimeOf(fsPath: string): number {
    try {
        return statSync(fsPath).mtimeMs
    } catch {
        return -1
    }
}

/** True if `child` lies inside the folder `dir`, at any depth. False for `dir` itself. */
export function isInside(child: string, dir: string, platform: string = process.platform): boolean {
    const path = platform === "win32" ? win32 : posix
    const fold = (each: string) => (platform === "win32" ? each.toLowerCase() : each)
    const rel = path.relative(fold(dir), fold(child))
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

/** The path of `fsPath` from the folder `dir`, with `/` between folders on every platform: `templates/web.yaml`. */
export function pathFrom(dir: string, fsPath: string, platform: string = process.platform): string {
    const path = platform === "win32" ? win32 : posix
    return path.relative(dir, fsPath).split(path.sep).join("/")
}

/**
 * Writes the home folder at the start of an absolute path as `~`, as a shell does: `/home/ana/infra/web.yaml` becomes `~/infra/web.yaml`.
 * A relative path and a path outside the home folder stay as they are.
 */
export function tildePath(
    fsPath: string,
    home: string,
    platform: string = process.platform
): string {
    const path = platform === "win32" ? win32 : posix
    if (home === "" || !path.isAbsolute(fsPath) || !isInside(fsPath, home, platform)) return fsPath
    return `~${path.sep}${path.relative(home, fsPath)}`
}

/**
 * Names each file by its path from the deepest folder that holds them all, with `/` between folders.
 * `/repos/eu/helmfile.yaml` and `/repos/us/helmfile.yaml` become `eu/helmfile.yaml` and `us/helmfile.yaml`.
 */
export function fromSharedFolder(
    files: readonly string[],
    platform: string = process.platform
): string[] {
    if (files.length === 0) return []
    const path = platform === "win32" ? win32 : posix
    const folders = files.map((file) => path.dirname(file).split(path.sep))
    const fold = (part: string) => (platform === "win32" ? part.toLowerCase() : part)
    let shared = 0
    while (
        folders.every(
            (parts) => shared < parts.length && fold(parts[shared]!) === fold(folders[0]![shared]!)
        )
    )
        shared++
    const base = (folders[0] ?? []).slice(0, shared).join(path.sep) || path.sep
    return files.map((file) => pathFrom(base, file, platform))
}

/**
 * Lists each file under `dir` in the order of the names, following links into folders once.
 * A missing `dir` gives an empty list.
 */
export function filesUnder(dir: string): string[] {
    const files: string[] = []
    const visited = new Set<string>()
    const walk = (folder: string): void => {
        let real: string
        try {
            real = realpathSync(folder)
        } catch {
            return
        }
        if (visited.has(real)) return
        visited.add(real)
        for (const name of readdirSync(folder).sort()) {
            const path = join(folder, name)
            if (isFolder(path)) walk(path)
            else if (isFile(path)) files.push(path)
        }
    }
    walk(dir)
    return files
}

/**
 * Lists each file under `dir` with its size and modification time, in the order of the names, following links into folders once.
 * Leaves out each `.git` entry, since `git status` rewrites the index after the time of a tracked file moved and a fetch writes beside it.
 * A chart at the root of a checkout otherwise counted as changed after each start of VS Code.
 * A template that reads `.git` through `.Files` keeps its render until another file of the chart changes.
 * No known chart reads its own `.git` folder.
 * Blocks until the walk ends. The extension host stamps through `treeStampOffThread` or `TreeStamps`.
 */
export function treeStamp(dir: string): string[] {
    const stamps: string[] = []
    const visited = new Set<string>()
    const walk = (folder: string, prefix: string): void => {
        let real: string
        try {
            real = realpathSync(folder)
        } catch {
            return
        }
        if (visited.has(real)) return
        visited.add(real)
        for (const name of readdirSync(folder).sort()) {
            if (name === ".git") continue
            let each: Stats
            try {
                each = statSync(join(folder, name))
            } catch {
                continue
            }
            if (each.isDirectory()) walk(join(folder, name), `${prefix}${name}/`)
            else stamps.push(`${prefix}${name}:${each.size}:${each.mtimeMs}`)
        }
    }
    walk(dir, "")
    return stamps
}

/** Like `treeStamp`, in the worker of `offThread` where one runs. */
export async function treeStampOffThread(dir: string): Promise<string[]> {
    const [stamp = []] = await treeStampsOffThread([dir])
    return stamp
}

/** Like `treeStamp` for each folder of `dirs`, all in one job of the worker of `offThread` where one runs. */
function treeStampsOffThread(dirs: readonly string[]): Promise<string[][]> {
    return offThread.run("treeStamps", { dirs: [...dirs] }, () => dirs.map(treeStamp))
}

/**
 * Stamps folders for one pass over the releases, such as one read or one round of renders.
 * Each folder gets walked once per pass. A change to a folder during the pass shows in the next pass.
 * A job of the worker waits two turns of the event loop of the extension host, which other extensions can stretch to seconds each.
 */
export class TreeStamps {
    private readonly stamps = new Map<string, Promise<string[]>>()

    /** Walks each folder of `dirs` that the pass has not walked yet, all in one job. */
    async prefetch(dirs: Iterable<string>): Promise<void> {
        const missing = [...new Set(dirs)].filter((dir) => !this.stamps.has(dir))
        if (missing.length === 0) return
        const walked = treeStampsOffThread(missing)
        missing.forEach((dir, index) => {
            const stamp = walked.then((stamps) => stamps[index] ?? [])
            // A failed walk rejects at `of`, for the folders that the pass asks for.
            stamp.catch(() => undefined)
            this.stamps.set(dir, stamp)
        })
        await walked
    }

    /** The stamp of `dir`, walked at the first request of the pass. */
    of(dir: string): Promise<string[]> {
        let stamp = this.stamps.get(dir)
        if (stamp === undefined) {
            stamp = treeStampOffThread(dir)
            this.stamps.set(dir, stamp)
        }
        return stamp
    }
}
