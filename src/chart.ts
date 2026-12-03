import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync
} from "node:fs"
import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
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
import type { Layer } from "./coalesce"
import { sha256 } from "./hash"
import { HelmNotFoundError } from "./helmBinary"
import { clock, type Log, SILENT, durationSince } from "./log"
import { freshPartial, placeInto, writeIntoPlace } from "./diskCache"
import { removeTree } from "./move"
import { isInside, treeStamp } from "./paths"
import { ProgramError, ProgramTimeoutError, runHelm, runProgram } from "./process"
import { type ChartSchema, readSchema } from "./schema"
import { firstLine, helmError, inOneLine, messageOf } from "./text"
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

/** A `helm dependency build` that failed, with the time from which the next read of the chart may try again. */
export interface BuildFailure {
    message: string
    retryAt: number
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

/** How long the check for a web page in place of a chart may take after a failed download. */
const PAGE_CHECK_TIMEOUT_MS = 10_000

/**
 * How long a failed download stays failed before the next attempt, across restarts of VS Code.
 * A registry out of reach, such as one behind a VPN, would otherwise hold every start for `PULL_TIMEOUT_MS`.
 */
export const PULL_RETRY_DELAY_MS = 60 * 60_000

const pulls = new Map<string, Promise<string>>()
interface FailedPull {
    at: number
    message: string
}

/** The failed downloads by target folder, read from and written to a file in their cache folder. */
const failedPulls = new Map<string, FailedPull>()
/** The cache folders whose file of failed downloads got read. */
const failuresRead = new Set<string>()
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
const resolutions = new Map<string, Resolution>()
/** The cache folders whose file of resolved versions got read. */
const resolutionsRead = new Set<string>()
/** The resolutions in flight by download folder, so that releases that ask for one range at once share one download. */
const resolving = new Map<string, Promise<string>>()

/**
 * Returns the folder of a chart, pulling a chart from a Helm repository into `cacheDir` once per version.
 * An OCI registry takes a `repoURL` without a scheme, as Argo CD writes it, or with `oci://`.
 * Releases that ask for one chart at once share one download.
 * A failed download fails again without a retry for `PULL_RETRY_DELAY_MS`, or until `forgetFailedPulls`.
 * A version range resolves again after `RANGE_REFRESH_DURATION_MS`, and keeps the version that it resolved to before where that fails.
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
    if (existsSync(join(chartFolder, "Chart.yaml"))) return chartFolder
    readFailures(cacheDir)
    const failed = failedPulls.get(target)
    if (failed !== undefined && Date.now() - failed.at < PULL_RETRY_DELAY_MS)
        throw new Error(
            `${failed.message}. Last try at ${clock(failed.at)}. Reload Releases tries again.`
        )
    let pull = pulls.get(target)
    if (pull === undefined) {
        pull = loggedPull(
            ref,
            target,
            () => pullVersion(ref, target, helmPath),
            log,
            (download) => onDownload?.(`${ref.chart} ${ref.version}`, download, false)
        ).finally(() => pulls.delete(target))
        pulls.set(target, pull)
    }
    await pull
    return chartFolder
}

type RepositoryChart = { repoURL: string; chart: string; version: string }

/**
 * Gets each call of `helm pull` with the chart and its version, such as `web 1.2.0`. A chart in the cache or a remembered failure calls none.
 * A range gets `resolving` and its name as written, such as `web ^1.2.0` or `web (latest)`, since helm resolves it and downloads in one call.
 */
export type OnDownload = (chart: string, download: Promise<unknown>, resolving: boolean) => void

/** The folder that holds the download of one version of a chart, or of a range in the cache from before ranges resolved. */
function versionFolder(cacheDir: string, ref: RepositoryChart): string {
    return join(cacheDir, safeName(`${ref.repoURL}_${ref.chart}_${ref.version}`))
}

/** The folder of a downloaded version of a chart, or undefined where that version has no download. */
function downloadedChart(cacheDir: string, ref: RepositoryChart): string | undefined {
    const folder = versionFolder(cacheDir, ref)
    return holdsChart(ref.chart)(folder) ? join(folder, ref.chart) : undefined
}

/** Tells whether a download folder holds the whole chart `chart`, which helm unpacks into a folder of that name. */
function holdsChart(chart: string): (folder: string) => boolean {
    return (folder) => existsSync(join(folder, chart, "Chart.yaml"))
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
        holdsChart(ref.chart)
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
        version = String(chartMeta(join(partial, ref.chart)).version ?? "")
    } catch (error) {
        await removeTree(partial)
        throw error
    }
    await placeInto(
        partial,
        versionFolder(dirname(target), { ...ref, version }),
        holdsChart(ref.chart)
    )
    return version
}

