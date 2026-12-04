import { type Dirent, readdirSync, readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path"
import {
    type CheckoutOf,
    type GitCacheReads,
    type LayerSource,
    normalizeRepoURL,
    readApplications,
    type ReleaseSpec
} from "./argo"
import { buildDependencies, chartDir, loadChart, localRepository, type OnDownload } from "./chart"
import type { LoadedChart } from "./chart"
import { renderedDocuments, sourceFile } from "./manifests"
import { CHART_FILE, type ChartFile, chartNameLine, readChartFile } from "./chartFile"
import { backedOff, cacheFolders } from "./diskCache"
import { HelmNotFoundError } from "./helmBinary"
import { placeReleases, releaseTitle, type WorkspacePath } from "./hints"
import { buildRelease, type ReadText, readFromDisk, type Release } from "./release"
import { remotesOf, shortCommit } from "./git"
import { cachedCheckouts, type GitCache, workspaceTwin } from "./gitCache"
import { type CachedHead, type CheckoutHead, checkoutHead } from "./gitHead"
import { filesUnder, isInside, pathFrom, sameFile } from "./paths"
import { publishedBy } from "./publisher"
import { errorLines, messageOf } from "./text"
import { type Log, SILENT, durationSince } from "./log"
import { type Timings, timed, timedSync } from "./timings"
import type { Rendered } from "./render"
import { cachedRender, type RenderCache } from "./renderCache"
import {
    matchesGlob,
    readApplicationSets,
    readApplicationSetsWithSkips,
    templateNameLines
} from "./sources/applicationSet"
import { readFluxHelmReleases } from "./sources/flux"
import { readHelmfile } from "./sources/helmfile"
import { readKustomizeHelmCharts } from "./sources/kustomize"
import { logBrokenDocuments } from "./sources/yamlNodes"
import type { SourceContext, SourceNote, SourceReader, WorkspaceFile } from "./sources/types"

/** The files that may describe a release: YAML, Helmfile templates and a kustomization without extension. */
export const RELEASE_FILE = /(\.ya?ml|\.gotmpl|^Kustomization)$/
/** Folders that hold no release: build output and dependencies. Hidden folders get skipped as well. */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "out", "target", "vendor"])

/** How deep Applications that a chart renders may nest, counting the release that renders the first ones. */
const MAX_APPLICATION_DEPTH = 4

/** How many releases discovery loads and renders at once. */
const DISCOVERY_CONCURRENCY = 6

/** A chart folder in the workspace. */
export interface WorkspaceChart {
    dir: string
    name: string
    version: string
    /** A library chart renders nothing of its own. */
    library: boolean
    /** The values files beside `values.yaml`, such as `values-prod.yaml`, each naming one environment. */
    environmentFiles: string[]
    /** The `home` and `sources` of its Chart.yaml, which name the project that publishes it. */
    projectURLs: string[]
    /** The charts that its Chart.yaml lists under `dependencies`, each with the folder that a `file://` repository leads to. */
    dependencies: { name: string; dir: string | undefined }[]
}

/** What one walk over the workspace found. */
export interface WorkspaceIndex {
    /** The YAML files outside the templates and dependency folders of a chart. */
    files: string[]
    charts: WorkspaceChart[]
    /** Every folder walked, to match a repository URL by the end of its path. */
    dirs: string[]
    /** Every folder that holds a Git checkout, nested ones included. */
    checkouts: string[]
}

/**
 * A release that the `helmValuesLens.releases` setting describes.
 * `resolvedReleases` turns each path into a path of the disk before discovery reads it.
 */
export interface ConfiguredRelease {
    name: string
    /** A chart folder. A relative path starts from the first workspace folder. */
    chart: string
    /** Values files in the order that Helm takes them. A relative path starts from the first workspace folder. */
    valueFiles?: string[]
    /** Values as `--set` passes them, keyed by their dotted path. */
    set?: Record<string, string | number | boolean>
    namespace?: string
    releaseName?: string
    /** The paths of the disk that `resolvedReleases` gives the entry. */
    resolved?: ResolvedPaths
}

/** The paths of the disk behind a release of the setting, whose own text the hover and the problems keep showing. */
export interface ResolvedPaths {
    chart: string
    /** One path per entry of `valueFiles`, in the same order. */
    valueFiles: string[]
    /** The file that holds the setting, which the `set` values link to. Undefined for the user settings. */
    settingsFile: string | undefined
}

