import { monitorEventLoopDelay } from "node:perf_hooks"
import * as vscode from "vscode"
import { forgetFailedPulls, type LoadedChart, onRangeRefreshed } from "../chart"
import { cacheFolders } from "../diskCache"
import type { GitCache } from "../gitCache"
import { HelmNotFoundError } from "../helmBinary"
import { releaseTitle } from "../hints"
import { durationSince } from "../log"
import { clearParsedTexts } from "../yaml"
import { forgetDiskTexts, readFromDisk, readIfFile, type Release } from "../release"
import { type Rendered, renderRelease } from "../render"
import type { RenderCache } from "../renderCache"
import type { ReleaseSnapshots } from "../releaseSnapshot"
import { countOf, helmError, indented, loggedHelmError, messageOf, noteLine } from "../text"
import { loopDelayLine, tallyText, Timings } from "../timings"
import {
    type Discovery,
    discover,
    inBatches,
    indexWorkspaceOffThread,
    isChartDefaults,
    type WorkspaceIndex
} from "../workspace"
import {
    CHANGE_MESSAGE_DURATION_MS,
    HELM_INSTALL_URL,
    readSettings,
    REINDEX_DELAY_MS,
    RENDER_DELAY_MS
} from "./config"
import { roots, where, workspacePath } from "./folders"
import type { LensState } from "./state"
import { chartsHolding } from "./refresh"
import { sameFile, TreeStamps } from "../paths"

/** How often the event loop delay of a read gets sampled. */
const LOOP_DELAY_RESOLUTION_MS = 20

/**
 * Reads the releases of the workspace into the state and renders them.
 * Typing reads the releases again. A save renders them as well, once `renderOnSave` holds.
 */
export class Indexer implements vscode.Disposable {
    private reindexTimer: NodeJS.Timeout | undefined
    private renderTimer: NodeJS.Timeout | undefined
    private generation = 0
    private running = false
    /** The reindex asked for while one ran, with whether it renders and what asked for it last. */
    private pending: { render: boolean; reason: string } | undefined
    /** The ids of the releases that the last discovery rendered, which the render after a save skips. */
    private freshRenders = new Set<string>()
    private lastSummary = ""
    /** The charts read so far by folder, which each discovery reuses. */
    private readonly charts = new Map<string, LoadedChart>()
    /** The last walk over the workspace folders, which a reindex while typing reuses. A created or deleted file drops it. */
    private walk: { key: string; index: WorkspaceIndex } | undefined
    /** The helm paths that the missing-helm message named, to show it once per path. */
    private readonly warnedHelmPaths = new Set<string>()
    /** Whether the next read shows the snapshot of the last start first, which holds for the first read alone. */
    private restorable = true

    constructor(
        private readonly state: LensState,
        private readonly output: vscode.LogOutputChannel,
        private readonly cacheDir: string,
        private readonly renderCache: RenderCache | undefined,
        /** The Git sources of a repository that the workspace lacks, or of another revision than their checkout. Discovery reads it unless `gitSources` says `workspace`. */
        private readonly gitCache: GitCache,
        private readonly snapshots: ReleaseSnapshots | undefined
    ) {}

    /** Whether a version range moved to other versions since the last read began, which the charts in `charts` may still name. */
    private chartsMoved = false

    /**
     * Reads the releases again once a version range resolves to other versions behind the ones that the last read took.
     * That read loads each chart anew, since a new build of dependencies sits in another folder.
     */
    private readonly stopRangeRefreshes = onRangeRefreshed(({ name, moved }) => {
        if (!moved) return
        this.chartsMoved = true
        this.scheduleReindex(true, `a refresh of ${name}`)
    })

    dispose(): void {
        this.stopRangeRefreshes()
        clearTimeout(this.reindexTimer)
        clearTimeout(this.renderTimer)
    }

    /** Reads every release again and downloads each chart whose download failed before. */
    reload(): void {
        this.restorable = false
        this.charts.clear()
        this.walk = undefined
        forgetFailedPulls(cacheFolders(this.cacheDir).charts)
        this.gitCache.forget()
        forgetDiskTexts()
        clearParsedTexts()
        this.output.info("Reload Releases: downloads that failed before get tried again")
        this.requestReindex(true, "Reload Releases")
    }