/** The folder that a range downloads into before it moves to the folder of the version that it resolved to. */
function rangeFolder(cacheDir: string, ref: RepositoryChart): string {
    const key = hashOf(`${ref.repoURL}\n${ref.chart}\n${ref.version}`)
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
    readResolutions(cacheDir)
    if (!resolutions.has(target)) {
        let adoption = adoptions.get(target)
        if (adoption === undefined) {
            adoption = adoptRangeDownload(ref, cacheDir, target).finally(() =>
                adoptions.delete(target)
            )
            adoptions.set(target, adoption)
        }
        await adoption
    }
    const known = resolutions.get(target)
    const knownDir =
        known === undefined
            ? undefined
            : downloadedChart(cacheDir, { ...ref, version: known.version })
    if (
        known !== undefined &&
        knownDir !== undefined &&
        Date.now() - known.at < RANGE_REFRESH_DURATION_MS
    )
        return knownDir
    readFailures(cacheDir)
    const failed = failedPulls.get(target)
    if (failed !== undefined && Date.now() - failed.at < PULL_RETRY_DELAY_MS) {
        if (knownDir !== undefined) return knownDir
        throw new Error(
            `${failed.message}. Last try at ${clock(failed.at)}. Reload Releases tries again.`
        )
    }
    let resolve = resolving.get(target)
    if (resolve === undefined) {
        resolve = resolveRange(ref, target, helmPath, log, onDownload).finally(() =>
            resolving.delete(target)
        )
        resolving.set(target, resolve)
    }
    try {
        return await resolve
    } catch (error) {
        if (knownDir !== undefined) return knownDir
        throw error
    }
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
        (download) =>
            onDownload?.(
                `${ref.chart} ${ref.version === "" ? "(latest)" : ref.version}`,
                download,
                true
            )
    )
    const cacheDir = dirname(target)
    resolutions.set(target, { version, at: Date.now() })
    writeResolutions(cacheDir)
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
    if (!existsSync(join(old, ref.chart, "Chart.yaml"))) return
    const version = String(chartMeta(join(old, ref.chart)).version ?? "")
    if (!EXACT_VERSION.test(version)) return
    try {
        await moveToVersionFolder(old, cacheDir, { ...ref, version })
    } catch {
        return
    }
    resolutions.set(target, { version, at: 0 })
    writeResolutions(cacheDir)
}

/** The adoptions of old range downloads in flight by download folder, so that releases that ask for one range at once move it once. */
const adoptions = new Map<string, Promise<void>>()

/** Moves a download to the folder of its version, or drops it where that folder holds the version already, which another release may read. */
async function moveToVersionFolder(
    download: string,
    cacheDir: string,
    ref: RepositoryChart
): Promise<void> {
    await placeInto(download, versionFolder(cacheDir, ref), holdsChart(ref.chart))
}

function resolutionsFile(cacheDir: string): string {
    return join(cacheDir, "resolved-versions.json")
}

function readResolutions(cacheDir: string): void {
    if (resolutionsRead.has(cacheDir)) return
    resolutionsRead.add(cacheDir)
    let saved: Record<string, Resolution>
    try {
        saved = JSON.parse(readFileSync(resolutionsFile(cacheDir), "utf8")) as Record<
            string,
            Resolution
        >
    } catch {
        return
    }
    for (const [target, resolution] of Object.entries(saved))
        if (!resolutions.has(target)) resolutions.set(target, resolution)
}

function writeResolutions(cacheDir: string): void {
    const own = [...resolutions].filter(([target]) => dirname(target) === cacheDir)
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(resolutionsFile(cacheDir), JSON.stringify(Object.fromEntries(own)))
}

/** Runs `pull` for a chart, writing the start, the duration and a failure to `log` and keeping a failure on disk under `target`. */
function loggedPull(
    ref: RepositoryChart,
    target: string,
    pull: () => Promise<string>,
    log: Log,
    onPull: (pull: Promise<string>) => void
): Promise<string> {
    return loggedDownload(`${ref.chart} ${ref.version}`, ref.repoURL, target, pull, log, onPull)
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
    const cacheDir = dirname(target)
    const started = Date.now()
    log.info(`Pulling ${name} from ${source}`)
    try {
        const pull = download()
        onPull(pull)
        const dir = await pull
        log.info(`Pulled ${name} in ${durationSince(started)}`)
        if (failedPulls.delete(target)) writeFailures(cacheDir)
        return dir
    } catch (error) {
        const { message } = error as Error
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
        failedPulls.set(target, { at: Date.now(), message })
        writeFailures(cacheDir)
        log.warn(
            `${message} (after ${durationSince(started)}). The next try waits until ${clock(Date.now() + PULL_RETRY_DELAY_MS)} or Reload Releases.`
        )
        throw error
    }
}