export interface DiscoveryOptions {
    readText?: ReadText
    checkoutOf?: CheckoutOf
    /** Repository URLs mapped to folders, for a checkout whose remote names another URL. */
    repositories?: Record<string, string>
    configured?: readonly ConfiguredRelease[]
    /** Readers besides the built-in ones. */
    readers?: readonly SourceReader[]
    /** Takes the charts read and pulled and the renders run while discovering. */
    log?: Log
    /** A walk over the same folders to take in place of walking them again. */
    index?: WorkspaceIndex
    /** Folders to skip, as globs relative to a workspace folder. */
    exclude?: readonly string[]
    /** Names a file in the reason of a release that did not load. Without it, the reason names the absolute path. */
    workspacePath?: WorkspacePath
    /** Whether to compare the revision that a source names with the HEAD of its checkout. On unless false. */
    checkRevisions?: boolean
    /**
     * Where a source reads a Git repository that the workspace lacks, or under `cache` a revision that its checkout does not hold.
     * Without it, every source reads the checkout as it stands.
     */
    gitCache?: GitCache
    /** Which sources read `gitCache`: `cache` unless set. */
    gitCacheReads?: GitCacheReads
    /** Whether a branch read from the Git cache fetches once its mirror is older than `GIT_FETCH_INTERVAL_MS`. */
    refreshGit?: boolean
    /** Takes the time of each step of discovery, for the breakdown after a read. */
    timings?: Timings
}

/** How often discovery fetches what the files read in the Git cache name and reads them again, for a source in the cache that names another source. */
const MAX_GIT_ROUNDS = 3

/** Folder entries as `readdir` lists them, or `undefined` for a folder that could not be listed. */
type Listing = Dirent[] | undefined

/**
 * The walk over the workspace, one folder at a time.
 * It yields each folder to list and takes back its entries, which lets a caller list them with or without blocking.
 */
function* walkSteps(
    roots: readonly string[],
    exclude: readonly string[]
): Generator<string, WorkspaceIndex, Listing> {
    const index: WorkspaceIndex = { files: [], charts: [], dirs: [], checkouts: [] }
    function* walk(root: string, dir: string): Generator<string, void, Listing> {
        index.dirs.push(dir)
        const entries = yield dir
        if (entries === undefined) return
        const isChart = entries.some((entry) => entry.isFile() && entry.name === CHART_FILE)
        if (isChart)
            index.charts.push(
                workspaceChart(
                    dir,
                    entries.map((entry) => entry.name)
                )
            )
        for (const entry of entries) {
            if (entry.name === ".git") {
                index.checkouts.push(dir)
                continue
            }
            if (entry.isDirectory()) {
                if (entry.name.startsWith(".") || SKIPPED_DIRS.has(entry.name)) continue
                // Helm renders the templates of a chart. Its `charts/` folder holds its dependencies.
                if (isChart && (entry.name === "templates" || entry.name === "charts")) continue
                const sub = join(dir, entry.name)
                if (excluded(exclude, pathFrom(root, sub))) continue
                yield* walk(root, sub)
            } else if (RELEASE_FILE.test(entry.name)) {
                index.files.push(join(dir, entry.name))
            }
        }
    }
    for (const root of roots) yield* walk(root, root)
    return index
}

/** Whether a folder, given by its path from its workspace folder, matches a pattern of the `exclude` setting. */
function excluded(exclude: readonly string[], path: string): boolean {
    return exclude.some((pattern) => matchesGlob(pattern.replace(/\/\*\*$/, ""), path))
}

/** Walks the workspace once and lists its YAML files, charts and Git checkouts. */
export function indexWorkspace(
    roots: readonly string[],
    exclude: readonly string[] = []
): WorkspaceIndex {
    const steps = walkSteps(roots, exclude)
    let step = steps.next()
    while (!step.done) {
        let entries: Listing
        try {
            entries = readdirSync(step.value, { withFileTypes: true })
        } catch {
            entries = undefined
        }
        step = steps.next(entries)
    }
    return step.value
}

/**
 * Like `indexWorkspace`, with each folder listed in the background.
 * A blocking walk over many workspace folders would freeze every extension of the window.
 */
export async function indexWorkspaceInBackground(
    roots: readonly string[],
    exclude: readonly string[] = []
): Promise<WorkspaceIndex> {
    const steps = walkSteps(roots, exclude)
    let step = steps.next()
    while (!step.done) {
        let entries: Listing
        try {
            entries = await readdir(step.value, { withFileTypes: true })
        } catch {
            entries = undefined
        }
        step = steps.next(entries)
    }
    return step.value
}

function workspaceChart(dir: string, names: string[]): WorkspaceChart {
    let meta: ChartFile = {}
    try {
        meta = readChartFile(dir, { partial: true })
    } catch {
        // A Chart.yaml that cannot be read still marks a chart folder.
    }
    return {
        dir,
        name: String(meta.name ?? basename(dir)),
        version: String(meta.version ?? ""),
        library: meta.type === "library",
        environmentFiles: names
            .filter((name) => /^values[-_.].+\.ya?ml$/i.test(name))
            .sort()
            .map((name) => join(dir, name)),
        projectURLs: [meta.home, ...(Array.isArray(meta.sources) ? meta.sources : [])].filter(
            (url): url is string => typeof url === "string"
        ),
        dependencies: (Array.isArray(meta.dependencies) ? meta.dependencies : []).flatMap(
            (entry: { name?: unknown; repository?: unknown } | null) =>
                typeof entry?.name === "string"
                    ? [{ name: entry.name, dir: localRepository(dir, entry.repository) }]
                    : []
        )
    }
}

