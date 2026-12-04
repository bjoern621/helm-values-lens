import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises"
import {
    basename,
    dirname,
    isAbsolute,
    join,
    normalize,
    parse as parsePath,
    relative,
    resolve,
    sep
} from "node:path"
import type { ChartRef } from "./argo"
import {
    type ChartFile,
    type DeclaredDependency,
    DEPENDENCY_FILES,
    holdsChart,
    LOCK_FILES,
    readChartFile
} from "./chartFile"
import type { Layer } from "./coalesce"
import { sha256 } from "./hash"
import { HelmNotFoundError } from "./helmBinary"
import { type Log, SILENT, durationSince } from "./log"
import {
    backedOff,
    cacheFolders,
    failedTryLine,
    type Failure,
    FolderRecords,
    freshPartial,
    placeInto,
    pruneUnread,
    retryText,
    safeName,
    shared,
    touch,
    writeIntoPlace
} from "./diskCache"
import { removeTree } from "./move"
import { isFile, isFolder, isInside, mtimeOf, treeStampOffThread } from "./paths"
import {
    ProgramError,
    ProgramFailedError,
    ProgramTimeoutError,
    runHelm,
    runProgram
} from "./process"
import { type ChartSchema, readSchema } from "./schema"
import { displayURL, FileError, firstLine, helmError, inOneLine, messageOf } from "./text"
import { parse } from "./yaml"
import { type KeySite, parseValues, pathKey, type ValuePath } from "./yamlPaths"

/** A chart in the `charts/` folder of another, or in the `charts/` folder of such a dependency. */
export interface Dependency {
    /** The keys that its values sit under in the chart of the release: the alias or the name of each chart on the way down, such as `["web", "cache"]`. */
    path: ValuePath
    /** Names the dependency on screen and in `Release.disabled`: its `path` joined with dots, such as `web.cache`. */
    key: string
    dir: string
    /** The index of its defaults in `LoadedChart.layers`. */
    layerIndex: number
    /**
     * Paths in the values of the release whose first boolean value turns the dependency on or off.
     * The `condition` in the Chart.yaml of the parent names each relative to the values of the parent.
     */
    conditions: string[]
    tags: string[]
}

/** A chart on disk with the charts that it depends on. */
export interface LoadedChart {
    dir: string
    name: string
    version: string
    /** The defaults of the chart and of each dependency, each dependency after its own dependencies and before its parent. */
    layers: Layer[]
    dependencies: Dependency[]
    /** The `values.schema.json` of the chart and of each dependency that has one. */
    schemas: ChartSchema[]
    /**
     * The archives and folders that `helm dependency build` added in the cache for the dependencies that the `charts/` folder of `dir` lacks.
     * A render links the files of the chart into a folder that adds them to its `charts/` folder.
     */
    built?: string[]
    /** The folders that the `file://` repositories of the dependencies lead to. A change in one calls for a new build. */
    dependencySources?: string[]
    /** Why the dependencies that `charts/` lacks did not build. */
    dependencyFailure?: BuildFailure
}

/** A `helm dependency build` that failed. `retryAt` of `src/diskCache.ts` gives the time from which the next read of the chart may try again. */
export interface BuildFailure extends Failure {
    helmMissing: boolean
}

/** What `buildDependencies` found for a chart. Both fields stay unset for a chart whose `charts/` folder holds every dependency. */
export interface DependencyBuild {
    /** The `charts/` folder that `helm dependency build` filled in the cache. */
    folder?: string
    sources?: string[]
    failure?: BuildFailure
}

/** How long a download may take before it counts as failed. An unreachable registry otherwise holds discovery for minutes. */
const PULL_TIMEOUT_MS = 45_000

/** How long `helm dependency build` may take. It downloads each dependency and the index of each repository that they come from. */
const BUILD_TIMEOUT_MS = 120_000

/** How long `helm env` may take. It reads the environment and the defaults of helm on this machine alone. */
const HELM_ENV_TIMEOUT_MS = 10_000

/** How long `tar` may take to unpack a packaged dependency, which holds the extension host meanwhile. */
const UNPACK_TIMEOUT_MS = 30_000

/**
 * The longest part of an archive's file name that the folder of its unpacked chart keeps.
 * tar of Windows fails on a path past 260 characters.
 * The folder of the cache takes about 100 of them.
 */
const UNPACKED_STEM_LENGTH = 40

/**
 * A build of the dependencies that no window read for this long gets deleted.
 * Every workspace shares the folder. None knows which charts the others hold.
 */
const BUILD_UNREAD_LIFETIME_MS = 30 * 24 * 60 * 60_000

/** The start of the folder name of each build of dependencies in the cache of charts. */
const BUILD_PREFIX = "deps_"

/**
 * The file in a build of dependencies whose modification time tells when helm built them.
 * The time of the folder tells when a window last read the build, for `dropUnreadBuilds`.
 */
const BUILT_STAMP = ".built"

/** How many version ranges resolve behind the reads at once, near the releases that discovery loads at once. */
const REFRESH_CONCURRENCY = 4

/** How long the check for a web page in place of a chart may take after a failed download. */
const PAGE_CHECK_TIMEOUT_MS = 10_000

const pulls = new Map<string, Promise<string>>()

/** The failed downloads by target folder, read from and written to a file in their cache folder. */
const failedPulls = new FolderRecords<Failure>("failed-pulls.json")
/** The time of the last `forgetFailedPulls` by cache folder. A build of dependencies with a version range from before it builds again. */
const forgotten = new Map<string, number>()

/**
 * How long a version range, such as `0.*` or an empty version, keeps the version that it resolved to, across restarts of VS Code.
 * `forgetFailedPulls` lets each range resolve again before that.
 */
const RANGE_REFRESH_DURATION_MS = 24 * 60 * 60_000

