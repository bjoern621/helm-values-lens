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

/**
 * Names a path from the workspace folder that holds it with `/` between the names, as `asRelativePath` of VS Code does.
 * In a workspace of several folders the name starts with the name of that folder.
 * A path outside every workspace folder stays absolute.
 */
export function workspacePath(
    fsPath: string,
    roots: readonly string[],
    platform: string = process.platform
): string {
    const path = platform === "win32" ? win32 : posix
    const root = roots
        .filter((each) => sameFile(fsPath, each, platform) || isInside(fsPath, each, platform))
        .sort((a, b) => b.length - a.length)[0]
    if (root === undefined) return fsPath
    const rest = path.relative(root, fsPath).split(path.sep).join("/") || "."
    return roots.length > 1 ? `${path.basename(root)}/${rest}` : rest
}