/** Whether a template of the chart or of one of its dependencies holds an Argo CD Application. */
export function rendersApplications(chart: LoadedChart): boolean {
    return [chart.dir, ...chart.dependencies.map((dependency) => dependency.dir)].some((dir) =>
        filesUnder(join(dir, "templates")).some((path) =>
            holdsApplication(readFileSync(path, "utf8"))
        )
    )
}

function holdsApplication(text: string): boolean {
    return text.includes("argoproj.io") && /kind:\s*Application(Set)?\b/.test(text)
}

/**
 * Maps a repository URL to the folder of its checkout.
 * The `repositories` setting goes first, then the remotes of every checkout in the workspace.
 * Last comes the one folder whose path ends with the path of the URL, so `https://git.example.com/team/apps/web.git` finds `…/apps/web`.
 */
export function checkoutsOf(
    index: WorkspaceIndex,
    repositories: Record<string, string> = {},
    roots: readonly string[] = [],
    checkRevisions = true
): CheckoutOf {
    const byRemote = new Map<string, string>()
    for (const checkout of index.checkouts) {
        for (const url of remotesOf(checkout))
            if (!byRemote.has(normalizeRepoURL(url))) byRemote.set(normalizeRepoURL(url), checkout)
    }
    const root = roots[0] ?? "/"
    const configured = new Map<string, string>()
    for (const [url, folder] of Object.entries(repositories))
        configured.set(normalizeRepoURL(url), isAbsolute(folder) ? folder : join(root, folder))
    const found = new Map<string, string | undefined>()
    const lookup = (repoURL: string) => {
        const key = normalizeRepoURL(repoURL)
        if (key === "") return undefined
        if (!found.has(key))
            found.set(key, configured.get(key) ?? byRemote.get(key) ?? folderEndingWith(index, key))
        return found.get(key)
    }
    // Without `headOf`, no reader compares a revision with the checkout.
    if (!checkRevisions) return lookup
    // A discovery checks the Git files of each checkout once, however many sources name it.
    const heads = new Map<string, CheckoutHead | undefined>()
    const headOf = (checkout: string) => {
        if (!heads.has(checkout)) heads.set(checkout, checkoutHead(checkout, headCacheOf(index)))
        return heads.get(checkout)
    }
    return Object.assign(lookup, { headOf })
}

/** The HEAD of each checkout, read once per walk over the workspace. `Reload Releases` walks anew and reads every HEAD again. */
const headCaches = new WeakMap<WorkspaceIndex, Map<string, CachedHead>>()

function headCacheOf(index: WorkspaceIndex): Map<string, CachedHead> {
    let cache = headCaches.get(index)
    if (cache === undefined) headCaches.set(index, (cache = new Map()))
    return cache
}

/**
 * The one folder whose path ends with the longest tail of the URL path. Two folders matching the same tail match nothing.
 * A tail of one segment, such as `web`, matches a Git checkout or a workspace folder alone, since a folder deep inside another repository shares such a name by chance.
 */
function folderEndingWith(index: WorkspaceIndex, key: string): string | undefined {
    const segments = key.split("/").slice(1)
    const dirs = new Set(index.dirs)
    const checkouts = new Set(index.checkouts)
    const standsAlone = (dir: string) => checkouts.has(dir) || !dirs.has(dirname(dir))
    for (let length = segments.length; length >= 1; length--) {
        const tail = sep + segments.slice(-length).join(sep)
        const matches = index.dirs.filter(
            (dir) => dir.toLowerCase().endsWith(tail) && (length > 1 || standsAlone(dir))
        )
        if (matches.length === 1) return matches[0]
        if (matches.length > 1) return undefined
    }
    return undefined
}

const argoReader: SourceReader = (file, context) => {
    if (!file.text.includes("argoproj.io") || !/kind:\s*Application\b/.test(file.text)) return []
    logBrokenDocuments(
        context.logs,
        file.fsPath,
        file.text,
        "goYamlV2",
        /kind:\s*Application\b/,
        "the Application"
    )
    return readApplications(file.fsPath, file.text, context.checkoutOf, context.notes)
}

const DEFAULT_READERS: readonly SourceReader[] = [
    argoReader,
    readApplicationSets,
    readHelmfile,
    readFluxHelmReleases,
    readKustomizeHelmCharts
]

/**
 * Lists the releases that the files of the workspace describe, without rendering anything.
 * A chart that no release uses gets one release with its defaults and one per values file beside `values.yaml`.
 */
export function findReleases(
    roots: readonly string[],
    readText: ReadText = readFromDisk,
    checkoutOf?: CheckoutOf,
    options: DiscoveryOptions = {}
): ReleaseSpec[] {
    const { specs, index } = discoverSpecs(roots, { ...options, readText, checkoutOf })
    return [...specs, ...chartReleases(index, specs)]
}