/** A version that names one release of a chart. Any other version, the empty one included, names a range that helm resolves against the repository. */
const EXACT_VERSION = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

interface Resolution {
    version: string
    at: number
}

/** The version that each range resolved to by its download folder, read from and written to a file in their cache folder. */
const resolutions = new FolderRecords<Resolution>("resolved-versions.json")
/** The resolutions in flight by download folder, so that releases that ask for one range at once share one download. */
const resolving = new Map<string, Promise<string>>()

/** A version range that resolved again behind the versions that a read took: `moved` where it resolved to other versions. */
export interface RangeRefresh {
    /** The chart and the range, such as `web 1.*`, or the chart whose dependencies got built, such as `web dependencies`. */
    name: string
    moved: boolean
}

const rangeRefreshListeners = new Set<(refresh: RangeRefresh) => void>()
let refreshesRunning = 0
/** The refreshes that wait or run by their folder, so that a read of a range during its refresh starts no second one. */
const refreshesPending = new Set<string>()
/** The refreshes that wait for one of `REFRESH_CONCURRENCY` slots, in the order that they asked. */
const refreshesWaiting: (() => void)[] = []

/**
 * Calls `listener` after each refresh of a version range behind the versions that it resolved to before: a chart of a range and a build of dependencies with a range.
 * Hands back the call that stops it.
 */
export function onRangeRefreshed(listener: (refresh: RangeRefresh) => void): () => void {
    rangeRefreshListeners.add(listener)
    return () => rangeRefreshListeners.delete(listener)
}

/**
 * Returns the folder of a chart, pulling a chart from a Helm repository into `cacheDir` once per version.
 * An OCI registry takes a `repoURL` without a scheme, as Argo CD writes it, or with `oci://`.
 * Releases that ask for one chart at once share one download.
 * A failed download fails again without a retry for `PULL_RETRY_DELAY_MS`, or until `forgetFailedPulls`.
 * A version range takes the version that it resolved to before and resolves again behind it after `RANGE_REFRESH_DURATION_MS` (`onRangeRefreshed`).
 */
export async function chartDir(
    ref: ChartRef,
    cacheDir: string,
    helmPath: string,
    log: Log = SILENT,
    onDownload?: OnDownload
): Promise<string> {
    if (ref.kind === "directory") return ref.dir
    if (ref.kind === "unresolved") throw new Error(ref.reason)
    if (!EXACT_VERSION.test(ref.version))
        return rangeChartDir(ref, cacheDir, helmPath, log, onDownload)
    const target = versionFolder(cacheDir, ref)
    const chartFolder = join(target, ref.chart)
    if (holdsChart(chartFolder)) return chartFolder
    const failed = failedPulls.get(target)
    if (backedOff(failed)) throw new Error(retryText(failed!))
    await shared(pulls, target, () =>
        loggedPull(
            ref,
            target,
            () => pullVersion(ref, target, helmPath),
            log,
            (download) => onDownload?.(`${ref.chart} ${ref.version}`, download, false)
        )
    )
    return chartFolder
}

type RepositoryChart = { repoURL: string; chart: string; version: string }

/** Where helm pulls a chart from, read from the `repoURL` that a source names. */
export interface HelmRepository {
    /** An OCI registry, which a `repoURL` without `http://` or `https://` names. */
    oci: boolean
    /** The URL that helm reads: a Helm repository without its trailing slashes, or the path of a registry without `oci://`. */
    url: string
    /**
     * The name of the repository in the cache and in messages: `url` without a user name or a password.
     * Two `repoURL` that name one repository, such as `https://charts.example.com` and `https://charts.example.com/`, share it.
     */
    key: string
}

