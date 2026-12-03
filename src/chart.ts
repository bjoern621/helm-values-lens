import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync
} from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { parse } from "yaml"
import type { ChartRef } from "./argo"
import type { Layer } from "./coalesce"
import { HelmNotFoundError, isMissingProgram } from "./helmBinary"
import { clock, type Log, SILENT, durationSince } from "./log"
import { dropStalePartials, moveIntoPlace, partialPath, removeTree } from "./move"
import { type ChartSchema, readSchema } from "./schema"
import { type KeySite, parseValues, pathKey, type ValuePath } from "./yamlPaths"

const run = promisify(execFile)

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
}

/** How long a download may take before it counts as failed. An unreachable registry otherwise holds discovery for minutes. */
const PULL_TIMEOUT_MS = 45_000

/** How long the check for a web page in place of a chart may take after a failed download. */
const PAGE_CHECK_TIMEOUT_MS = 10_000

/**
 * How long a failed download stays failed before the next attempt, across restarts of VS Code.
 * A registry out of reach, such as one behind a VPN, would otherwise hold every start for `PULL_TIMEOUT_MS`.
 */
const PULL_RETRY_DELAY_MS = 60 * 60_000

const pulls = new Map<string, Promise<string>>()
interface FailedPull {
    at: number
    message: string
}

/** The failed downloads by target folder, read from and written to a file in their cache folder. */
const failedPulls = new Map<string, FailedPull>()
/** The cache folders whose file of failed downloads got read. */
const failuresRead = new Set<string>()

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
        pull = loggedPull(ref, target, helmPath, log, (download) =>
            onDownload?.(`${ref.chart} ${ref.version}`, download, false)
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
    const folder = join(versionFolder(cacheDir, ref), ref.chart)
    return existsSync(join(folder, "Chart.yaml")) ? folder : undefined
}

