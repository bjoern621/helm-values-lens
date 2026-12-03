import { homedir } from "node:os"
import * as vscode from "vscode"
import type { ReleaseSpec } from "../argo"
import { sameFile, tildePath } from "../paths"
import { fileLine } from "../text"

/** The path of each folder that `localFolders` gives. */
export function roots(): string[] {
    return localFolders().map((folder) => folder.uri.fsPath)
}

/** The folders of the workspace on the local disk, with their names. A folder of a remote file system stays out. */
export function localFolders(): vscode.WorkspaceFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(
        (folder) => folder.uri.scheme === "file"
    )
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
    return fileLine(workspacePath, spec.appFile, spec.appLine)
}