/** Reads the `repoURL` of a source as helm reads it. */
export function helmRepository(repoURL: string): HelmRepository {
    const oci = !/^https?:\/\//.test(repoURL)
    const url = repoURL.replace(/^oci:\/\//, "").replace(/\/+$/, "")
    return { oci, url, key: displayURL(url) }
}

/**
 * Tells whether `url` opens on `oci://`, the way helmfile, kustomize and Flux name an OCI registry.
 * Argo CD names one without a scheme, which `helmRepository` reads as well.
 */
export function hasOciScheme(url: string): boolean {
    return url.startsWith("oci://")
}

/** Splits an OCI chart URL such as `oci://ghcr.io/org/charts/app` into the registry path and the chart. */
export function splitOciChart(url: string): { repoURL: string; chart: string } {
    const path = helmRepository(url).url
    const slash = path.lastIndexOf("/")
    return { repoURL: path.slice(0, Math.max(slash, 0)), chart: path.slice(slash + 1) }
}

/**
 * Gets each call of `helm pull` with the chart and its version, such as `web 1.2.0`. A chart in the cache or a remembered failure calls none.
 * A range gets `resolving` and its name as written, such as `web ^1.2.0` or `web (latest)`, since helm resolves it and downloads in one call.
 */
export type OnDownload = (chart: string, download: Promise<unknown>, resolving: boolean) => void

/** The folder that holds the download of one version of a chart, or of a range in the cache from before ranges resolved. */
function versionFolder(cacheDir: string, ref: RepositoryChart): string {
    return join(
        cacheDir,
        safeName(`${helmRepository(ref.repoURL).key}_${ref.chart}_${ref.version}`)
    )
}

/** The folder of a downloaded version of a chart, or undefined where that version has no download. */
function downloadedChart(cacheDir: string, ref: RepositoryChart): string | undefined {
    const folder = versionFolder(cacheDir, ref)
    return holdsDownloadOf(ref.chart)(folder) ? join(folder, ref.chart) : undefined
}

/** Tells whether a download folder holds the whole chart `chart`, which helm unpacks into a folder of that name. */
function holdsDownloadOf(chart: string): (folder: string) => boolean {
    return (folder) => holdsChart(join(folder, chart))
}

/**
 * Pulls one version of a chart into `target`.
 * A download that another window put there first stays, since that window may read it.
 * The download of this call then goes.
 */
async function pullVersion(
    ref: RepositoryChart,
    target: string,
    helmPath: string
): Promise<string> {
    await writeIntoPlace(
        target,
        (partial) => pullChart(ref, partial, helmPath),
        holdsDownloadOf(ref.chart)
    )
    return target
}

/**
 * Pulls the newest version of a chart that a range allows into a partial folder beside `target`, then moves it to the folder of that version.
 * Another window that resolves the range at the same time pulls into a partial folder of its own.
 * Hands back the version.
 */
async function pullRange(ref: RepositoryChart, target: string, helmPath: string): Promise<string> {
    const partial = await freshPartial(target)
    let version: string
    try {
        await pullChart(ref, partial, helmPath)
        version = String(readChartFile(join(partial, ref.chart)).version ?? "")
    } catch (error) {
        await removeTree(partial)
        throw error
    }
    await placeInto(
        partial,
        versionFolder(dirname(target), { ...ref, version }),
        holdsDownloadOf(ref.chart)
    )
    return version
}

/** The folder that a range downloads into before it moves to the folder of the version that it resolved to. */
function rangeFolder(cacheDir: string, ref: RepositoryChart): string {
    const key = hashOf(`${helmRepository(ref.repoURL).key}\n${ref.chart}\n${ref.version}`)
    return join(cacheDir, `range-${key}`)
}

async function rangeChartDir(
    ref: RepositoryChart,
    cacheDir: string,
    helmPath: string,
    log: Log,
    onDownload: OnDownload | undefined
): Promise<string> {
    const target = rangeFolder(cacheDir, ref)
    if (resolutions.get(target) === undefined) {
        await shared(adoptions, target, () => adoptRangeDownload(ref, cacheDir, target))
    }
    const known = resolutions.get(target)
    const knownDir =
        known === undefined
            ? undefined
            : downloadedChart(cacheDir, { ...ref, version: known.version })
    const failed = failedPulls.get(target)
    if (known !== undefined && knownDir !== undefined) {
        if (Date.now() - known.at >= RANGE_REFRESH_DURATION_MS && !backedOff(failed))
            void refreshBehind(target, rangeName(ref), () =>
                shared(resolving, target, () =>
                    resolveRange(ref, target, helmPath, log, onDownload)
                ).then(() => resolutions.get(target)?.version !== known.version)
            )
        return knownDir
    }
    if (backedOff(failed)) throw new Error(retryText(failed!))
    return shared(resolving, target, () => resolveRange(ref, target, helmPath, log, onDownload))
}

/**
 * Resolves a version range again while each read takes the versions that it resolved to before, which a slow repository would otherwise hold for a minute.
 * `refresh` resolves whether the versions moved.
 * A failure stays in the log and in `failedPulls`.
 * A refresh of `folder` that waits or runs takes the place of a second one.
 */
async function refreshBehind(
    folder: string,
    name: string,
    refresh: () => Promise<boolean>
): Promise<void> {
    if (refreshesPending.has(folder)) return
    refreshesPending.add(folder)
    let moved: boolean
    try {
        while (refreshesRunning >= REFRESH_CONCURRENCY)
            await new Promise<void>((resume) => refreshesWaiting.push(resume))
        refreshesRunning++
        try {
            moved = await refresh().catch(() => false)
        } finally {
            refreshesRunning--
            refreshesWaiting.shift()?.()
        }
    } finally {
        refreshesPending.delete(folder)
    }
    for (const listener of rangeRefreshListeners) listener({ name, moved })
}

/** The chart and its range, such as `web 1.*` or `web (latest)`. */
function rangeName(ref: RepositoryChart): string {
    return `${ref.chart} ${ref.version === "" ? "(latest)" : ref.version}`
}

/** Pulls the newest version of a chart that a range allows and moves it to the folder of that version. */
async function resolveRange(
    ref: RepositoryChart,
    target: string,
    helmPath: string,
    log: Log,
    onDownload: OnDownload | undefined
): Promise<string> {
    const version = await loggedPull(
        ref,
        target,
        () => pullRange(ref, target, helmPath),
        log,
        (download) => onDownload?.(rangeName(ref), download, true)
    )
    const cacheDir = dirname(target)
    resolutions.set(target, { version, at: Date.now() })
    log.info(
        `${ref.version === "" ? `The latest ${ref.chart}` : `${ref.chart} ${ref.version}`} resolved to ${version}`
    )
    return join(versionFolder(cacheDir, { ...ref, version }), ref.chart)
}

/**
 * Takes over the download of a range that a cache from before ranges resolved holds under the range itself, such as `web_0._`.
 * Its version counts as resolved long ago: the next `chartDir` resolves the range again and falls back to it.
 * A download that does not move stays where it is, and the range downloads again.
 */
async function adoptRangeDownload(
    ref: RepositoryChart,
    cacheDir: string,
    target: string
): Promise<void> {
    const old = versionFolder(cacheDir, ref)
    if (!holdsChart(join(old, ref.chart))) return
    const version = String(readChartFile(join(old, ref.chart)).version ?? "")
    if (!EXACT_VERSION.test(version)) return
    try {
        await moveToVersionFolder(old, cacheDir, { ...ref, version })
    } catch {
        return
    }
    resolutions.set(target, { version, at: 0 })
}

/** The adoptions of old range downloads in flight by download folder, so that releases that ask for one range at once move it once. */
const adoptions = new Map<string, Promise<void>>()

/** Moves a download to the folder of its version, or drops it where that folder holds the version already, which another release may read. */
async function moveToVersionFolder(
    download: string,
    cacheDir: string,
    ref: RepositoryChart
): Promise<void> {
    await placeInto(download, versionFolder(cacheDir, ref), holdsDownloadOf(ref.chart))
}

/** Runs `pull` for a chart, writing the start, the duration and a failure to `log` and keeping a failure on disk under `target`. */
function loggedPull(
    ref: RepositoryChart,
    target: string,
    pull: () => Promise<string>,
    log: Log,
    onPull: (pull: Promise<string>) => void
): Promise<string> {
    return loggedDownload(
        `${ref.chart} ${ref.version}`,
        helmRepository(ref.repoURL).key,
        target,
        pull,
        log,
        onPull
    )
}

/**
 * Runs a download into `target`, writing the start, the duration and a failure to `log`.
 * A failure of helm or of the server gets kept on disk, so that the next try waits for `PULL_RETRY_DELAY_MS`.
 */
async function loggedDownload(
    name: string,
    source: string,
    target: string,
    download: () => Promise<string>,
    log: Log,
    onPull: (pull: Promise<string>) => void
): Promise<string> {
    const started = Date.now()
    log.info(`Pulling ${name} from ${source}`)
    try {
        const pull = download()
        onPull(pull)
        const dir = await pull
        log.info(`Pulled ${name} in ${durationSince(started)}`)
        failedPulls.delete(target)
        return dir
    } catch (error) {
        const message = messageOf(error)
        // Installing helm or fixing the setting has to work at once, without waiting for the retry.
        if (error instanceof HelmNotFoundError) {
            log.warn(message)
            throw error
        }
        // A lock or a full disk on this machine says nothing about the server, so the next read of the releases tries again.
        if (!(error instanceof DownloadError)) {
            log.warn(
                `${name} did not reach the cache: ${message} (after ${durationSince(started)})`
            )
            throw error
        }
        const failure = { at: Date.now(), message }
        failedPulls.set(target, failure)
        // The summary after the read warns once per release that this chart failed.
        log.info(failedTryLine(failure, started))
        throw error
    }
}

/**
 * Lets the next `chartDir` for each chart in `cacheDir` download it again, failed before or not.
 * Each version range resolves again behind the version that it resolved to before.
 */
export function forgetFailedPulls(cacheDir: string): void {
    forgotten.set(cacheDir, Date.now())
    failedPulls.clear(cacheDir)
    resolutions.replaceEach(cacheDir, (resolution) => ({ ...resolution, at: 0 }))
}

/**
 * Downloads a chart into the folder `into` with `helm pull`, which unpacks it into a folder of the chart's name.
 * A chart from a Helm repository that helm's repositories file lists gets pulled by the name of that entry, after a fresh index.
 * `helm pull --repo` would ignore the credentials and the TLS files of the entry.
 */
async function pullChart(
    ref: { repoURL: string; chart: string; version: string },
    into: string,
    helmPath: string
): Promise<void> {
    const repository = helmRepository(ref.repoURL)
    const entry = repository.oci ? undefined : await repositoryEntry(repository.url, helmPath)
    await mkdir(into, { recursive: true })
    const args = repository.oci
        ? ["pull", `oci://${repository.url}/${ref.chart}`]
        : entry !== undefined
          ? ["pull", `${entry.name}/${ref.chart}`]
          : ["pull", ref.chart, "--repo", repository.url]
    if (ref.version !== "") args.push("--version", ref.version)
    args.push("--untar", "--untardir", into)
    try {
        if (entry !== undefined) await refreshIndex(entry.name, helmPath)
        await runHelm(helmPath, args, { timeoutMs: PULL_TIMEOUT_MS })
    } catch (error) {
        if (error instanceof HelmNotFoundError) throw error
        const { stdout, stderr } = error as { stdout?: string; stderr?: string }
        const reason =
            error instanceof ProgramTimeoutError
                ? error.message
                : REFUSED.test(`${stdout ?? ""}\n${stderr ?? ""}`)
                  ? refusedReason(repository, entry)
                  : (await servesWebPage(sourceUrl(ref, repository)))
                    ? "the server sent a web page in place of the chart"
                    : (helmMessage(stdout ?? "", stderr ?? "") ?? firstLine(error))
        // The command line and helm's output name the URL with its password, which the message keeps off the screen and the disk.
        throw new DownloadError(
            `${ref.chart} ${ref.version} did not download from ${repository.key}: ${reason.replaceAll(repository.url, repository.key)}`
        )
    }
}

/** Helm did not download a chart: the server failed, refused or sent something else, or helm failed. */
class DownloadError extends Error {}

/**
 * The answers of a server that turned the download away for missing or refused credentials, as helm reports them.
 * A Helm repository gives `: 401 Unauthorized` or `: 403 Forbidden`.
 * An OCI registry gives `basic credential not found` without a login and `response status code 401` with a refused one.
 */
const REFUSED = /\b40[13] (Unauthorized|Forbidden)\b|status code 40[13]\b|credential not found/i

/** An entry of helm's repositories file, without its password. */
interface RepositoryEntry {
    name: string
    url: string
    username?: string
}

/**
 * Finds the entry of helm's repositories file whose URL names the repository at `repoURL`, preferring one with a user name.
 * Returns undefined where the file is missing or lists no such entry.
 */
async function repositoryEntry(
    repoURL: string,
    helmPath: string
): Promise<RepositoryEntry | undefined> {
    let file: string
    try {
        file = (
            await runHelm(helmPath, ["env", "HELM_REPOSITORY_CONFIG"], {
                timeoutMs: HELM_ENV_TIMEOUT_MS
            })
        ).stdout.trim()
    } catch (error) {
        if (error instanceof HelmNotFoundError) throw error
        return undefined
    }
    let listed: unknown
    try {
        listed = (
            parse(await readFile(file, "utf8"), "goYamlV2") as { repositories?: unknown } | null
        )?.repositories
    } catch {
        return undefined
    }
    if (!Array.isArray(listed)) return undefined
    const matching = (listed as Partial<Record<string, unknown>>[])
        .filter(
            (entry) =>
                typeof entry.name === "string" &&
                typeof entry.url === "string" &&
                helmRepository(entry.url).url === helmRepository(repoURL).url
        )
        .map((entry) => ({
            name: entry.name as string,
            url: entry.url as string,
            username: typeof entry.username === "string" ? entry.username : undefined
        }))
    return matching.find((entry) => (entry.username ?? "") !== "") ?? matching[0]
}

/** The runs of `helm repo update` by repository name, so that charts pulled at once from one repository share one fresh index. */
const refreshes = new Map<string, Promise<unknown>>()

/**
 * Downloads the index of the repository `name` into helm's repository cache, where `helm pull <name>/<chart>` reads it.
 * Throws with the output of helm where the index did not download.
 */
async function refreshIndex(name: string, helmPath: string): Promise<void> {
    await shared(refreshes, name, () => updateRepository(name, helmPath))
}

async function updateRepository(name: string, helmPath: string): Promise<void> {
    const output = await runHelm(helmPath, ["repo", "update", name], {
        timeoutMs: PULL_TIMEOUT_MS
    })
    // helm 3 exits with 0 where an index did not download, unless `--fail-on-repo-update-fail` sits on its command line.
    if (output.stdout.includes("Unable to get an update"))
        throw new ProgramError(
            `helm repo update ${name} did not download the index`,
            output.stdout,
            output.stderr
        )
}

/** Tells the user how to give helm credentials that the repository or registry accepts. */
function refusedReason(repository: HelmRepository, entry: RepositoryEntry | undefined): string {
    if (repository.oci)
        return `the registry refused the download. To sign in, run "helm registry login ${repository.key.split("/")[0]}"`
    const add = (name: string, flags: string) =>
        `"helm repo add ${name} ${repository.key}${flags} --username <user>"`
    if (entry === undefined)
        return `the repository refused the download. To give helm your credentials, run ${add("<name>", "")}`
    if ((entry.username ?? "") === "")
        return `the repository refused the download. To give helm your credentials, run ${add(entry.name, " --force-update")}`
    return `the repository refused the credentials that helm keeps for "${entry.name}". To change them, run ${add(entry.name, " --force-update")}`
}

/**
 * What went wrong according to helm's output, in one line, or undefined where helm printed no reason.
 * helm prints each repository whose index did not download on stdout, with the reason indented under it.
 * Its error on stderr follows from that index, such as `failed to update the following repositories` or `no cached repository for helm-manager-...`.
 * helm 3 prints no error after `helm repo update`.
 */
function helmMessage(stdout: string, stderr: string): string | undefined {
    const indexReasons = [...stdout.matchAll(/^[ \t]+(\S.*)$/gm)].map((match) => match[1]!)
    const { headline, details } = helmError(stderr)
    if (indexReasons.length > 0 && (headline === "" || FOLLOWS_FROM_INDEX.test(headline)))
        return inOneLine(indexReasons)
    return headline === "" ? undefined : inOneLine([headline, ...details])
}

/** The errors of helm that follow from an index that did not download. */
const FOLLOWS_FROM_INDEX =
    /^(failed to update the following repositories|no cached repository for helm-manager-)/

/** The URL that helm asks first for the chart: its manifest in an OCI registry, or the index of a Helm repository. */
function sourceUrl(ref: RepositoryChart, repository: HelmRepository): string {
    if (!repository.oci) return `${repository.url}/index.yaml`
    const [host, ...path] = repository.url.split("/")
    return `https://${[host, "v2", ...path, ref.chart, "manifests", ref.version || "latest"].join("/")}`
}

/**
 * Tells whether `url` answers with an HTML page, such as a sign-in page that a proxy puts in front of a repository.
 * Helm reads such a page as the format that it expected and reports a parse error of that format, which differs between an OCI registry and a Helm repository.
 * A server out of reach or an answer in any other format counts as no page.
 */
export async function servesWebPage(url: string): Promise<boolean> {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(PAGE_CHECK_TIMEOUT_MS) })
        if (response.headers.get("content-type")?.includes("html")) {
            await response.body?.cancel()
            return true
        }
        const reader = response.body?.getReader()
        const first = reader === undefined ? undefined : await reader.read()
        await reader?.cancel()
        const start = new TextDecoder().decode(first?.value).trimStart().slice(0, 15).toLowerCase()
        return start.startsWith("<!doctype html") || start.startsWith("<html")
    } catch {
        return false
    }
}

