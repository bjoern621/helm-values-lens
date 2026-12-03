import * as vscode from "vscode"
import type { ReleaseSpec } from "../argo"
import { sameFile } from "../paths"

/** The folders of the workspace on the local disk. */
export function roots(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === "file")
        .map((folder) => folder.uri.fsPath)
}

/** The first folder of the workspace, which the names in a picker and in the log start from. */
export function firstRoot(): string {
    return roots()[0] ?? "/"
}

/** The workspace folder that holds a file, or the root of the disk for a file outside the workspace. */
export function rootOf(fsPath: string): string {
    return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath))?.uri.fsPath ?? "/"
}

/**
 * Names a file on screen by its path from the workspace folder that holds it, with the folder's name in a workspace of several folders.
 * A file outside every folder keeps its absolute path.
 */
export function workspacePath(fsPath: string): string {
    return vscode.workspace.asRelativePath(fsPath)
}

/** Names a folder on screen as `workspacePath` does, the workspace folder itself as `.` in a workspace of one folder. */
export function workspaceFolderPath(dir: string): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir))
    if (folder === undefined || !sameFile(folder.uri.fsPath, dir)) return workspacePath(dir)
    return roots().length > 1 ? folder.name : "."
}

/** Names the file and line of the release description. */
export function where(spec: ReleaseSpec): string {
    return `${workspacePath(spec.appFile)}:${spec.appLine + 1}`
}