function discoverSpecs(
    roots: readonly string[],
    options: DiscoveryOptions
): {
    specs: ReleaseSpec[]
    notes: SourceNote[]
    logs: SourceNote[]
    index: WorkspaceIndex
    context: SourceContext
    /** The specs of each file that read a revision which the Git cache has not answered yet. */
    waiting: Set<ReleaseSpec>
    /**
     * How many files read a revision which the Git cache has not answered yet, the ones that yielded no spec included.
     * An Application without a type field yields a release only once its chart folder exists.
     */
    waitingFiles: number
    /** How many lookups so far asked the Git cache for a revision that it has not answered yet. */
    pending: () => number
} {
    const readText = options.readText ?? readFromDisk
    const index = options.index ?? indexWorkspace(roots, options.exclude)
    const base =
        options.checkoutOf ??
        checkoutsOf(index, options.repositories, roots, options.checkRevisions)
    let pending = 0
    const checkoutOf =
        options.gitCache === undefined
            ? base
            : cachedCheckouts(
                  base,
                  options.gitCache,
                  options.gitCacheReads ?? "cache",
                  (checkout) => checkoutHead(checkout, headCacheOf(index)),
                  options.refreshGit ?? false,
                  () => pending++
              )
    const files: WorkspaceFile[] = []
    for (const fsPath of index.files) {
        try {
            files.push({ fsPath, text: readText(fsPath) })
        } catch {
            // A file that vanished since the walk holds no release.
        }
    }
    const notes: SourceNote[] = []
    const logs: SourceNote[] = []
    const context: SourceContext = { files, checkoutOf, notes, logs }
    const readers = [...DEFAULT_READERS, ...(options.readers ?? [])]
    const specs: ReleaseSpec[] = []
    const waiting = new Set<ReleaseSpec>()
    let waitingFiles = 0
    for (const file of files) {
        const before = { specs: specs.length, pending }
        for (const reader of readers) {
            try {
                specs.push(...reader(file, context))
            } catch (error) {
                // A reader that fails on one file leaves the other readers and files to run.
                const start = { line: 0, column: 0 }
                const reason = messageOf(error)
                logs.push({
                    fsPath: file.fsPath,
                    start,
                    end: start,
                    message: `${reader.name} failed: ${reason}`
                })
            }
        }
        if (pending === before.pending) continue
        waitingFiles++
        for (const spec of specs.slice(before.specs)) waiting.add(spec)
    }
    specs.push(...configuredReleases(options.configured ?? [], roots))
    const preferred = preferWorkspaceCharts(specs, index, checkoutOf).map((spec, at) => {
        const marked = options.gitCache === undefined ? spec : fromGitCache(spec, options.gitCache)
        if (waiting.delete(specs[at]!)) waiting.add(marked)
        return marked
    })
    return {
        specs: preferred,
        notes,
        logs,
        index,
        context,
        waiting,
        waitingFiles,
        pending: () => pending
    }
}

/** Names the commit in the origin of a release that reads its chart or a values file from the Git cache. */
function fromGitCache(spec: ReleaseSpec, gitCache: GitCache): ReleaseSpec {
    const paths = [
        ...(spec.chart.kind === "directory" ? [spec.chart.dir] : []),
        ...spec.layers.flatMap((layer) =>
            layer.kind === "file" && layer.fsPath !== undefined ? [layer.fsPath] : []
        )
    ]
    const commits = [
        ...new Set(paths.flatMap((path) => gitCache.commitOf(path)?.commit ?? []).map(shortCommit))
    ]
    if (commits.length === 0) return spec
    return {
        ...spec,
        origin: `${spec.origin} (files of commit ${commits.join(" and ")} from the Git cache)`
    }
}

function configuredReleases(
    configured: readonly ConfiguredRelease[],
    roots: readonly string[]
): ReleaseSpec[] {
    const root = roots[0] ?? "/"
    const inRoot = (path: string) => (isAbsolute(path) ? path : normalize(join(root, path)))
    const settingsFile = join(root, ".vscode", "settings.json")
    return configured.map((entry, index) => {
        const chartDir = entry.resolved?.chart ?? inRoot(entry.chart)
        const layers: LayerSource[] = (entry.valueFiles ?? []).map((raw, at) => ({
            kind: "file",
            label: raw,
            fsPath: entry.resolved?.valueFiles[at] ?? inRoot(raw),
            raw
        }))
        const set = Object.entries(entry.set ?? {})
        if (set.length > 0)
            layers.push({
                kind: "parameters",
                label: "set",
                fsPath: entry.resolved?.settingsFile ?? settingsFile,
                parameters: set.map(([name, value]) => ({ name, value: String(value) })),
                sites: new Map()
            })
        return {
            id: `setting:${index}:${entry.name}`,
            name: entry.name,
            origin: "helmValuesLens.releases setting",
            setting: {
                file: entry.resolved === undefined ? settingsFile : entry.resolved.settingsFile
            },
            appFile: join(chartDir, CHART_FILE),
            appLine: 0,
            releaseName: entry.releaseName ?? entry.name,
            namespace: entry.namespace,
            chart: { kind: "directory", dir: chartDir },
            layers
        }
    })
}

/** Names the origin of a release that holds the defaults of a chart that nothing deploys. */
const CHART_DEFAULTS = "Chart defaults"