/**
 * Reads the defaults of a chart and of the charts in its `charts/` folder, down to the dependencies of each dependency.
 * A `build` adds each dependency that `charts/` lacks from the folder that `helm dependency build` filled in the cache.
 */
export async function loadChart(
    dir: string,
    cacheDir: string,
    build: DependencyBuild = {}
): Promise<LoadedChart> {
    const meta = readChartFile(dir)
    const own = await chartsIn(join(dir, "charts"), cacheDir)
    const added =
        build.folder === undefined
            ? []
            : (await chartsIn(build.folder, cacheDir)).filter(
                  (built) => !own.some((each) => each.name === built.name)
              )
    const chart: LoadedChart = {
        dir,
        name: meta.name ?? dir,
        version: String(meta.version ?? ""),
        layers: [],
        dependencies: [],
        schemas: [],
        built: added.map((each) => each.entry),
        dependencySources: build.sources ?? [],
        dependencyFailure: build.failure
    }
    await addDependencies(chart, [...own, ...added], meta, [], cacheDir)
    chart.layers.push(defaultsLayer(dir, "chart values.yaml", "chart"))
    const schema = readSchema(dir, [], "values.schema.json")
    if (schema !== undefined) chart.schemas.push(schema)
    return chart
}

/** A chart in a `charts/` folder. */
interface PackedChart {
    /** The folder of the chart, or the folder in the cache that its archive got unpacked to. */
    dir: string
    name: string
    /** The folder or the archive in `charts/`. */
    entry: string
}

