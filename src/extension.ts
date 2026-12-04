import { basename, join } from "node:path"
import * as vscode from "vscode"
import { registerCodeActions } from "./editor/codeActions"
import { registerCodeLens } from "./editor/codeLens"
import { registerCompletion } from "./editor/completion"
import { registerNavigation } from "./editor/navigation"
import { registerRename } from "./editor/rename"
import { registerCommands } from "./editor/commands"
import { DIAGNOSTIC_SOURCE, readSettings, SETTINGS_SECTION } from "./editor/config"
import { Diagnostics } from "./editor/diagnostics"
import { workspacePath } from "./editor/folders"
import { Indexer } from "./editor/indexer"
import { CHART_FILES, WATCHED_FILES } from "./editor/refresh"
import { ProblemsStatus } from "./editor/problemsStatus"
import { LensState } from "./editor/state"
import { StatusBar } from "./editor/statusBar"
import { registerValueViews } from "./editor/valueViews"
import { VirtualDocs } from "./editor/virtualDocs"
import { WorkingFile } from "./editor/workingFile"
import { cacheFolders } from "./diskCache"
import { GitCache } from "./gitCache"
import { HelmNotFoundError } from "./helmBinary"
import { removeTree } from "./move"
import { offThread } from "./offThread"
import { runHelm } from "./process"
import { ReleaseSnapshots } from "./releaseSnapshot"
import { RenderCache } from "./renderCache"
import { messageOf } from "./text"
import { RELEASE_FILE } from "./workspace"

/** How long `helm version` may take. It reads nothing over the network. */
const HELM_VERSION_TIMEOUT_MS = 10_000

export function activate(context: vscode.ExtensionContext): void {
    const output = vscode.window.createOutputChannel(DIAGNOSTIC_SOURCE, { log: true })
    void logVersions(context, output)
    offThread.start(context.asAbsolutePath("dist/offThreadWorker.js"), output)
    const state = new LensState(context.workspaceState)
    const caches = cacheFolders(context.globalStorageUri.fsPath)
    const renderCache = new RenderCache(caches.renders)
    void renderCache.prune()
    // The storage of the workspace holds the renders of an older version, which nothing reads.
    // The folder keeps its old name whatever cacheFolders names the renders.
    if (context.storageUri !== undefined)
        void removeTree(join(context.storageUri.fsPath, "renders")).catch(() => undefined)
    const gitCache = new GitCache(caches.git)
    const snapshots = new ReleaseSnapshots(caches.releases)
    void snapshots.prune()
    const indexer = new Indexer(
        state,
        output,
        context.globalStorageUri.fsPath,
        renderCache,
        gitCache,
        snapshots
    )
    const docs = new VirtualDocs(state)
    const workingFile = new WorkingFile()
    const watcher = vscode.workspace.createFileSystemWatcher(WATCHED_FILES)
    const chartWatcher = vscode.workspace.createFileSystemWatcher(CHART_FILES)
    const chartFileChanged = (uri: vscode.Uri) => {
        indexer.scheduleReindex(
            indexer.forgetChartsHolding(uri.fsPath),
            `a change to ${workspacePath(uri.fsPath)} on disk`
        )
    }
    context.subscriptions.push(
        output,
        { dispose: () => offThread.stop() },
        state,
        indexer,
        docs,
        workingFile,
        new StatusBar(state, workingFile),
        new ProblemsStatus(state, output),
        new Diagnostics(state),
        ...registerValueViews(state),
        registerCodeActions(state, (fsPath) => gitCache.holds(fsPath)),
        registerCodeLens(state),
        registerCompletion(state),
        ...registerNavigation(state),
        registerRename(state),
        ...registerCommands(state, indexer, docs, workingFile),
        watcher,
        watcher.onDidCreate((uri) => {
            indexer.forgetWalk()
            indexer.scheduleReindex(false, `${workspacePath(uri.fsPath)} got created`)
        }),
        watcher.onDidDelete((uri) => {
            indexer.forgetWalk()
            indexer.scheduleReindex(false, `${workspacePath(uri.fsPath)} got deleted`)
        }),
        chartWatcher,
        chartWatcher.onDidCreate(chartFileChanged),
        chartWatcher.onDidChange(chartFileChanged),
        chartWatcher.onDidDelete(chartFileChanged),
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (event.contentChanges.length > 0 && isWatched(event.document))
                indexer.scheduleReindex(
                    false,
                    `an edit of ${workspacePath(event.document.uri.fsPath)}`
                )
        }),
        vscode.workspace.onDidSaveTextDocument((document) => {
            const chartChanged = indexer.forgetChartsHolding(document.uri.fsPath)
            if (chartChanged || isWatched(document))
                indexer.scheduleReindex(true, `a save of ${workspacePath(document.uri.fsPath)}`)
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() =>
            indexer.scheduleReindex(true, "a change of the workspace folders")
        ),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(SETTINGS_SECTION))
                indexer.scheduleReindex(true, "a change of the settings")
        })
    )
    indexer.requestReindex(true, "the start")
}

export function deactivate(): void {}

/** Whether a change of the document can change a release: a file that may describe one, or a template. */
function isWatched(document: vscode.TextDocument): boolean {
    if (document.uri.scheme !== "file") return false
    const name = basename(document.uri.fsPath)
    return RELEASE_FILE.test(name) || name.endsWith(".tpl")
}

/** Names the versions in the log, so that a log pasted from another machine tells a bug of this extension from a change in helm. */
async function logVersions(context: vscode.ExtensionContext, output: vscode.LogOutputChannel) {
    const helm = await runHelm(readSettings().helmPath, ["version", "--short"], {
        timeoutMs: HELM_VERSION_TIMEOUT_MS
    }).then(
        ({ stdout }) => `helm ${stdout.trim()}`,
        (error) =>
            error instanceof HelmNotFoundError ? "no helm" : `no helm version: ${messageOf(error)}`
    )
    const version = (context.extension.packageJSON as { version: string }).version
    output.info(`Helm Values Lens ${version} in VS Code ${vscode.version} with ${helm}`)
}