/** Whether discovery guessed the release from the defaults of a chart that nothing deploys. */
export function isChartDefaults(spec: ReleaseSpec): boolean {
    return spec.origin === CHART_DEFAULTS
}

/**
 * One release with the defaults of each chart that no other release uses, and one per environment file beside its `values.yaml`.
 * A chart that another chart of the workspace lists as a dependency, by name or by a `file://` folder, gets none.
 * Its parent sets its values, and its own defaults may leave out what its schema asks for.
 */
function chartReleases(
    index: WorkspaceIndex,
    specs: readonly ReleaseSpec[],
    loadedDirs: readonly string[] = []
): ReleaseSpec[] {
    const dependencies = index.charts.flatMap((chart) => chart.dependencies)
    const usedDirs = [
        ...specs.flatMap((spec) =>
            spec.chart.kind === "directory" ? [resolve(spec.chart.dir)] : []
        ),
        ...loadedDirs.map((dir) => resolve(dir)),
        ...dependencies.flatMap((dependency) =>
            dependency.dir === undefined ? [] : [resolve(dependency.dir)]
        )
    ]
    const usedNames = new Set([
        ...specs.flatMap((spec) => (spec.chart.kind === "repository" ? [spec.chart.chart] : [])),
        ...dependencies.flatMap((dependency) =>
            dependency.dir === undefined ? [dependency.name] : []
        )
    ])
    const releases: ReleaseSpec[] = []
    for (const chart of index.charts) {
        if (
            chart.library ||
            usedDirs.some((dir) => sameFile(dir, resolve(chart.dir))) ||
            usedNames.has(chart.name)
        )
            continue
        const chartFile = join(chart.dir, CHART_FILE)
        releases.push({
            id: `${chartFile}:defaults`,
            name: chart.name,
            origin: CHART_DEFAULTS,
            appFile: chartFile,
            appLine: chartNameLine(chartFile),
            releaseName: chart.name,
            namespace: undefined,
            chart: { kind: "directory", dir: chart.dir },
            layers: []
        })
        for (const file of chart.environmentFiles) {
            const environment = basename(file).replace(/^values[-_.]|\.ya?ml$/gi, "")
            releases.push({
                id: `${file}:environment`,
                name: `${chart.name} (${environment})`,
                origin: "Values file beside the chart",
                appFile: file,
                appLine: 0,
                releaseName: chart.name,
                namespace: undefined,
                chart: { kind: "directory", dir: chart.dir },
                layers: [{ kind: "file", label: basename(file), fsPath: file, raw: basename(file) }]
            })
        }
    }
    return releases
}

/**
 * Takes the chart from the workspace for a release that names a chart of the same name and version from a repository that the workspace publishes.
 * Its templates then show the values of the release, and no download happens.
 * The origin of the release says so.
 * A chart of the same name and version from another project stays a download, since it may hold other templates.
 */
function preferWorkspaceCharts(
    specs: ReleaseSpec[],
    index: WorkspaceIndex,
    checkoutOf: CheckoutOf
): ReleaseSpec[] {
    return specs.map((spec) => {
        const ref = spec.chart
        if (ref.kind !== "repository") return spec
        const local = index.charts.find(
            (chart) =>
                chart.name === ref.chart &&
                chart.version === ref.version &&
                publishes(chart, ref.repoURL, index, checkoutOf)
        )
        if (local === undefined) return spec
        return {
            ...spec,
            origin: `${spec.origin} (chart from the workspace)`,
            chart: { kind: "directory", dir: local.dir }
        }
    })
}

/**
 * True if the workspace chart plausibly comes from the chart repository at `repoURL`.
 * The chart has to lie in the checkout that `repoURL` maps to, as the `repositories` setting maps it.
 * Otherwise a remote of the checkout that holds the chart, or a `home` or `sources` entry of its Chart.yaml, has to lead to the same project.
 */
function publishes(
    chart: WorkspaceChart,
    repoURL: string,
    index: WorkspaceIndex,
    checkoutOf: CheckoutOf
): boolean {
    const mapped = checkoutOf(repoURL)
    if (mapped !== undefined && (sameFile(chart.dir, mapped) || isInside(chart.dir, mapped)))
        return true
    const holder = index.checkouts
        .filter((checkout) => sameFile(chart.dir, checkout) || isInside(chart.dir, checkout))
        .sort((a, b) => b.length - a.length)[0]
    const projects = [...(holder === undefined ? [] : remotesOf(holder)), ...chart.projectURLs]
    return projects.some((project) => publishedBy(repoURL, project))
}

/**
 * Loads the chart of a release and merges its layers. `charts` keeps each chart that got loaded, by folder.
 * A chart that does not download fails the release: a chart of the same name in the workspace may hold other templates.
 * A chart whose dependencies did not build loads without them and names the failure among the problems of the release.
 * Without helm, the problem stays out, since the message on missing helm names it once per path.
 */