/** Lists the charts in the folder `chartsDir`: each folder and each archive that holds a Chart.yaml. An archive gets unpacked into `cacheDir`. */
async function chartsIn(chartsDir: string, cacheDir: string): Promise<PackedChart[]> {
    if (!isFolder(chartsDir)) return []
    const charts: PackedChart[] = []
    for (const name of readdirSync(chartsDir)) {
        const entry = join(chartsDir, name)
        const dir = isFolder(entry)
            ? entry
            : name.endsWith(".tgz")
              ? await unpackedDependency(entry, cacheDir)
              : undefined
        if (dir === undefined || !holdsChart(dir)) continue
        charts.push({ dir, name: String(readChartFile(dir).name ?? name), entry })
    }
    return charts
}

/**
 * Adds the charts in `packed` to `chart`, each after the dependencies in its own `charts/` folder.
 * `meta` holds the Chart.yaml of their parent, whose values sit under the key path `parentPath` in `chart`.
 */
async function addDependencies(
    chart: LoadedChart,
    packed: PackedChart[],
    meta: ChartFile,
    parentPath: ValuePath,
    cacheDir: string
): Promise<void> {
    for (const { dir: subDir, name: subName } of packed) {
        const subMeta = readChartFile(subDir)
        const declared =
            meta.dependencies?.filter((dependency) => dependency.name === subName) ?? []
        for (const declaration of declared.length > 0 ? declared : [{ name: subName }]) {
            const path = [...parentPath, declaration.alias ?? declaration.name]
            const key = path.join(".")
            await addDependencies(
                chart,
                await chartsIn(join(subDir, "charts"), cacheDir),
                subMeta,
                path,
                cacheDir
            )
            chart.dependencies.push({
                key,
                path,
                dir: subDir,
                layerIndex: chart.layers.length,
                conditions: (declaration.condition ?? "")
                    .split(",")
                    .map((condition) => condition.trim())
                    .filter((condition) => condition !== "")
                    .map((condition) => [...parentPath, ...condition.split(".")].join(".")),
                tags: declaration.tags ?? []
            })
            const layer = defaultsLayer(subDir, `${key} chart values.yaml`, "subchart")
            chart.layers.push(nestedUnder(layer, path))
            const schema = readSchema(subDir, path, `${key} values.schema.json`)
            if (schema !== undefined) chart.schemas.push(schema)
        }
    }
}