/**
 * Lets the next `chartDir` for each chart in `cacheDir` download it again, failed before or not.
 * Each version range resolves again and keeps the version that it resolved to before where that fails.
 */
export function forgetFailedPulls(cacheDir: string): void {
    forgotten.set(cacheDir, Date.now())
    for (const target of [...failedPulls.keys()])
        if (dirname(target) === cacheDir) failedPulls.delete(target)
    rmSync(failuresFile(cacheDir), { force: true })
    readResolutions(cacheDir)
    let stale = false
    for (const [target, resolution] of resolutions)
        if (dirname(target) === cacheDir) {
            resolution.at = 0
            stale = true
        }
    if (stale) writeResolutions(cacheDir)
}

function failuresFile(cacheDir: string): string {
    return join(cacheDir, "failed-pulls.json")
}

function readFailures(cacheDir: string): void {
    if (failuresRead.has(cacheDir)) return
    failuresRead.add(cacheDir)
    let saved: Record<string, FailedPull>
    try {
        saved = JSON.parse(readFileSync(failuresFile(cacheDir), "utf8")) as Record<
            string,
            FailedPull
        >
    } catch {
        return
    }
    for (const [target, failure] of Object.entries(saved))
        if (!failedPulls.has(target)) failedPulls.set(target, failure)
}

