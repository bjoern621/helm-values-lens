import { readdirSync, realpathSync, statSync } from "node:fs"
import { join, posix, win32 } from "node:path"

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

/** True if `child` lies inside the folder `dir`, at any depth. False for `dir` itself. */
/** Whether a path leads to a folder. False for a file and for a path that does not exist. */
export function isFolder(fsPath: string): boolean {
    return statSync(fsPath, { throwIfNoEntry: false })?.isDirectory() === true
}

export function isInside(child: string, dir: string, platform: string = process.platform): boolean {
    const path = platform === "win32" ? win32 : posix
    const fold = (each: string) => (platform === "win32" ? each.toLowerCase() : each)
    const rel = path.relative(fold(dir), fold(child))
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

/** Lists each file under `dir` with its size and modification time, following links into folders once. */
export function treeStamp(dir: string): string[] {
    const stamps: string[] = []
    const visited = new Set<string>()
    const walk = (folder: string, prefix: string) => {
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
            let stat
            try {
                stat = statSync(path)
            } catch {
                continue
            }
            if (stat.isDirectory()) walk(path, `${prefix}${name}/`)
            else stamps.push(`${prefix}${name}:${stat.size}:${stat.mtimeMs}`)
        }
    }
    walk(dir, "")
    return stamps
}