/**
 * The folder that a `file://` repository of a dependency leads to, relative to the chart that lists it, as `helm dependency build` reads it.
 * Returns undefined for any other repository.
 */
export function localRepository(chartDir: string, repository: unknown): string | undefined {
    if (typeof repository !== "string" || !repository.startsWith("file://")) return undefined
    const path = repository.slice("file://".length)
    return isAbsolute(path) ? normalize(path) : resolve(chartDir, path)
}

/** The builds of dependencies in flight by folder, so that the releases of one chart that load at once share one build. */
const builds = new Map<string, Promise<string>>()

/** The folder of the newest build of a version range by the folder of its first build, read from and written to a file in their cache folder. */
const laterBuilds = new FolderRecords<{ name: string }>("later-builds.json")

/**
 * Runs `helm dependency build` for a chart whose Chart.yaml lists a dependency that its `charts/` folder lacks, as `helm template` would refuse it.
 * The build runs in a copy in `cacheDir`.
 * The folder of the chart stays as it is.
 * A build gets kept by its inputs: the dependencies in Chart.yaml or requirements.yaml, the Chart.lock or requirements.lock and the files of each `file://` dependency.
 * Without a lock, a version range builds again behind the last build after `RANGE_REFRESH_DURATION_MS` or `forgetFailedPulls` (`onRangeRefreshed`).
 * Each read of a build keeps it from `dropUnreadBuilds`.
 * A failed build fails again without a retry for `PULL_RETRY_DELAY_MS`, or until `forgetFailedPulls`.
 */
export async function buildDependencies(
    dir: string,
    cacheDir: string,
    helmPath: string,
    log: Log = SILENT,
    onDownload?: OnDownload
): Promise<DependencyBuild> {
    let meta: ChartFile
    try {
        meta = readChartFile(dir)
    } catch {
        return {}
    }
    const declared = meta.dependencies ?? []
    const present = (await chartsIn(join(dir, "charts"), cacheDir)).map((each) => each.name)
    if (declared.every((dependency) => present.includes(dependency.name))) return {}
    const sources = declared
        .map((dependency) => localRepository(dir, dependency.repository))
        .filter((source): source is string => source !== undefined)
        .filter(holdsChart)
    const lock = LOCK_FILES.map((file) => join(dir, file))
        .filter(isFile)
        .map((path) => readFileSync(path, "utf8"))
        .join("")
    const pinned =
        lock !== "" ||
        declared.every(
            (dependency) =>
                localRepository(dir, dependency.repository) !== undefined ||
                EXACT_VERSION.test(String(dependency.version ?? ""))
        )
    const buildsDir = cacheFolders(cacheDir).charts
    const inputs = JSON.stringify([
        declared,
        lock,
        await Promise.all(
            sources.map(async (source) => [source, await treeStampOffThread(source)])
        ),
        present.sort()
    ])
    const target = join(buildsDir, `${BUILD_PREFIX}${hashOf(resolve(dir))}_${hashOf(inputs)}`)
    const name = `the dependencies of ${meta.name ?? basename(dir)}`
    const later = laterBuilds.get(target)
    const folder =
        later !== undefined && isFolder(join(buildsDir, later.name))
            ? join(buildsDir, later.name)
            : target
    const built = existsSync(folder)
    // The read comes first, so that the prune of a refresh that fails spares the build that it falls back to.
    if (built) touch(folder)
    if (built && (pinned || builtAt(folder) >= refreshedSince(buildsDir)))
        return { folder, sources }
    const failed = failedPulls.get(target)
    const label = `${meta.name ?? basename(dir)} dependencies`
    const build = (into: string) =>
        shared(builds, target, () =>
            loggedDownload(
                name,
                "their repositories",
                target,
                () => runDependencyBuild(dir, declared, name, into, helmPath),
                log,
                (download) => onDownload?.(label, download, false)
            )
        )
    if (built) {
        if (!backedOff(failed))
            void refreshBehind(target, label, () => rebuildBeside(folder, target, build))
        return { folder, sources }
    }
    if (backedOff(failed))
        return {
            sources,
            failure: { ...failed!, message: retryText(failed!), helmMissing: false }
        }
    try {
        await build(target)
        return { folder: target, sources }
    } catch (error) {
        return {
            sources,
            failure: {
                at: Date.now(),
                message: messageOf(error),
                // A failed download waits `PULL_RETRY_DELAY_MS`.
                // A lock or a full disk on this machine says nothing about the repositories, so the next read of the releases tries again.
                retryAt: error instanceof DownloadError ? undefined : 0,
                helmMissing: error instanceof HelmNotFoundError
            }
        }
    }
}