    /**
     * Drops each chart that holds `fsPath`, such as one whose `values.schema.json` got saved, so that the next discovery reads it again.
     * A chart whose `file://` dependency holds `fsPath` gets dropped as well, so that its dependencies build again.
     */
    forgetChartsHolding(fsPath: string): boolean {
        const held = [...this.charts]
            .filter(
                ([dir, chart]) =>
                    chartsHolding(fsPath, [dir, ...(chart.dependencySources ?? [])]).length > 0
            )
            .map(([dir]) => dir)
        for (const dir of held) this.charts.delete(dir)
        return held.length > 0
    }

    /** Makes the next reindex walk the workspace folders again, after a file got created or deleted. */
    forgetWalk(): void {
        this.walk = undefined
    }

    /** @param reason what asked for the read, for the log, such as `a save of apps/web.yaml` */
    scheduleReindex(render: boolean, reason: string): void {
        clearTimeout(this.reindexTimer)
        this.reindexTimer = setTimeout(() => this.requestReindex(render, reason), REINDEX_DELAY_MS)
    }

    /** Starts a reindex, or queues one while another runs, so that typing never stacks discoveries. */
    requestReindex(render: boolean, reason: string): void {
        if (this.running) {
            this.pending = { render: (this.pending?.render ?? false) || render, reason }
            return
        }
        this.running = true
        void this.reindex(render, reason).finally(() => {
            this.running = false
            const next = this.pending
            this.pending = undefined
            if (next !== undefined) this.requestReindex(next.render, next.reason)
        })
    }

    /**
     * Renders a release with `helm template` and keeps the render on disk.
     * With `announce`, a first render and a failure show a message.
     */
    async render(release: Release, announce: boolean): Promise<void> {
        const id = release.spec.id
        const title = releaseTitle(release.spec)
        const { helmPath } = readSettings()
        const started = Date.now()
        try {
            const rendered = await renderRelease(release, helmPath)
            this.output.debug(
                `${title}: rendered ${countOf(rendered.resources.size, "resource")} in ${durationSince(started)}`
            )
            const first = this.state.rendered(id) === undefined
            this.store(release, rendered)
            if (first && announce)
                vscode.window.setStatusBarMessage(
                    `${title}: rendered ${countOf(rendered.resources.size, "resource")}`,
                    CHANGE_MESSAGE_DURATION_MS
                )
            await this.renderCache?.put(release, helmPath, rendered, this.output)
        } catch (error) {
            if (error instanceof HelmNotFoundError) this.warnHelmMissing(helmPath)
            this.state.storeRenderError(id, messageOf(error))
            // A chart that nothing deploys may need values from a parent to render.
            const log = isChartDefaults(release.spec) ? this.output.info : this.output.warn
            log.call(this.output, failedRenderLine(title, error))
            if (announce)
                void vscode.window
                    .showErrorMessage(
                        `helm template ${title}: ${helmError(error).headline}`,
                        "Show Output"
                    )
                    .then((action) => {
                        if (action === "Show Output") this.output.show(true)
                    })
        }
        this.state.notify()
    }