export async function loadRelease(
    spec: ReleaseSpec,
    cacheDir: string,
    helmPath: string,
    readText: ReadText = readFromDisk,
    charts: Map<string, LoadedChart> = new Map(),
    log: Log = SILENT,
    onDownload?: OnDownload,
    timings?: Timings
): Promise<Release> {
    const title = () => releaseTitle(spec)
    const dir = await timed(timings, "Chart lookups", title, () =>
        chartDir(spec.chart, cacheFolders(cacheDir).charts, helmPath, log, onDownload)
    )
    let chart = charts.get(dir)
    if (chart?.dependencyFailure !== undefined && !backedOff(chart.dependencyFailure))
        chart = undefined
    if (chart === undefined) {
        const build = await timed(timings, "Dependency builds", title, () =>
            buildDependencies(dir, cacheDir, helmPath, log, onDownload)
        )
        const started = Date.now()
        chart = await timed(timings, "Chart loads", title, () => loadChart(dir, cacheDir, build))
        // Installing helm or fixing the setting has to build at once.
        if (build.failure?.helmMissing !== true) charts.set(dir, chart)
        log.debug(
            `Read the chart ${chart.name} ${chart.version} from ${dir} in ${durationSince(started)}`
        )
    }
    const loaded = chart
    const release = timedSync(timings, "Value merges", title, () =>
        buildRelease(spec, loaded, readText)
    )
    release.problems.unshift(...(spec.problems ?? []))
    const failure = chart.dependencyFailure
    if (failure !== undefined && !failure.helmMissing) release.problems.push(failure.message)
    return release
}

/**
 * A step of discovery that calls helm or git and can take seconds: a chart that downloads, a version range that resolves, a release that renders or a Git repository that clones or fetches.
 */
export interface Activity {
    kind: "download" | "resolve" | "render" | "fetch"
    /**
     * The chart and its version for a download or a range, such as `web 1.2.0` or `web ^1.2.0`. The title of the release for a render.
     * The repository for a fetch, such as `web`, with the revision where its files get written out, such as `web v1.2.0`.
     */
    name: string
}

/** A release that did not load, with the reason. */
export interface Failure {
    spec: ReleaseSpec
    /** The first line of the error, for a list of one line per release such as the status bar tooltip. */
    reason: string
    /** The lines of the error after `reason`, such as the cause that `tar` prints below `Command failed` or the code frame of a YAML error. */
    details: string[]
}

export interface Discovery {
    releases: Release[]
    failures: Failure[]
    /** The renders that discovery ran to find Applications, by release id. */
    rendered: Map<string, Rendered>
    renderErrors: Map<string, string>
    /** Why a file yields fewer releases than it describes, such as a generator of an ApplicationSet that reads state outside the workspace. */
    notes: SourceNote[]
    /** What the output channel shows alone, such as a YAML error that the editor marks already. */
    logs: SourceNote[]
    index: WorkspaceIndex
    /** Whether a download or a render failed since `helmPath` names no program. */
    helmMissing: boolean
}

/**
 * Finds every release of the workspace and loads it.
 * A release whose chart renders Argo CD Applications gets rendered. Each Application in the output becomes a release of its own.
 */