/**
 * Builds dependencies again into a folder beside `folder`, which the reads of the releases go on taking meanwhile.
 * Resolves whether the new build holds other archives, which name their versions.
 * Where it holds the same, `folder` takes its build time and the new folder goes.
 */
async function rebuildBeside(
    folder: string,
    target: string,
    build: (into: string) => Promise<string>
): Promise<boolean> {
    const into = `${target}_${Date.now().toString(36)}`
    await build(into)
    if (entriesOf(into) === entriesOf(folder)) {
        await writeFile(join(folder, BUILT_STAMP), "")
        await removeTree(into)
        return false
    }
    laterBuilds.set(target, { name: basename(into) })
    return true
}

/** The names in `folder` as one text, such as the archives of a build of dependencies, which name their versions. */
function entriesOf(folder: string): string {
    try {
        return readdirSync(folder).sort().join("\n")
    } catch {
        return ""
    }
}

/** When helm built the dependencies in `folder`. A build without a stamp counts as built long ago. */
function builtAt(folder: string): number {
    return mtimeOf(join(folder, BUILT_STAMP))
}

/** The time from which a build with a version range counts as current. */
function refreshedSince(buildsDir: string): number {
    return Math.max(Date.now() - RANGE_REFRESH_DURATION_MS, forgotten.get(buildsDir) ?? 0)
}

/** The hash in each cache name that this file builds. */
function hashOf(text: string): string {
    return sha256(text, 16)
}

/**
 * Builds the dependencies of the chart in `dir` into `target` with `helm dependency build`.
 * The build runs in a copy of the files that list and pin the dependencies, which keeps the digest of the lock valid.
 * Each `file://` dependency gets copied to the place that its path names relative to the copy, so that a path such as `../common` leads to it.
 * Where helm's repositories file lists each repository of the dependencies, the build refreshes the index of those alone.
 * A full refresh would download the index of every repository that helm lists and fail on one out of reach.
 */