    /** Reads every release of the workspace again, the unsaved text of open editors included. */
    private async reindex(render: boolean, reason: string): Promise<void> {
        const generation = ++this.generation
        if (this.chartsMoved) {
            this.chartsMoved = false
            this.charts.clear()
        }
        const folders = roots()
        const settings = readSettings()
        const current = () => generation === this.generation
        const started = Date.now()
        const timings = new Timings()
        const delays = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS })
        delays.enable()
        // Typing reads the releases on each pause, which would fill the log at the info level.
        const note = (message: string) =>
            render ? this.output.info(message) : this.output.debug(message)
        note(`Reading the releases of ${countOf(folders.length, "folder")} after ${reason}`)
        this.state.setProgress("reading", { done: 0, total: 0 })
        this.state.steps.reset()
        try {
            if (this.restorable) {
                this.restorable = false
                timings.timeSync("Snapshot read", "", () => this.restore(folders))
            }
            const index = await this.walked(folders, settings.exclude, render, timings)
            if (!current()) return
            const discovery = await discover(folders, this.cacheDir, settings.helmPath, {
                index,
                readText: editorText,
                charts: this.charts,
                configured: settings.releases,
                workspacePath,
                repositories: settings.repositories,
                checkRevisions: settings.revisionCheck,
                ...(settings.gitSources === "workspace"
                    ? {}
                    : { gitCache: this.gitCache, gitCacheReads: settings.gitSources }),
                refreshGit: render,
                // Rendering each chart that renders Applications on every keystroke would keep helm busy, so typing reuses the renders of the last save.
                renders: render ? undefined : this.renderedSoFar(),
                cache: this.renderCache,
                log: this.output,
                timings,
                onProgress: (done, total) => {
                    if (current()) this.state.setProgress("reading", { done, total })
                },
                // Takes the steps of a replaced discovery as well, since a dropped end would keep its step in the status bar for good.
                onActivity: (activity, phase) =>
                    phase === "start"
                        ? this.state.steps.start(activity)
                        : this.state.steps.end(activity)
            })
            if (!current()) return
            note(
                `Read ${countOf(discovery.releases.length + discovery.failures.length, "release")} in ${durationSince(started)}`
            )
            // A read of many seconds on another machine needs the step that took them, in the log that a user pastes.
            for (const line of timings.lines()) note(`  ${line}`)
            const delayLine = loopDelayLine(delays, LOOP_DELAY_RESOLUTION_MS)
            if (delayLine !== undefined) note(`  ${delayLine}`)
            if (discovery.helmMissing) this.warnHelmMissing(settings.helmPath)
            this.state.replace(discovery)
            for (const [id, rendered] of discovery.rendered) {
                const release = this.state.byId(id)
                if (release !== undefined) this.store(release, rendered)
            }
            this.freshRenders = new Set([
                ...discovery.rendered.keys(),
                ...discovery.renderErrors.keys()
            ])
            this.logSummary(discovery.renderErrors)
            this.state.notify()
            // Typing reads the unsaved text on each pause, which the next start would show as saved.
            if (render) void this.keepSnapshot(folders, discovery)
            if (render && settings.renderOnSave) this.scheduleRender()
        } catch (error) {
            if (current()) this.output.error(`Could not read the releases: ${messageOf(error)}`)
        } finally {
            delays.disable()
            if (current()) this.state.setProgress("reading", undefined)
        }
    }

    /**
     * Shows the releases that the last start read, while the read runs again.
     * Their charts stay out of `charts`, so that the read loads each chart anew.
     */
    private restore(folders: readonly string[]): void {
        const snapshot = this.snapshots?.read(folders, this.output)
        if (snapshot === undefined || this.state.releases.length > 0) return
        this.state.replace(snapshot, true)
        this.output.info(
            `Showing ${countOf(snapshot.releases.length, "release")} of the last start while reading them again`
        )
        this.state.notify()
    }

    private async keepSnapshot(folders: readonly string[], discovery: Discovery): Promise<void> {
        try {
            await this.snapshots?.write(folders, discovery)
        } catch (error) {
            this.output.warn(`Could not keep the releases on disk: ${messageOf(error)}`)
        }
    }

    /** Walks the workspace folders, or takes the last walk while typing changes no file name. */
    private async walked(
        folders: readonly string[],
        exclude: readonly string[],
        render: boolean,
        timings: Timings
    ): Promise<WorkspaceIndex> {
        const key = JSON.stringify([folders, exclude])
        if (!render && this.walk?.key === key) return this.walk.index
        const counted = { folders: 0 }
        const index = await timings.time(
            "Workspace walk",
            () => countOf(counted.folders, "folder"),
            async () => {
                const walk = await indexWorkspaceOffThread(folders, exclude)
                counted.folders = walk.dirs.length
                return walk
            }
        )
        this.walk = { key, index }
        return index
    }

    /** Tells once per helm path that helm did not start, with the way to install it or point the setting at it. */
    private warnHelmMissing(helmPath: string): void {
        if (this.warnedHelmPaths.has(helmPath)) return
        this.warnedHelmPaths.add(helmPath)
        const message = new HelmNotFoundError(helmPath).message
        this.output.error(message)
        void vscode.window
            .showWarningMessage(
                `${message} The hints work without it. Remote charts and rendered manifests need it.`,
                "Install Helm",
                "Open Settings"
            )
            .then((action) => {
                if (action === "Install Helm")
                    void vscode.env.openExternal(vscode.Uri.parse(HELM_INSTALL_URL))
                if (action === "Open Settings")
                    void vscode.commands.executeCommand(
                        "workbench.action.openSettings",
                        "helmValuesLens.helmPath"
                    )
            })
    }

    private renderedSoFar(): Map<string, Rendered> {
        const renders = new Map<string, Rendered>()
        for (const release of this.state.releases) {
            const rendered = this.state.rendered(release.spec.id)
            if (rendered !== undefined) renders.set(release.spec.id, rendered)
        }
        return renders
    }

    private scheduleRender(): void {
        clearTimeout(this.renderTimer)
        this.renderTimer = setTimeout(() => void this.renderAll(), RENDER_DELAY_MS)
    }

    /**
     * Renders each release that the last discovery left unrendered, counting the renders in the status bar.
     * A release whose inputs match a render on disk takes that render without calling helm.
     */
    private async renderAll(): Promise<void> {
        const skipped = this.freshRenders
        this.freshRenders = new Set()
        const { helmPath } = readSettings()
        const started = Date.now()
        const pending = this.state.releases.filter((release) => !skipped.has(release.spec.id))
        const releases: Release[] = []
        const outcomes = new Map<string, number>()
        const stamps = new TreeStamps()
        await stamps.prefetch(pending.map((release) => release.chart.dir))
        // One look at a time: looks run at once pile up their reads and hold the extension host longer than one look.
        for (const release of pending) {
            const lookup = await this.renderCache?.lookUp(release, helmPath, stamps)
            if (lookup?.rendered !== undefined) {
                this.store(release, lookup.rendered)
                continue
            }
            releases.push(release)
            const outcome = lookup?.outcome ?? "missing"
            outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
        }
        this.state.notify()
        const fromDisk = pending.length - releases.length
        this.output.info(
            `Rendering ${countOf(releases.length, "release")} with helm${outcomes.size === 0 ? "" : ` (${tallyText(outcomes)})`}. ${countOf(fromDisk, "render")} came from disk.`
        )
        const progress = { done: 0, total: releases.length }
        this.state.setProgress("rendering", progress)
        await inBatches(releases, async (release) => {
            await this.render(release, false)
            progress.done++
            this.state.setProgress("rendering", progress)
        })
        this.state.setProgress("rendering", undefined)
        this.output.info(
            `Rendered in ${durationSince(started)}, ${countOf(this.state.renderErrorCount, "release")} could not render`
        )
        this.renderCache?.dropReplaced(this.state.releases.map((release) => release.spec.id))
    }

    /** Keeps a render. The status bar names the resources that changed since the render before. */
    private store(release: Release, rendered: Rendered): void {
        const changes = this.state.storeRender(release.spec.id, rendered)
        if (changes === undefined) return
        const parts = [
            ...changes.changed.map((key) => `~${key}`),
            ...changes.added.map((key) => `+${key}`),
            ...changes.removed.map((key) => `-${key}`)
        ]
        if (parts.length > 0)
            vscode.window.setStatusBarMessage(
                `${releaseTitle(release.spec)}: ${parts.join(", ")}`,
                CHANGE_MESSAGE_DURATION_MS
            )
    }

    /**
     * Writes the releases that did not load, the renders of the discovery that failed and the notes and logs of the readers to the output channel, once per change of the result.
     * `renderErrors` holds the failed renders of the charts that render Applications, which `renderAll` skips.
     */
    private logSummary(renderErrors: ReadonlyMap<string, string>): void {
        const { releases, failures, notes, logs } = this.state
        const head = `${countOf(releases.length, "release")} loaded, ${failures.length} not loaded`
        const lines = [
            ...failures.map(
                ({ spec, reason, details }) =>
                    `Not loaded: ${releaseTitle(spec)} (${where(spec)}): ${indented(reason, details)}`
            ),
            ...[...renderErrors].flatMap(([id, error]) => {
                const spec = this.state.byId(id)?.spec
                return spec === undefined ? [] : [failedRenderLine(releaseTitle(spec), error)]
            }),
            ...[...notes, ...logs].map((note) => noteLine(note, workspacePath))
        ]
        const summary = [head, ...lines].join("\n")
        if (summary === this.lastSummary) return
        this.lastSummary = summary
        this.output.info(head)
        for (const line of lines) this.output.warn(line)
    }
}

/** The line of the output channel for a failed `helm template` of the release that `title` names. */
function failedRenderLine(title: string, error: unknown): string {
    return `${title}: helm template failed: ${loggedHelmError(error)}`
}

/** Reads a file from its editor where one holds it open, from the disk otherwise. Throws where neither holds a file at the path. */
export function editorText(fsPath: string): string {
    return openText(fsPath) ?? readFromDisk(fsPath)
}

/** Like `editorText`. Undefined where neither the editor nor the disk holds a file at the path. */
export function editorTextIfFile(fsPath: string): string | undefined {
    return openText(fsPath) ?? readIfFile(fsPath)
}

/** The text of the editor that holds the file open, with its unsaved changes. */
function openText(fsPath: string): string | undefined {
    return vscode.workspace.textDocuments
        .find((document) => sameFile(document.uri.fsPath, fsPath))
        ?.getText()
}