export async function discover(
    roots: readonly string[],
    cacheDir: string,
    helmPath: string,
    options: DiscoveryOptions & {
        charts?: Map<string, LoadedChart>
        /** Renders of an earlier discovery, taken in place of rendering the same release again. */
        renders?: ReadonlyMap<string, Rendered>
        /** Renders kept on disk, read where a release renders Applications and its inputs stayed the same. */
        cache?: RenderCache
        /** Called after each release loads. The total grows as renders turn up Applications. */
        onProgress?: (done: number, total: number) => void
        /**
         * Called as a chart starts and ends downloading and as a release starts and ends rendering, with one object for both calls.
         * A chart in the download folder and a render on disk start nothing.
         */
        onActivity?: (activity: Activity, phase: "start" | "end") => void
    } = {}
): Promise<Discovery> {
    const readText = options.readText ?? readFromDisk
    const charts = options.charts ?? new Map<string, LoadedChart>()
    const { timings } = options
    let read = timedSync(timings, "Release file reads", "", () => discoverSpecs(roots, options))
    const { index } = read
    const { specs, notes, logs } = read
    const discovery: Discovery = {
        releases: [],
        failures: [],
        rendered: new Map(),
        renderErrors: new Map(),
        notes,
        logs,
        index,
        helmMissing: false
    }
    const seen = new Set<string>()
    /** The specs visited so far, which get their places before a render gets named. */
    const known: ReleaseSpec[] = []
    const progress = { done: 0, total: 0 }
    const report = () => options.onProgress?.(progress.done, progress.total)
    const rendersApps = new Map<string, boolean>()
    /** Reports `work` as running until it settles, failed or not. */
    const track = (activity: Activity, work: Promise<unknown>) => {
        const { onActivity } = options
        if (onActivity === undefined) return
        onActivity(activity, "start")
        const end = () => onActivity(activity, "end")
        void work.then(end, end)
    }
    /** Loads a release and renders a chart that renders Applications, handing back the Applications it found. */
    const visit = async (spec: ReleaseSpec, depth: number): Promise<ReleaseSpec[]> => {
        let release: Release
        try {
            release = await loadRelease(
                spec,
                cacheDir,
                helmPath,
                readText,
                charts,
                options.log,
                (name, download, resolving) =>
                    track({ kind: resolving ? "resolve" : "download", name }, download),
                timings
            )
        } catch (error) {
            if (error instanceof HelmNotFoundError) discovery.helmMissing = true
            const { headline, details } = errorLines(error, options.workspacePath)
            discovery.failures.push({ spec, reason: headline, details })
            return []
        }
        discovery.releases.push(release)
        if (release.chart.dependencyFailure?.helmMissing === true) discovery.helmMissing = true
        if (depth >= MAX_APPLICATION_DEPTH) return []
        const dir = release.chart.dir
        if (!rendersApps.has(dir)) rendersApps.set(dir, rendersApplications(release.chart))
        if (rendersApps.get(dir) !== true) return []
        let rendered = options.renders?.get(spec.id)
        try {
            rendered ??= await cachedRender(
                release,
                helmPath,
                options.cache,
                options.log,
                (render) => {
                    // The places get set again over the final list once every release has loaded.
                    placeReleases(known)
                    track({ kind: "render", name: releaseTitle(spec) }, render)
                },
                timings
            )
        } catch (error) {
            if (error instanceof HelmNotFoundError) discovery.helmMissing = true
            discovery.renderErrors.set(spec.id, messageOf(error))
            return []
        }
        discovery.rendered.set(spec.id, rendered)
        const readRendered = () => {
            const current = read
            const before = current.pending()
            const found = timedSync(
                timings,
                "Reads of rendered Applications",
                () => releaseTitle(spec),
                () =>
                    renderedApplications(
                        release,
                        rendered.manifests,
                        { files: current.context.files, checkoutOf: current.context.checkoutOf },
                        readText
                    )
            )
            return { ...found, waiting: current.pending() > before }
        }
        let found = readRendered()
        for (let round = 1; round < MAX_GIT_ROUNDS && found.waiting; round++) {
            await fetchGit()
            found = readRendered()
        }
        release.problems.push(...found.problems)
        return found.specs
    }
    /** Clones, fetches and writes out what the lookups of the Git cache asked for. */
    const fetchGit = () =>
        options.gitCache?.fetchPending(options.log, (name, work) => {
            track({ kind: "fetch", name }, work)
            void timed(timings, "Git fetches", name, () => work).catch(() => {})
        }) ?? Promise.resolve()
    /** Visits the releases that no earlier step visited, counting each for the progress. */
    const visitAll = async (items: readonly ReleaseSpec[], depth: number): Promise<void> => {
        const fresh: ReleaseSpec[] = []
        for (const spec of items) {
            if (seen.has(spec.id)) continue
            seen.add(spec.id)
            fresh.push(spec)
        }
        known.push(...fresh)
        progress.total += fresh.length
        report()
        await inBatches(fresh, async (spec) => {
            const children = await visit(spec, depth)
            progress.done++
            report()
            await visitAll(children, depth + 1)
        })
    }
    const ready = specs.filter((spec) => !read.waiting.has(spec))
    await Promise.all([
        visitAll(ready, 1),
        (async () => {
            // Each round reads the files again once the Git cache holds what the last round asked for.
            for (let round = 0; round < MAX_GIT_ROUNDS && read.waitingFiles > 0; round++) {
                await fetchGit()
                read = timedSync(timings, "Release file reads", "", () =>
                    discoverSpecs(roots, { ...options, index })
                )
                discovery.notes = read.notes
                discovery.logs = read.logs
                await visitAll(
                    read.specs.filter((spec) => !read.waiting.has(spec)),
                    1
                )
            }
            await visitAll(read.specs, 1)
        })()
    ])
    // A chart that only rendered Applications use gets no guessed release, so the guesses wait for the renders.
    const used = [
        ...discovery.releases.map((release) => release.spec),
        ...discovery.failures.map((failure) => failure.spec)
    ]
    const loadedDirs = discovery.releases.flatMap((release) => {
        const { gitCache } = options
        const twin =
            gitCache === undefined
                ? undefined
                : workspaceTwin(release.chart.dir, gitCache, read.context.checkoutOf)
        return twin === undefined ? [release.chart.dir] : [release.chart.dir, twin]
    })
    await visitAll(chartReleases(index, used, loadedDirs), 1)
    placeReleases([
        ...discovery.releases.map((release) => release.spec),
        ...discovery.failures.map((failure) => failure.spec)
    ])
    return discovery
}

