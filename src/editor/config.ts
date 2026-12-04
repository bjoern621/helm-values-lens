import * as vscode from "vscode"
import type { GitCacheReads } from "../argo"
import { resolvedReleases, resolvedRepositories, type SettingBases } from "../settingPaths"
import type { ConfiguredRelease } from "../workspace"
import { localFolders } from "./folders"

export const SETTINGS_SECTION = "helmValuesLens"
export const DIAGNOSTIC_SOURCE = "Helm Values Lens"
/** The URI scheme of the final values and manifests that open beside a file. */
export const VIRTUAL_SCHEME = "helm-values-lens"
/** The workspace state key that keeps the release the hints follow. */
export const FOCUS_KEY = "helmValuesLens.focus"
/** The focus value under which the hints show every release that reads a file. */
export const ALL_RELEASES = "*"

export const HELM_INSTALL_URL = "https://helm.sh/docs/intro/install/"

export const REINDEX_DELAY_MS = 300
export const RENDER_DELAY_MS = 800
export const CHANGE_MESSAGE_DURATION_MS = 8000
/** How many release names a diagnostic names before it counts the rest. */
export const RELEASES_NAMED = 3

export const DOCUMENT_SELECTOR: vscode.DocumentSelector = [
    { language: "yaml" },
    { language: "helm" },
    { pattern: "**/templates/**" }
]

export interface Settings {
    helmPath: string
    renderOnSave: boolean
    hover: boolean
    showAllLayers: boolean
    releases: ConfiguredRelease[]
    repositories: Record<string, string>
    exclude: string[]
    inlayHints: boolean
    codeLens: boolean
    completion: boolean
    diagnostics: boolean
    revisionCheck: boolean
    /** Where a Git source of another revision, or of a repository outside the workspace, reads its files. */
    gitSources: "workspace" | GitCacheReads
}

/**
 * Reads the settings of the extension, each with its default from `package.json`.
 * Each path of `releases` and `repositories` comes back as a path of the disk.
 */
export function readSettings(): Settings {
    const config = vscode.workspace.getConfiguration(SETTINGS_SECTION)
    const bases = settingBases()
    return {
        helmPath: config.get("helmPath", "helm"),
        renderOnSave: config.get("renderOnSave", true),
        hover: config.get("hover.enabled", true),
        showAllLayers: config.get("hover.showAllLayers", true),
        releases: resolvedReleases(config.inspect<ConfiguredRelease[]>("releases"), bases),
        repositories: resolvedRepositories(
            config.inspect<Record<string, string>>("repositories"),
            bases
        ),
        exclude: config.get<string[]>("exclude", []),
        inlayHints: config.get("inlayHints.enabled", true),
        codeLens: config.get("codeLens.enabled", true),
        completion: config.get("completion.enabled", true),
        diagnostics: config.get("diagnostics.enabled", true),
        revisionCheck: config.get("diagnostics.revision", true),
        gitSources: gitSourcesOf(config.get("gitSources"))
    }
}

/**
 * The value of `gitSources`.
 * A value outside the enum of `package.json` reads as `workspace`, which clones nothing.
 */
function gitSourcesOf(value: unknown): Settings["gitSources"] {
    return value === "missing" || value === "cache" ? value : "workspace"
}

/** The folders of the workspace on the local disk and its saved `.code-workspace` file, which the paths of the settings start from. */
export function settingBases(): SettingBases {
    const file = vscode.workspace.workspaceFile
    return {
        folders: localFolders().map((folder) => ({
            name: folder.name,
            fsPath: folder.uri.fsPath
        })),
        workspaceFile: file?.scheme === "file" ? file.fsPath : undefined
    }
}

/** Appends a release to the `releases` setting of the workspace. */
export async function addConfiguredRelease(entry: ConfiguredRelease): Promise<void> {
    const config = vscode.workspace.getConfiguration(SETTINGS_SECTION)
    const releases = config.get<ConfiguredRelease[]>("releases", [])
    await config.update("releases", [...releases, entry], vscode.ConfigurationTarget.Workspace)
}
