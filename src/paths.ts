import { posix, win32 } from "node:path"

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
export function isInside(child: string, dir: string, platform: string = process.platform): boolean {
    const path = platform === "win32" ? win32 : posix
    const fold = (each: string) => (platform === "win32" ? each.toLowerCase() : each)
    const rel = path.relative(fold(dir), fold(child))
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}