async function runDependencyBuild(
    dir: string,
    declared: DeclaredDependency[],
    name: string,
    target: string,
    helmPath: string
): Promise<string> {
    const partial = await freshPartial(target)
    await dropUnreadBuilds(dirname(target))
    const repositories = declared
        .map((dependency) => dependency.repository)
        .filter((repository): repository is string => typeof repository === "string")
    const relativeSources = repositories
        .filter((repository) => repository.startsWith("file://"))
        .map((repository) => repository.slice("file://".length))
        .filter((path) => !isAbsolute(path))
    const ups = Math.max(0, ...relativeSources.map(leadingUps))
    const absolute = resolve(dir)
    const copy = join(
        partial,
        ...relative(parsePath(absolute).root, absolute)
            .split(sep)
            .slice(-(ups + 1))
    )
    const http = repositories.filter((repository) => /^https?:\/\//.test(repository))
    // Helm checks that a dependency without a repository sits in charts/ and leaves it there.
    const unsourced = declared
        .filter(
            (dependency) =>
                typeof dependency.repository !== "string" || dependency.repository === ""
        )
        .map((dependency) => dependency.name)
        .filter((each): each is string => typeof each === "string")
    try {
        await mkdir(copy, { recursive: true })
        for (const file of DEPENDENCY_FILES)
            if (isFile(join(dir, file))) await copyFile(join(dir, file), join(copy, file))
        for (const path of relativeSources)
            await copyLocalDependency(resolve(dir, path), resolve(copy, path), partial)
        for (const vendored of unsourced)
            if (existsSync(join(dir, "charts", vendored)))
                await cp(join(dir, "charts", vendored), join(copy, "charts", vendored), {
                    recursive: true,
                    dereference: true
                })
        const entries = await Promise.all(http.map((url) => repositoryEntry(url, helmPath)))
        const args = ["dependency", "build", copy]
        if (entries.every((entry): entry is RepositoryEntry => entry !== undefined)) {
            const named = repositories
                .filter((repository) => /^(@|alias:)/.test(repository))
                .map((repository) => repository.replace(/^(@|alias:)/, ""))
            for (const each of new Set([...entries.map((entry) => entry.name), ...named]))
                await refreshIndex(each, helmPath)
            args.push("--skip-refresh")
        }
        await runHelm(helmPath, args, { timeoutMs: BUILD_TIMEOUT_MS })
    } catch (error) {
        await removeTree(partial)
        if (!(error instanceof ProgramError)) throw error
        const reason = await buildFailure(error, http, repositories, helmPath)
        throw new DownloadError(`${name} did not download: ${reason.replaceAll(copy, dir)}`)
    }
    const charts = join(copy, "charts")
    await mkdir(charts, { recursive: true })
    for (const vendored of unsourced) await removeTree(join(charts, vendored))
    await writeFile(join(charts, BUILT_STAMP), "")
    try {
        await placeInto(charts, target)
    } finally {
        await removeTree(partial)
    }
    return target
}

/** Counts the `..` steps that a relative path takes out of its folder, such as 2 for `../../libs/common`. */
function leadingUps(path: string): number {
    const parts = normalize(path).split(/[\\/]/)
    let count = 0
    while (parts[count] === "..") count++
    return count
}

/**
 * Copies the chart that a `file://` dependency leads to into the copy of its parent, at `mirror`.
 * A folder without a Chart.yaml stays out, since a path such as `../..` would copy a whole checkout. Helm then names the missing chart.
 */
async function copyLocalDependency(source: string, mirror: string, partial: string): Promise<void> {
    if (!holdsChart(source) || !isInside(mirror, partial)) return
    await cp(source, mirror, {
        recursive: true,
        dereference: true,
        filter: (from) => basename(from) !== ".git"
    })
}

/** Deletes each build of dependencies in `buildsDir` that no window read for `BUILD_UNREAD_LIFETIME_MS`. */
function dropUnreadBuilds(buildsDir: string, now = Date.now()): Promise<void> {
    return pruneUnread(buildsDir, BUILD_UNREAD_LIFETIME_MS, now, (name) =>
        name.startsWith(BUILD_PREFIX)
    )
}

/**
 * Tells why `helm dependency build` failed, in terms that the user can act on.
 * A repository that refuses the index names the 401 on stdout, while stderr names a missing index file in helm's cache.
 */
async function buildFailure(
    error: ProgramError,
    http: string[],
    repositories: string[],
    helmPath: string
): Promise<string> {
    const { stdout, stderr } = error
    if (error instanceof ProgramTimeoutError) return error.message
    const output = `${stdout}\n${stderr}`
    if (REFUSED.test(output)) {
        const repository = http.map(helmRepository).find((each) => output.includes(each.url))
        if (repository !== undefined)
            return refusedReason(repository, await repositoryEntry(repository.url, helmPath))
        const registry = repositories
            .filter(hasOciScheme)
            .map(helmRepository)
            .find((each) => output.includes(each.url.split("/")[0] ?? each.url))
        if (registry !== undefined) return refusedReason(registry, undefined)
        return "a repository refused the download"
    }
    const index = /[\\/]([^\\/\s]+)-index\.yaml: no such file/.exec(stderr)?.[1]
    if (index !== undefined && !index.startsWith("helm-manager-"))
        return `helm keeps no index of the repository "${index}" that it lists. To download it, run "helm repo update ${index}", or remove the entry with "helm repo remove ${index}"`
    return helmMessage(stdout, stderr) ?? firstLine(error)
}

function defaultsLayer(dir: string, label: string, kind: "chart" | "subchart"): Layer {
    const fsPath = join(dir, "values.yaml")
    const text = isFile(fsPath) ? readFileSync(fsPath, "utf8") : ""
    const parsed = parseValues(text)
    return { kind, label, fsPath, offset: undefined, data: parsed.data ?? {}, sites: parsed.sites }
}

/**
 * Moves the defaults of a dependency under its key path in the chart of the release, its `global` included.
 * Helm copies the globals of the parent over the globals of the dependency at render time, which the trace leaves out.
 */
function nestedUnder(layer: Layer, path: ValuePath): Layer {
    const sites = new Map<string, KeySite>()
    for (const [siteKey, site] of layer.sites) sites.set(pathKey([...path, siteKey]), site)
    let data: unknown = layer.data ?? {}
    for (const key of [...path].reverse()) data = { [key]: data }
    return { ...layer, data, sites }
}

/**
 * Unpacks a packaged dependency into `cacheDir`, once per archive path and modification time.
 * Helm would read an unpacked copy inside `charts/` as a second dependency.
 */
async function unpackedDependency(archive: string, cacheDir: string): Promise<string> {
    const target = join(
        cacheFolders(cacheDir).dependencies,
        unpackedName(archive, statSync(archive).mtimeMs)
    )
    if (existsSync(target)) return target
    await shared(unpacks, target, () =>
        writeIntoPlace(target, (partial) => untar(archive, partial), existsSync)
    )
    return target
}

/**
 * Names the folder of an unpacked archive by the start of its file name and a hash of its path and modification time, such as `cache-1.0.0_3f2a9c0d1e4b5a6f`.
 * The path of a dependency of a dependency leads through the folder of its parent, so a name holding the whole path would grow with each level.
 */
export function unpackedName(archive: string, mtimeMs: number): string {
    const stem = basename(archive)
        .replace(/\.tgz$/, "")
        .slice(0, UNPACKED_STEM_LENGTH)
    return safeName(`${stem}_${sha256(`${archive}_${mtimeMs}`, 16)}`)
}

/** The unpacks of archives in flight by target folder, so that releases of one chart that load at once unpack each archive once. */
const unpacks = new Map<string, Promise<void>>()

/** Unpacks the chart in `archive` into the folder `into`, leaving out the folder of the chart's name that the archive holds. */
async function untar(archive: string, into: string): Promise<void> {
    await mkdir(into)
    try {
        await runProgram("tar", ["-xzf", archive, "-C", into, "--strip-components=1"], {
            timeoutMs: UNPACK_TIMEOUT_MS
        })
    } catch (error) {
        if (error instanceof ProgramTimeoutError)
            throw new FileError(archive, `did not unpack: ${messageOf(error)}`)
        if (error instanceof ProgramFailedError && error.stderr.trim() !== "")
            throw new FileError(archive, `did not unpack:\n${error.stderr.trim()}`)
        throw error
    }
}