function writeFailures(cacheDir: string): void {
    const own = [...failedPulls].filter(([target]) => dirname(target) === cacheDir)
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(failuresFile(cacheDir), JSON.stringify(Object.fromEntries(own)))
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
    const oci = !/^https?:\/\//.test(ref.repoURL)
    const registry = ref.repoURL.replace(/^oci:\/\//, "").replace(/\/$/, "")
    const entry = oci ? undefined : await repositoryEntry(ref.repoURL, helmPath)
    await mkdir(into, { recursive: true })
    const args = oci
        ? ["pull", `oci://${registry}/${ref.chart}`]
        : entry !== undefined
          ? ["pull", `${entry.name}/${ref.chart}`]
          : ["pull", ref.chart, "--repo", ref.repoURL]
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
                  ? refusedReason(ref.repoURL, oci, registry, entry)
                  : (await servesWebPage(sourceUrl(ref, oci, registry)))
                    ? "the server sent a web page in place of the chart"
                    : (helmMessage(stdout ?? "", stderr ?? "") ?? firstLine(error))
        throw new DownloadError(
            `${ref.chart} ${ref.version} did not download from ${ref.repoURL}: ${reason}`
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
                withoutTrailingSlash(entry.url) === withoutTrailingSlash(repoURL)
        )
        .map((entry) => ({
            name: entry.name as string,
            url: entry.url as string,
            username: typeof entry.username === "string" ? entry.username : undefined
        }))
    return matching.find((entry) => (entry.username ?? "") !== "") ?? matching[0]
}

function withoutTrailingSlash(url: string): string {
    return url.replace(/\/+$/, "")
}

/** The runs of `helm repo update` by repository name, so that charts pulled at once from one repository share one fresh index. */
const refreshes = new Map<string, Promise<unknown>>()

/**
 * Downloads the index of the repository `name` into helm's repository cache, where `helm pull <name>/<chart>` reads it.
 * Throws with the output of helm where the index did not download.
 */
async function refreshIndex(name: string, helmPath: string): Promise<void> {
    let refresh = refreshes.get(name)
    if (refresh === undefined) {
        refresh = updateRepository(name, helmPath).finally(() => refreshes.delete(name))
        refreshes.set(name, refresh)
    }
    await refresh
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
function refusedReason(
    repoURL: string,
    oci: boolean,
    registry: string,
    entry: RepositoryEntry | undefined
): string {
    if (oci)
        return `the registry refused the download. To sign in, run "helm registry login ${registry.split("/")[0]}"`
    const add = (name: string, flags: string) =>
        `"helm repo add ${name} ${repoURL}${flags} --username <user>"`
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
function sourceUrl(
    ref: { repoURL: string; chart: string; version: string },
    oci: boolean,
    registry: string
): string {
    if (!oci) return `${ref.repoURL.replace(/\/$/, "")}/index.yaml`
    const [host, ...path] = registry.split("/")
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
    const meta = chartMeta(dir)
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

interface DeclaredDependency {
    name: string
    alias?: string
    condition?: string
    tags?: string[]
    version?: unknown
    repository?: unknown
}

interface ChartMeta {
    name?: string
    version?: string
    dependencies?: DeclaredDependency[]
}

/** Reads the Chart.yaml in `dir`. Throws an error that names the file where its YAML does not parse. */
function chartMeta(dir: string): ChartMeta {
    const fsPath = join(dir, "Chart.yaml")
    const text = readFileSync(fsPath, "utf8")
    try {
        return (parse(text, "goYamlV2") ?? {}) as ChartMeta
    } catch (error) {
        throw new Error(`${fsPath} does not parse: ${messageOf(error)}`)
    }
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
    if (!existsSync(chartsDir)) return []
    const charts: PackedChart[] = []
    for (const item of readdirSync(chartsDir, { withFileTypes: true })) {
        const entry = join(chartsDir, item.name)
        const dir = item.isDirectory()
            ? entry
            : item.name.endsWith(".tgz")
              ? await unpackedDependency(entry, cacheDir)
              : undefined
        if (dir === undefined || !existsSync(join(dir, "Chart.yaml"))) continue
        charts.push({ dir, name: String(chartMeta(dir).name ?? item.name), entry })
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
    meta: ChartMeta,
    parentPath: ValuePath,
    cacheDir: string
): Promise<void> {
    for (const { dir: subDir, name: subName } of packed) {
        const subMeta = chartMeta(subDir)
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

/**
 * Runs `helm dependency build` for a chart whose Chart.yaml lists a dependency that its `charts/` folder lacks, as `helm template` would refuse it.
 * The build runs in a copy in `cacheDir`.
 * The folder of the chart stays as it is.
 * A build gets kept by its inputs: the dependencies in Chart.yaml, the Chart.lock and the files of each `file://` dependency.
 * Without a Chart.lock, a version range builds again after `RANGE_REFRESH_DURATION_MS` or `forgetFailedPulls`, and keeps the last build where that fails.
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
    let meta: ChartMeta
    try {
        meta = chartMeta(dir)
    } catch {
        return {}
    }
    const declared = meta.dependencies ?? []
    const present = (await chartsIn(join(dir, "charts"), cacheDir)).map((each) => each.name)
    if (declared.every((dependency) => present.includes(dependency.name))) return {}
    const sources = declared
        .map((dependency) => localRepository(dir, dependency.repository))
        .filter((source): source is string => source !== undefined)
        .filter((source) => existsSync(join(source, "Chart.yaml")))
    const lockFile = join(dir, "Chart.lock")
    const lock = existsSync(lockFile) ? readFileSync(lockFile, "utf8") : ""
    const pinned =
        lock !== "" ||
        declared.every(
            (dependency) =>
                localRepository(dir, dependency.repository) !== undefined ||
                EXACT_VERSION.test(String(dependency.version ?? ""))
        )
    const buildsDir = join(cacheDir, "charts")
    const inputs = JSON.stringify([
        declared,
        lock,
        sources.map((source) => [source, treeStamp(source)]),
        present.sort()
    ])
    const target = join(buildsDir, `${BUILD_PREFIX}${hashOf(resolve(dir))}_${hashOf(inputs)}`)
    const name = `the dependencies of ${meta.name ?? basename(dir)}`
    const built = existsSync(target)
    // The read comes first, so that the prune of a refresh that fails spares the build that it falls back to.
    if (built) touch(target)
    if (built && (pinned || builtAt(target) >= refreshedSince(buildsDir)))
        return { folder: target, sources }
    readFailures(buildsDir)
    const failed = failedPulls.get(target)
    if (failed !== undefined && Date.now() - failed.at < PULL_RETRY_DELAY_MS)
        return built
            ? { folder: target, sources }
            : {
                  sources,
                  failure: {
                      message: `${failed.message}. Last try at ${clock(failed.at)}. Reload Releases tries again.`,
                      retryAt: failed.at + PULL_RETRY_DELAY_MS,
                      helmMissing: false
                  }
              }
    let build = builds.get(target)
    if (build === undefined) {
        build = loggedDownload(
            name,
            "their repositories",
            target,
            () => runDependencyBuild(dir, declared, name, target, helmPath),
            log,
            (download) =>
                onDownload?.(`${meta.name ?? basename(dir)} dependencies`, download, false)
        ).finally(() => builds.delete(target))
        builds.set(target, build)
    }
    try {
        await build
        return { folder: target, sources }
    } catch (error) {
        if (built) return { folder: target, sources }
        return {
            sources,
            failure: {
                message: messageOf(error),
                // A lock or a full disk on this machine says nothing about the repositories, so the next read of the releases tries again.
                retryAt: error instanceof DownloadError ? Date.now() + PULL_RETRY_DELAY_MS : 0,
                helmMissing: error instanceof HelmNotFoundError
            }
        }
    }
}

/** When helm built the dependencies in `folder`. A build without a stamp counts as built long ago. */
function builtAt(folder: string): number {
    return statSync(join(folder, BUILT_STAMP), { throwIfNoEntry: false })?.mtimeMs ?? 0
}

/** The time from which a build with a version range counts as current. */
function refreshedSince(buildsDir: string): number {
    return Math.max(Date.now() - RANGE_REFRESH_DURATION_MS, forgotten.get(buildsDir) ?? 0)
}

/** The hash in each cache name that this file builds. */
function hashOf(text: string): string {
    return sha256(text, 16)
}

/** Marks a build as read for `dropUnreadBuilds`, which goes by the modification time. Another window may have deleted it meanwhile. */
function touch(folder: string): void {
    const now = new Date()
    try {
        utimesSync(folder, now, now)
    } catch {
        return
    }
}

/**
 * Builds the dependencies of the chart in `dir` into `target` with `helm dependency build`.
 * The build runs in a copy of the Chart.yaml and the Chart.lock, which keeps the digest of the lock valid.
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
        for (const file of ["Chart.yaml", "Chart.lock"])
            if (existsSync(join(dir, file))) await copyFile(join(dir, file), join(copy, file))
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
    if (!existsSync(join(source, "Chart.yaml")) || !isInside(mirror, partial)) return
    await cp(source, mirror, {
        recursive: true,
        dereference: true,
        filter: (from) => basename(from) !== ".git"
    })
}

/** Deletes each build of dependencies in `buildsDir` that no window read for `BUILD_UNREAD_LIFETIME_MS`. */
async function dropUnreadBuilds(buildsDir: string, now = Date.now()): Promise<void> {
    let names: string[]
    try {
        names = await readdir(buildsDir)
    } catch {
        return
    }
    for (const each of names) {
        if (!each.startsWith(BUILD_PREFIX) || each.endsWith(".partial")) continue
        const path = join(buildsDir, each)
        try {
            if ((await stat(path)).mtimeMs < now - BUILD_UNREAD_LIFETIME_MS) await removeTree(path)
        } catch {
            continue
        }
    }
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
        const url = http.find((each) => output.includes(withoutTrailingSlash(each)))
        if (url !== undefined)
            return refusedReason(url, false, "", await repositoryEntry(url, helmPath))
        const registry = repositories
            .filter((each) => each.startsWith("oci://"))
            .map((each) => each.slice("oci://".length).replace(/\/$/, ""))
            .find((each) => output.includes(each.split("/")[0] ?? each))
        if (registry !== undefined) return refusedReason(registry, true, registry, undefined)
        return "a repository refused the download"
    }
    const index = /[\\/]([^\\/\s]+)-index\.yaml: no such file/.exec(stderr)?.[1]
    if (index !== undefined && !index.startsWith("helm-manager-"))
        return `helm keeps no index of the repository "${index}" that it lists. To download it, run "helm repo update ${index}", or remove the entry with "helm repo remove ${index}"`
    return helmMessage(stdout, stderr) ?? firstLine(error)
}

function defaultsLayer(dir: string, label: string, kind: "chart" | "subchart"): Layer {
    const fsPath = join(dir, "values.yaml")
    const text = existsSync(fsPath) ? readFileSync(fsPath, "utf8") : ""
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
        cacheDir,
        "dependencies",
        safeName(`${archive}_${statSync(archive).mtimeMs}`)
    )
    if (existsSync(target)) return target
    let unpack = unpacks.get(target)
    if (unpack === undefined) {
        unpack = writeIntoPlace(target, (partial) => untar(archive, partial), existsSync).finally(
            () => unpacks.delete(target)
        )
        unpacks.set(target, unpack)
    }
    await unpack
    return target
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
            throw new Error(`${archive} did not unpack: ${error.message}`)
        throw error
    }
}

/**
 * The longest folder name in the cache, below the 255 bytes that common file systems take.
 * The name of a dependency of a dependency holds the path of its parent's folder in the cache.
 */
const MAX_NAME_LENGTH = 200

/** A folder name for `text`. A longer one keeps its start and ends on a hash of the whole text. */
export function safeName(text: string): string {
    const name = text.replace(/^[a-z]+:\/\//, "").replace(/[^\w.-]+/g, "_")
    if (name.length <= MAX_NAME_LENGTH) return name
    const hash = hashOf(text)
    return `${name.slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`
}
