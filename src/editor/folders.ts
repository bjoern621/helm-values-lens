import { homedir } from "node:os"
import * as vscode from "vscode"
import type { ReleaseSpec } from "../argo"
import { sameFile, tildePath } from "../paths"

/** The folders of the workspace on the local disk. */
export function roots(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === "file")
        .map((folder) => folder.uri.fsPath)
}

/**
 * Names a file on screen by its path from the workspace folder that holds it, with the folder's name in a workspace of several folders.
 * A file outside every folder keeps its absolute path, with `~` for the home folder.
 */
export function workspacePath(fsPath: string): string {
    return tildePath(vscode.workspace.asRelativePath(fsPath), homedir())
}

/** Names a folder on screen as `workspacePath` does, the workspace folder itself as `.` in a workspace of one folder. */
export function workspaceFolderPath(dir: string): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(dir))
    if (folder === undefined || !sameFile(folder.uri.fsPath, dir)) return workspacePath(dir)
    return roots().length > 1 ? folder.name : "."
}

/** Names the file and line of the release description, or the settings file of a release from the `helmValuesLens.releases` setting. */
export function where(spec: ReleaseSpec): string {
    if (spec.setting !== undefined)
        return spec.setting.file === undefined
            ? "the user settings"
            : workspacePath(spec.setting.file)
    return `${workspacePath(spec.appFile)}:${spec.appLine + 1}`
}