/** The folder that a range downloads into before it moves to the folder of the version that it resolved to. */
function rangeFolder(cacheDir: string, ref: RepositoryChart): string {
    const key = createHash("sha256")
        .update(`${ref.repoURL}\n${ref.chart}\n${ref.version}`)
        .digest("hex")
        .slice(0, 16)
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
    await loggedPull(ref, target, helmPath, log, (download) =>
        onDownload?.(
            `${ref.chart} ${ref.version === "" ? "(latest)" : ref.version}`,
            download,
            true
        )
    )
    const cacheDir = dirname(target)
    const version = String(chartMeta(join(target, ref.chart)).version ?? "")
    await moveToVersionFolder(target, cacheDir, { ...ref, version })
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
    if (downloadedChart(cacheDir, ref) !== undefined) {
        await removeTree(download)
        return
    }
    await moveIntoPlace(download, versionFolder(cacheDir, ref))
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

/** Pulls a chart, writing the start, the duration and a failure to `log` and keeping a failure on disk. */
async function loggedPull(
    ref: { repoURL: string; chart: string; version: string },
    target: string,
    helmPath: string,
    log: Log,
    onPull: (pull: Promise<string>) => void
): Promise<string> {
    const cacheDir = dirname(target)
    const name = `${ref.chart} ${ref.version}`
    const started = Date.now()
    log.info(`Pulling ${name} from ${ref.repoURL}`)
    try {
        const pull = pullChart(ref, target, helmPath)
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
 * Downloads a chart into `target` with `helm pull`.
 * A chart from a Helm repository that helm's repositories file lists gets pulled by the name of that entry, after a fresh index.
 * `helm pull --repo` would ignore the credentials and the TLS files of the entry.
 */
async function pullChart(
    ref: { repoURL: string; chart: string; version: string },
    target: string,
    helmPath: string
): Promise<string> {
    const oci = !/^https?:\/\//.test(ref.repoURL)
    const registry = ref.repoURL.replace(/^oci:\/\//, "").replace(/\/$/, "")
    const entry = oci ? undefined : await repositoryEntry(ref.repoURL, helmPath)
    const partial = partialPath(target)
    await dropStalePartials(dirname(target))
    await removeTree(partial)
    mkdirSync(partial, { recursive: true })
    const args = oci
        ? ["pull", `oci://${registry}/${ref.chart}`]
        : entry !== undefined
          ? ["pull", `${entry.name}/${ref.chart}`]
          : ["pull", ref.chart, "--repo", ref.repoURL]
    if (ref.version !== "") args.push("--version", ref.version)
    args.push("--untar", "--untardir", partial)
    try {
        if (entry !== undefined) await refreshIndex(entry.name, helmPath)
        await run(helmPath, args, { timeout: PULL_TIMEOUT_MS })
    } catch (error) {
        await removeTree(partial)
        if (isMissingProgram(error)) throw new HelmNotFoundError(helmPath)
        const { stdout, stderr, killed } = error as {
            stdout?: string
            stderr?: string
            killed?: boolean
        }
        const reason = killed
            ? `no answer within ${PULL_TIMEOUT_MS / 1000} s`
            : REFUSED.test(`${stdout ?? ""}\n${stderr ?? ""}`)
              ? refusedReason(ref.repoURL, oci, registry, entry)
              : (await servesWebPage(sourceUrl(ref, oci, registry)))
                ? "the server sent a web page in place of the chart"
                : (helmMessage(stdout ?? "", stderr ?? "") ?? String(error).split("\n")[0])
        throw new DownloadError(
            `${ref.chart} ${ref.version} did not download from ${ref.repoURL}: ${reason}`
        )
    }
    await moveIntoPlace(partial, target)
    return target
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
        file = (await run(helmPath, ["env", "HELM_REPOSITORY_CONFIG"])).stdout.trim()
    } catch (error) {
        if (isMissingProgram(error)) throw new HelmNotFoundError(helmPath)
        return undefined
    }
    let listed: unknown
    try {
        listed = (parse(await readFile(file, "utf8")) as { repositories?: unknown } | null)
            ?.repositories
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
    const output = await run(helmPath, ["repo", "update", name], { timeout: PULL_TIMEOUT_MS })
    // helm 3 exits with 0 where an index did not download, unless `--fail-on-repo-update-fail` sits on its command line.
    if (output.stdout.includes("Unable to get an update"))
        throw Object.assign(
            new Error(`helm repo update ${name} did not download the index`),
            output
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
 * The line of helm's output that names what went wrong.
 * `helm repo update` names it on stdout and ends with a list of the repositories on stderr.
 */
function helmMessage(stdout: string, stderr: string): string | undefined {
    const detail = /^[ \t]+(\S.*)$/m.exec(stdout)?.[1]
    const line =
        stderr
            .trim()
            .replace(/^Error: /, "")
            .split("\n")[0] ?? ""
    if (line.startsWith("failed to update the following repositories") && detail !== undefined)
        return detail
    return line === "" ? undefined : line
}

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

/** Reads the defaults of a chart and of the charts in its `charts/` folder, down to the dependencies of each dependency. */
export function loadChart(dir: string, cacheDir: string): LoadedChart {
    const meta = chartMeta(dir)
    const chart: LoadedChart = {
        dir,
        name: meta.name ?? dir,
        version: String(meta.version ?? ""),
        layers: [],
        dependencies: [],
        schemas: []
    }
    addDependencies(chart, dir, meta, [], cacheDir)
    chart.layers.push(defaultsLayer(dir, "chart values.yaml", "chart"))
    const schema = readSchema(dir, [], "values.schema.json")
    if (schema !== undefined) chart.schemas.push(schema)
    return chart
}

interface ChartMeta {
    name?: string
    version?: string
    dependencies?: { name: string; alias?: string; condition?: string; tags?: string[] }[]
}

function chartMeta(dir: string): ChartMeta {
    return (parse(readFileSync(join(dir, "Chart.yaml"), "utf8")) ?? {}) as ChartMeta
}

/**
 * Adds the charts in the `charts/` folder of `dir` to `chart`, each after the dependencies in its own `charts/` folder.
 * `parentPath` names the key path that the values of `dir` sit under in `chart`.
 */
function addDependencies(
    chart: LoadedChart,
    dir: string,
    meta: ChartMeta,
    parentPath: ValuePath,
    cacheDir: string
): void {
    const chartsDir = join(dir, "charts")
    if (!existsSync(chartsDir)) return
    for (const entry of readdirSync(chartsDir, { withFileTypes: true })) {
        const subDir = entry.isDirectory()
            ? join(chartsDir, entry.name)
            : entry.name.endsWith(".tgz")
              ? unpackedDependency(join(chartsDir, entry.name), cacheDir)
              : undefined
        if (subDir === undefined || !existsSync(join(subDir, "Chart.yaml"))) continue
        const subMeta = chartMeta(subDir)
        const subName = String(subMeta.name ?? entry.name)
        const declared =
            meta.dependencies?.filter((dependency) => dependency.name === subName) ?? []
        for (const declaration of declared.length > 0 ? declared : [{ name: subName }]) {
            const path = [...parentPath, declaration.alias ?? declaration.name]
            const key = path.join(".")
            addDependencies(chart, subDir, subMeta, path, cacheDir)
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
function unpackedDependency(archive: string, cacheDir: string): string | undefined {
    const target = join(
        cacheDir,
        "dependencies",
        safeName(`${archive}_${statSync(archive).mtimeMs}`)
    )
    if (!existsSync(target)) {
        mkdirSync(target, { recursive: true })
        execFileSync("tar", ["-xzf", archive, "-C", target, "--strip-components=1"])
    }
    return target
}

/**
 * The longest folder name in the cache, below the 255 bytes that common file systems take.
 * The name of a dependency of a dependency holds the path of its parent's folder in the cache.
 */
const MAX_NAME_LENGTH = 200

/** A folder name for `text`. A longer one keeps its start and ends on a hash of the whole text. */
function safeName(text: string): string {
    const name = text.replace(/^[a-z]+:\/\//, "").replace(/[^\w.-]+/g, "_")
    if (name.length <= MAX_NAME_LENGTH) return name
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 16)
    return `${name.slice(0, MAX_NAME_LENGTH - hash.length - 1)}_${hash}`
}