/** Runs `work` on each item, a few items at a time. */
export async function inBatches<T>(
    items: readonly T[],
    work: (item: T) => Promise<void>,
    concurrency = DISCOVERY_CONCURRENCY
): Promise<void> {
    let next = 0
    const worker = async () => {
        while (next < items.length) await work(items[next++]!)
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
}

/**
 * Reads the Argo CD Applications in the output of `helm template` for a release, and the Applications that its ApplicationSets generate.
 * The values come from the output. The key positions of an Application come from the template file, read with each template action blanked out.
 * An Application of an ApplicationSet keeps the line of `template.metadata.name` in the template file and no key positions.
 * Hands back why an ApplicationSet yields fewer Applications, for the problems of the parent.
 */
export function renderedApplications(
    parent: Release,
    manifests: string,
    context: SourceContext,
    readText: ReadText = readFromDisk
): { specs: ReleaseSpec[]; problems: string[] } {
    const specs: ReleaseSpec[] = []
    const problems: string[] = []
    const shapes = new Map<string, ReleaseSpec[]>()
    const setLines = new Map<string, number[]>()
    const countPerTemplate = new Map<string, number>()
    const setsPerTemplate = new Map<string, number>()
    for (const { text: body, templatePath: source } of renderedDocuments(manifests)) {
        if (!holdsApplication(body)) continue
        const templateFile =
            source === undefined ? parent.spec.appFile : sourceFile(parent.chart, source)
        if (/kind:\s*ApplicationSet\b/.test(body)) {
            const count = setsPerTemplate.get(templateFile) ?? 0
            setsPerTemplate.set(templateFile, count + 1)
            let lines = setLines.get(templateFile)
            if (lines === undefined) {
                lines = templateSetLines(templateFile, readText)
                setLines.set(templateFile, lines)
            }
            const reading = readApplicationSetsWithSkips(
                { fsPath: templateFile, text: body },
                context
            )
            const where = source === undefined ? "" : ` (${source})`
            problems.push(...reading.skips.map((skip) => skip.message + where))
            const nameLine = lines.length === 1 ? lines[0] : lines[count]
            for (const spec of reading.releases)
                specs.push({
                    ...spec,
                    id: `${parent.spec.id}>${spec.name}`,
                    parent: parent.spec,
                    origin: "Argo CD ApplicationSet rendered by a chart",
                    ...placeIn(templateFile, nameLine, parent.spec),
                    layers: spec.layers.map((layer) =>
                        adoptPositions(layer, undefined, templateFile)
                    )
                })
            continue
        }
        const rendered = readApplications(templateFile, body, context.checkoutOf)
        let shape = shapes.get(templateFile)
        if (shape === undefined) {
            shape = templateApplications(templateFile, readText)
            shapes.set(templateFile, shape)
        }
        for (const spec of rendered) {
            const count = countPerTemplate.get(templateFile) ?? 0
            countPerTemplate.set(templateFile, count + 1)
            const twin = shape.length === 1 ? shape[0] : shape[count]
            specs.push({
                ...spec,
                id: `${parent.spec.id}>${spec.name}`,
                parent: parent.spec,
                origin: "Argo CD Application rendered by a chart",
                ...placeIn(templateFile, twin?.appLine, parent.spec),
                layers: spec.layers.map((layer) => adoptPositions(layer, twin, templateFile))
            })
        }
    }
    return { specs, problems }
}

/** The line of a rendered Application in its template file, or the place of the parent where the template yields no line, such as a template that does not parse. */
function placeIn(
    templateFile: string,
    line: number | undefined,
    parent: ReleaseSpec
): Pick<ReleaseSpec, "appFile" | "appLine"> {
    if (line === undefined) return { appFile: parent.appFile, appLine: parent.appLine }
    return { appFile: templateFile, appLine: line }
}

function templateSetLines(templateFile: string, readText: ReadText): number[] {
    try {
        return templateNameLines(templateSkeleton(readText(templateFile)))
    } catch {
        return []
    }
}

function templateApplications(templateFile: string, readText: ReadText): ReleaseSpec[] {
    try {
        return readApplications(
            templateFile,
            templateSkeleton(readText(templateFile)),
            () => undefined
        )
    } catch {
        return []
    }
}

/** Takes the key positions of a layer from the same layer in the template, since the rendered text sits in no file. */
function adoptPositions(
    layer: LayerSource,
    twin: ReleaseSpec | undefined,
    templateFile: string
): LayerSource {
    if (layer.kind === "file") return layer
    const same = twin?.layers.find(
        (candidate) => candidate.kind === layer.kind && candidate.label === layer.label
    )
    if (layer.kind === "inline")
        return {
            ...layer,
            fsPath: templateFile,
            offset:
                same?.kind === "inline" && lineCount(same.text) === lineCount(layer.text)
                    ? same.offset
                    : undefined
        }
    const sites =
        same !== undefined && (same.kind === "object" || same.kind === "parameters")
            ? same.sites
            : new Map()
    return { ...layer, fsPath: templateFile, sites }
}

function lineCount(text: string): number {
    return text.split("\n").length
}

/**
 * Blanks out the template actions of a chart template and keeps its lines, so a YAML parser reads the keys around them.
 * A line holding nothing but actions turns empty. An action inside a line turns into underscores of its length.
 */
export function templateSkeleton(text: string): string {
    const replaced = text.replace(/\{\{[\s\S]*?\}\}/g, (action) => action.replace(/[^\n]/g, "_"))
    const original = text.split("\n")
    return replaced
        .split("\n")
        .map((line, index) =>
            /^\s*\{\{/.test(original[index]!) && /^[\s_]*$/.test(line) ? "" : line
        )
        .join("\n")
}
