import { dirname, isAbsolute, join, normalize, sep } from "node:path"
import { setOwn } from "./coalesce"
import { isInside, pathFrom, sameFile } from "./paths"
import type { ConfiguredRelease } from "./workspace"

/** A folder of the workspace, by the name that `${workspaceFolder:name}` takes. */
export interface NamedFolder {
    name: string
    fsPath: string
}

/** What the paths of a setting start from. */
export interface SettingBases {
    folders: readonly NamedFolder[]
    /** The saved `.code-workspace` file of a workspace that has one. */
    workspaceFile: string | undefined
}

/** The values of a setting in each place that VS Code reads it from, as `WorkspaceConfiguration.inspect` gives them. */
export interface SettingScopes<T> {
    globalValue?: T
    workspaceValue?: T
}

/**
 * Turns a path of a setting into a path of the disk.
 * `${workspaceFolder}` stands for the first folder of the workspace, `${workspaceFolder:web}` for the folder named `web`.
 * A relative path starts from `base`. An absolute path stays as written.
 */
export function settingPath(path: string, bases: SettingBases, base: string): string {
    const replaced = path.replace(/\$\{workspaceFolder(?::([^}]+))?\}/g, (whole, name?: string) => {
        const folder =
            name === undefined
                ? bases.folders[0]
                : bases.folders.find((candidate) => candidate.name === name)
        return folder?.fsPath ?? whole
    })
    return normalize(isAbsolute(replaced) ? replaced : join(base, replaced))
}

/**
 * The folder that a relative path in the workspace settings starts from.
 * That folder holds the `.code-workspace` file where the workspace has one, since VS Code keeps the workspace settings in that file.
 * Without one, the settings sit in `.vscode/settings.json` of the first folder.
 */
function workspaceBase(bases: SettingBases): string {
    return bases.workspaceFile === undefined ? firstFolder(bases) : dirname(bases.workspaceFile)
}

/** The first folder of the workspace, which a relative path in the user settings starts from. */
function firstFolder(bases: SettingBases): string {
    return bases.folders[0]?.fsPath ?? sep
}

/**
 * The releases of the `releases` setting, each with the paths of the disk that its paths name.
 * The workspace settings replace the user settings, as `WorkspaceConfiguration.get` takes them.
 */
export function resolvedReleases(
    scopes: SettingScopes<readonly ConfiguredRelease[]> | undefined,
    bases: SettingBases
): ConfiguredRelease[] {
    const inWorkspace = scopes?.workspaceValue !== undefined
    const releases = (inWorkspace ? scopes.workspaceValue : scopes?.globalValue) ?? []
    const base = inWorkspace ? workspaceBase(bases) : firstFolder(bases)
    const settingsFile = !inWorkspace
        ? undefined
        : (bases.workspaceFile ?? join(firstFolder(bases), ".vscode", "settings.json"))
    return releases.map((release) => ({
        ...release,
        resolved: {
            chart: settingPath(release.chart, bases, base),
            valueFiles: (release.valueFiles ?? []).map((file) => settingPath(file, bases, base)),
            settingsFile
        }
    }))
}

/**
 * The folders of the `repositories` setting, each turned into a path of the disk.
 * The workspace settings add to the user settings and win for a URL that both name, as `WorkspaceConfiguration.get` merges them.
 */
export function resolvedRepositories(
    scopes: SettingScopes<Readonly<Record<string, string>>> | undefined,
    bases: SettingBases
): Record<string, string> {
    const resolved: Record<string, string> = {}
    const add = (folders: Readonly<Record<string, string>> | undefined, base: string) => {
        for (const [url, folder] of Object.entries(folders ?? {}))
            setOwn(resolved, url, settingPath(folder, bases, base))
    }
    add(scopes?.globalValue, firstFolder(bases))
    add(scopes?.workspaceValue, workspaceBase(bases))
    return resolved
}

/**
 * Writes a path of the disk for the workspace settings.
 * A workspace of one folder takes the path from that folder.
 * A workspace of several folders takes `${workspaceFolder:name}` of the folder that holds the path, since a path relative to the `.code-workspace` file breaks once that file moves.
 * A path outside every folder stays absolute.
 */
export function pathForSetting(fsPath: string, bases: SettingBases): string {
    if (bases.workspaceFile === undefined && bases.folders.length <= 1) {
        const folder = bases.folders[0]
        if (folder === undefined || !holds(folder, fsPath)) return fsPath
        return pathFrom(folder.fsPath, fsPath) || "."
    }
    const folder = bases.folders
        .filter((candidate) => holds(candidate, fsPath))
        .sort((a, b) => b.fsPath.length - a.fsPath.length)[0]
    if (folder === undefined) return fsPath
    const rest = pathFrom(folder.fsPath, fsPath)
    return rest === ""
        ? `\${workspaceFolder:${folder.name}}`
        : `\${workspaceFolder:${folder.name}}/${rest}`
}

function holds(folder: NamedFolder, fsPath: string): boolean {
    return sameFile(fsPath, folder.fsPath) || isInside(fsPath, folder.fsPath)
}
