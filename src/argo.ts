import { basename, join, normalize, resolve } from "node:path"
import { isMap, isScalar, isSeq, parsedText, resolvedIn, type Scalar, type YAMLMap } from "./yaml"
import { collectSites, type KeySite, type Offset, pathKey, type Position } from "./yamlPaths"
import type { CheckoutHead } from "./gitHead"
import { holdsChart } from "./chartFile"
import { holdsKustomization } from "./kustomization"
import { type GitRevision, revisionProblem } from "./revision"
import type { SourceNote } from "./sources/types"
import {
    addNote,
    blockOffset,
    mapAt,
    mapsAt,
    nodeAt,
    scalarAt,
    scalarText,
    textAt
} from "./sources/yamlNodes"
import { type SetSyntax, settingPath } from "./strvals"

/** Where the chart of a release comes from. */
export type ChartRef =
    | { kind: "repository"; repoURL: string; chart: string; version: string }
    | {
          kind: "directory"
          dir: string
          /** The revision that the deployment file names for the Git repository of the chart. Undefined for a chart that no Git source names. */
          revision?: GitRevision
      }
    | { kind: "unresolved"; reason: string }

/** A value that the command line of helm sets, as `--set`, `--set-string` or `--set-file`. */
export interface Parameter {
    name: string
    value: string
    forceString?: boolean
    /** The file whose text `--set-file` hands over as the value. */
    file?: string
    /** Undefined for the `argo` syntax. */
    syntax?: SetSyntax
}

/** A layer of a release before its file got read. */
export type LayerSource =
    | {
          kind: "file"
          label: string
          fsPath: string | undefined
          raw: string
          problem?: string
          /** True where the release skips the file once it does not exist, as `ignoreMissingValueFiles` asks. */
          optional?: boolean
          /** Where the file that describes the release names this file, without quotes. */
          span?: { start: Position; end: Position }
      }
    | {
          kind: "inline"
          label: string
          fsPath: string
          text: string
          /** Undefined for a quoted or flow string, whose lines the editor cannot map. */
          offset: Offset | undefined
      }
    | { kind: "object"; label: string; fsPath: string; data: unknown; sites: Map<string, KeySite> }
    | {
          kind: "parameters"
          label: string
          fsPath: string
          parameters: Parameter[]
          sites: Map<string, KeySite>
      }

/** A Helm release, as a deployment tool such as Argo CD or Helmfile describes it. */
export interface ReleaseSpec {
    /** Tells two releases of one name apart, such as one Application rendered once per cluster. */
    id: string
    /** The name that the editor shows, such as `metadata.name` of an Application. */
    name: string
    /** Names what describes the release, such as "Argo CD Application" or "Helmfile release". */
    origin: string
    /** The release whose render produced this one, for an Application that a chart renders. */
    parent?: ReleaseSpec
    /**
     * Tells the release apart from others of the same title, such as the folder of its cluster.
     * `placeReleases` sets it once a title belongs to more than one release.
     */
    place?: string
    /** The settings file that defines a release of the `helmValuesLens.releases` setting, with no file for the user settings. */
    setting?: { file: string | undefined }
    /** The file that describes the release. */
    appFile: string
    /** The line in `appFile` where the editor shows the summary of the release. */
    appLine: number
    releaseName: string
    namespace: string | undefined
    chart: ChartRef
    /** The layers above the defaults of the chart, lowest first. */
    layers: LayerSource[]
    /** What the description of the release gets wrong before any file gets read, such as a `targetRevision` that the checkout does not hold. */
    problems?: string[]
}

/**
 * Which Git sources read the Git cache, as `helmValuesLens.gitSources` names them.
 * `missing` covers a repository that the workspace lacks.
 * `cache` covers a checkout on another revision as well.
 */
export type GitCacheReads = "missing" | "cache"

/**
 * Maps a `repoURL` of a source to the folder that holds its files, or undefined for a repository outside the workspace.
 * With `revision`, the folder may come from the Git cache, where the workspace lacks the repository or, under `cache`, the checkout lacks the revision.
 */
export interface CheckoutOf {
    (repoURL: string, revision?: GitRevision): string | undefined
    /** What a checkout holds, to compare with the `targetRevision` of a source. Undefined for a folder without `.git`. */
    headOf?: (checkout: string) => CheckoutHead | undefined
    /** Why the Git cache holds no files of the repository at `revision`. Undefined where it holds them or never tried. */
    fetchFailure?: (repoURL: string, revision: GitRevision) => string | undefined
    /** Which sources read the Git cache. Undefined while every source reads the workspace. */
    gitCache?: GitCacheReads
}

/** The revision of an Argo CD source: `targetRevision`, with the `tagPrefix` that a version constraint matches tags with. */
export function argoRevision(source: YAMLMap): GitRevision & { tool: "argo"; tagPrefix: string } {
    return {
        tool: "argo",
        revision: textAt(source, "targetRevision") ?? "",
        tagPrefix: textAt(source, "tagPrefix") ?? ""
    }
}

/**
 * Why a source finds no files of its repository: the failure of the Git cache, else the missing checkout.
 * With the Git cache off, the reason names the setting that turns it on for a missing repository.
 */
export function missingCheckoutReason(
    checkoutOf: CheckoutOf,
    repoURL: string,
    revision: GitRevision
): string {
    const failure = checkoutOf.fetchFailure?.(repoURL, revision)
    if (failure !== undefined) return failure
    const missing = `${repoURL} is not checked out in the workspace`
    if (checkoutOf.gitCache !== undefined) return missing
    return `${missing}. Open its checkout in the workspace, or set helmValuesLens.gitSources to missing.`
}

/** Adds the setting that renders the revision itself to a problem of a checkout on another revision, where the checkout keeps being read. */
export function withCacheHint(
    checkoutOf: CheckoutOf,
    problem: string | undefined
): string | undefined {
    if (problem === undefined || checkoutOf.gitCache === "cache") return problem
    return `${problem}. To render that revision, set helmValuesLens.gitSources to cache.`
}

/**
 * Finds the Argo CD Applications in a YAML text and the layers that each one hands Helm, in Argo CD's order:
 * `valueFiles` in their order, then `values`, then `valuesObject`, then `parameters`.
 * `valuesObject` takes the place of `values` once both are set.
 * An Application with a `spec` but without `metadata.name` goes into `notes`.
 */
export function readApplications(
    fsPath: string,
    text: string,
    checkoutOf: CheckoutOf,
    notes?: SourceNote[]
): ReleaseSpec[] {
    if (!text.includes("argoproj.io") || !/kind:\s*Application\b/.test(text)) return []
    const { documents, at } = parsedText(text, "goYamlV2")
    const releases: ReleaseSpec[] = []
    for (const document of documents) {
        if (!isMap(document.contents)) continue
        const root = resolvedIn(document.contents, document.contents, "goYamlV2")
        if (scalarAt(root, "kind") !== "Application") continue
        if (!(textAt(root, "apiVersion") ?? "").startsWith("argoproj.io/")) continue
        const metadata = mapAt(root, "metadata")
        const spec = mapAt(root, "spec")
        // A kustomize patch of an Application may carry its metadata alone.
        if (spec === undefined) continue
        const nameNode = nodeAt(metadata, "name")
        // A template action such as `{{ .Release.Name }}` reads as a map in YAML.
        if (nameNode !== undefined && !isScalar(nameNode)) continue
        const name = textAt(metadata, "name") ?? ""
        if (metadata === undefined || name === "") {
            const kindNode = nodeAt(root, "kind")
            addNote(notes, fsPath, kindNode, at, "the Application sets no metadata.name")
            continue
        }
        const nameLine = nameNode?.range ? at(nameNode.range[0]).line : 0
        const sources = sourcesOf(spec)
        for (const helmSource of helmSourcesOf(sources, checkoutOf)) {
            const release = readRelease(fsPath, text, helmSource.source, sources, checkoutOf, at)
            releases.push({
                id: `${fsPath}:${nameLine}:${name}${helmSource.idSuffix}`,
                name: sourceTitle(name, helmSource),
                origin: "Argo CD Application",
                appFile: fsPath,
                appLine: sourceLine(helmSource, nameLine, at),
                releaseName: release.releaseName ?? name,
                namespace: textAt(mapAt(spec, "destination"), "namespace"),
                chart: release.chart,
                layers: release.layers,
                ...(release.problems.length > 0 ? { problems: release.problems } : {})
            })
        }
        for (const source of sources) {
            const failure = untypedFetchFailure(source, checkoutOf)
            if (failure !== undefined)
                addNote(notes, fsPath, nodeAt(source, "repoURL"), at, failure)
        }
    }
    return releases
}

/**
 * The failed clone or fetch of a source without a type field, whose folder alone would tell whether Argo CD renders it with Helm.
 * Undefined for a source with a type field or a folder to look into.
 */
function untypedFetchFailure(source: YAMLMap, checkoutOf: CheckoutOf): string | undefined {
    if (checkoutOf.fetchFailure === undefined) return undefined
    if (SOURCE_TYPE_FIELDS.some((field) => source.has(field))) return undefined
    if (scalarAt(source, "path") === undefined) return undefined
    const repoURL = textAt(source, "repoURL") ?? ""
    const revision = argoRevision(source)
    if (checkoutOf(repoURL, revision) !== undefined) return undefined
    return checkoutOf.fetchFailure(repoURL, revision)
}

/** A source of an Application that hands Helm a chart. */
export interface HelmSource {
    source: YAMLMap
    /** Tells the source apart from the other Helm sources of its Application, such as `web` for its chart. Undefined for the only one. */
    label: string | undefined
    /** Empty for the first Helm source, so that its release keeps the id of an Application with one source. */
    idSuffix: string
}

/** The fields that set the type of a source, which Argo CD reads before it looks into the folder. */
const SOURCE_TYPE_FIELDS = ["helm", "kustomize", "directory", "plugin", "chart"]

/**
 * Tells whether Argo CD renders a source without a type field with Helm: where its folder holds a `Chart.yaml` and no kustomization.
 * `Discover` in `util/app/discovery/discovery.go` lets a kustomization win over a `Chart.yaml` in the same folder.
 */
export function isChartFolder(source: YAMLMap, checkoutOf: CheckoutOf): boolean {
    if (SOURCE_TYPE_FIELDS.some((field) => source.has(field))) return false
    const path = textAt(source, "path")
    if (path === undefined) return false
    const checkout = checkoutOf(textAt(source, "repoURL") ?? "", argoRevision(source))
    if (checkout === undefined) return false
    const dir = resolve(checkout, path)
    return holdsChart(dir) && !holdsKustomization(dir)
}

/**
 * Lists the sources that hand Helm a chart: each source with `helm` or `chart`, and each that `isChartFolder` finds.
 * Argo CD renders each of them as a release of its own, all under the name of the Application.
 */
export function helmSourcesOf(sources: readonly YAMLMap[], checkoutOf?: CheckoutOf): HelmSource[] {
    const found = sources.flatMap((source, index) =>
        mapAt(source, "helm") !== undefined ||
        scalarAt(source, "chart") !== undefined ||
        (checkoutOf !== undefined && isChartFolder(source, checkoutOf))
            ? [{ source, index }]
            : []
    )
    if (found.length < 2)
        return found.map(({ source }) => ({ source, label: undefined, idSuffix: "" }))
    const labels = found.map(({ source }) => sourceLabel(source))
    return found.map(({ source, index }, at) => ({
        source,
        label:
            labels.indexOf(labels[at]!) === labels.lastIndexOf(labels[at]!)
                ? labels[at]
                : `sources[${index}]`,
        idSuffix: at === 0 ? "" : `#${index}`
    }))
}

/** Names a source by its chart, the last folder of its `path` or the name of its repository. */
function sourceLabel(source: YAMLMap): string {
    const chart = textAt(source, "chart")
    if (chart !== undefined) return chart
    const folder = (textAt(source, "path") ?? "")
        .split("/")
        .filter((segment) => segment !== "" && segment !== ".")
        .at(-1)
    if (folder !== undefined) return folder
    return (
        normalizeRepoURL(textAt(source, "repoURL") ?? "")
            .split("/")
            .at(-1) ?? ""
    )
}

/** Names the release of one Helm source: `web/api` for the source `api` of the Application `web`. */
export function sourceTitle(name: string, helmSource: HelmSource): string {
    return helmSource.label === undefined ? name : `${name}/${helmSource.label}`
}

/** Finds the line that shows the summary of the release of a source: the name of the Application, or the source itself where several share that name. */
export function sourceLine(
    helmSource: HelmSource,
    nameLine: number,
    at: (offset: number) => Position
): number {
    const range = helmSource.source.range
    return helmSource.label === undefined || !range ? nameLine : at(range[0]).line
}

/**
 * Reads the chart and the layers of the Helm source of an Application.
 * `sources` holds every source of the Application, for the `ref` that a `$ref/path` values file names.
 * `at` maps an offset in `text` to its position, for the sites of the layers.
 */
export function readRelease(
    fsPath: string,
    text: string,
    source: YAMLMap,
    sources: YAMLMap[],
    checkoutOf: CheckoutOf,
    at: (offset: number) => Position
): {
    releaseName: string | undefined
    chart: ChartRef
    layers: LayerSource[]
    problems: string[]
} {
    const repoURL = textAt(source, "repoURL") ?? ""
    const problems: string[] = []
    const checked = new Set<string>()
    // Argo CD renders the files of the revision that each source names, so a checkout on another revision shows other values.
    const checkRevision = (checkout: string, of: YAMLMap, prefix: string) => {
        const revision = argoRevision(of)
        const key = `${checkout}\0${revision.revision}`
        if (checked.has(key)) return
        checked.add(key)
        // The cache did not get the revision, so the source reads the checkout as it stands.
        const failure = checkoutOf.fetchFailure?.(textAt(of, "repoURL") ?? "", revision)
        if (failure !== undefined) problems.push(prefix + failure)
        const head = checkoutOf.headOf?.(checkout)
        if (head === undefined) return
        const problem = withCacheHint(
            checkoutOf,
            revisionProblem(revision.revision, head, basename(checkout), revision.tagPrefix)
        )
        if (problem !== undefined) problems.push(prefix + problem)
    }
    const chartName = textAt(source, "chart")
    const sourcePath = textAt(source, "path")
    let chart: ChartRef
    let chartDir: string | undefined
    if (chartName !== undefined) {
        chart = {
            kind: "repository",
            repoURL,
            chart: chartName,
            version: textAt(source, "targetRevision") ?? ""
        }
    } else if (sourcePath !== undefined) {
        const checkout = checkoutOf(repoURL, argoRevision(source))
        chartDir = checkout === undefined ? undefined : resolve(checkout, sourcePath)
        if (checkout !== undefined) checkRevision(checkout, source, "")
        chart =
            chartDir === undefined
                ? {
                      kind: "unresolved",
                      reason: missingCheckoutReason(checkoutOf, repoURL, argoRevision(source))
                  }
                : { kind: "directory", dir: chartDir, revision: argoRevision(source) }
    } else {
        chart = { kind: "unresolved", reason: "the source names neither a chart nor a path" }
    }

    const helm = mapAt(source, "helm")
    const layers: LayerSource[] = []
    const refs = new Map<string, string>()
    const refSources = new Map<string, YAMLMap>()
    for (const other of sources) {
        const ref = textAt(other, "ref")
        if (ref === undefined) continue
        refs.set(ref, textAt(other, "repoURL") ?? "")
        refSources.set(ref, other)
    }

    const valueFiles = nodeAt(helm, "valueFiles")
    const ignoreMissing = scalarAt(helm, "ignoreMissingValueFiles") === true
    if (isSeq(valueFiles)) {
        for (const item of valueFiles.items) {
            if (!isScalar(item)) continue
            const raw = scalarText(item) ?? ""
            const layer = valueFileLayer(raw, refSources, chartDir, checkoutOf)
            const ref = /^\$([^/]+)\//.exec(raw)?.[1]
            const refSource = ref === undefined ? undefined : refSources.get(ref)
            const refCheckout =
                refSource === undefined
                    ? undefined
                    : checkoutOf(refs.get(ref!)!, argoRevision(refSource))
            if (refCheckout !== undefined) checkRevision(refCheckout, refSource!, `$${ref}: `)
            if (layer.kind === "file") {
                layer.span = scalarSpan(item, at)
                layer.optional = ignoreMissing
            }
            layers.push(layer)
        }
    }

    const valuesNode = nodeAt(helm, "values")
    const valuesObject = nodeAt(helm, "valuesObject")
    if (isMap(valuesObject)) {
        const sites = new Map<string, KeySite>()
        collectSites(valuesObject, [], sites, at)
        layers.push({
            kind: "object",
            label: "helm.valuesObject",
            fsPath,
            data: valuesObject.toJSON(),
            sites
        })
    } else if (isScalar(valuesNode) && typeof valuesNode.value === "string") {
        layers.push({
            kind: "inline",
            label: "helm.values",
            fsPath,
            text: valuesNode.value,
            offset: blockOffset(text, valuesNode, at)
        })
    } else if (isMap(valuesNode)) {
        // Argo CD takes a map under `values` as well, the way it takes `valuesObject`.
        const sites = new Map<string, KeySite>()
        collectSites(valuesNode, [], sites, at)
        layers.push({
            kind: "object",
            label: "helm.values",
            fsPath,
            data: valuesNode.toJSON(),
            sites
        })
    }

    const parameters = parametersLayer(helm, "parameters", fsPath, at, (item) => ({
        value: textAt(item, "value") ?? "",
        forceString: scalarAt(item, "forceString") === true
    }))
    if (parameters !== undefined) layers.push(parameters)
    // Argo CD hands each file parameter to helm as `--set-file`, with its path inside the source.
    const sourceDir = chartDir
    const fileParameters =
        sourceDir === undefined
            ? undefined
            : parametersLayer(helm, "fileParameters", fsPath, at, (item) => ({
                  value: "",
                  file: resolve(sourceDir, textAt(item, "path") ?? "")
              }))
    if (fileParameters !== undefined) layers.push(fileParameters)

    return {
        releaseName: textAt(helm, "releaseName"),
        chart,
        layers,
        problems
    }
}

/** Reads the list under `helm.<key>` into a layer of parameters, each named by `name`, with the rest that `fields` reads. */
function parametersLayer(
    helm: YAMLMap | undefined,
    key: string,
    fsPath: string,
    at: (offset: number) => Position,
    fields: (item: YAMLMap) => Omit<Parameter, "name">
): LayerSource | undefined {
    const items = mapsAt(helm, key)
    if (items === undefined || items.length === 0) return undefined
    const parameters: Parameter[] = []
    const sites = new Map<string, KeySite>()
    for (const item of items) {
        const name = textAt(item, "name") ?? ""
        const nameNode = nodeAt(item, "name")
        parameters.push({ name, ...fields(item) })
        if (nameNode?.range) {
            sites.set(pathKey(settingPath(name)), {
                key: at(nameNode.range[0]),
                valueEnd: undefined
            })
        }
    }
    return { kind: "parameters", label: `helm.${key}`, fsPath, parameters, sites }
}

function valueFileLayer(
    raw: string,
    refSources: Map<string, YAMLMap>,
    chartDir: string | undefined,
    checkoutOf: CheckoutOf
): LayerSource {
    const label = raw.replace(/^\$[^/]+\//, "")
    const refMatch = /^\$([^/]+)\/(.*)$/.exec(raw)
    if (refMatch !== null) {
        const refSource = refSources.get(refMatch[1]!)
        if (refSource === undefined)
            return {
                kind: "file",
                label,
                fsPath: undefined,
                raw,
                problem: `no source has ref: ${refMatch[1]}`
            }
        const repoURL = textAt(refSource, "repoURL") ?? ""
        const checkout = checkoutOf(repoURL, argoRevision(refSource))
        if (checkout === undefined)
            return {
                kind: "file",
                label,
                fsPath: undefined,
                raw,
                problem: missingCheckoutReason(checkoutOf, repoURL, argoRevision(refSource))
            }
        return { kind: "file", label, fsPath: normalize(join(checkout, refMatch[2]!)), raw }
    }
    if (/^https?:\/\//.test(raw))
        return {
            kind: "file",
            label,
            fsPath: undefined,
            raw,
            problem: "a values file by URL gets no lookup"
        }
    if (chartDir === undefined)
        return {
            kind: "file",
            label,
            fsPath: undefined,
            raw,
            problem: "a path relative to a chart from a Helm repository points into the chart"
        }
    return { kind: "file", label, fsPath: normalize(join(chartDir, raw)), raw }
}

/** Finds the span of a scalar on one line, inside its quotes. Undefined for a scalar over several lines. */
function scalarSpan(
    node: Scalar,
    at: (offset: number) => Position
): { start: Position; end: Position } | undefined {
    if (!node.range) return undefined
    const quote = node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE" ? 1 : 0
    const start = at(node.range[0] + quote)
    const end = at(node.range[1] - quote)
    return start.line === end.line ? { start, end } : undefined
}

/**
 * Lists the `sources` of an Application spec, or its one `source`.
 * An empty `sources` list falls back to `source`, as `HasMultipleSources` of Argo CD checks the length.
 */
export function sourcesOf(spec: YAMLMap): YAMLMap[] {
    const sources = mapsAt(spec, "sources") ?? []
    if (sources.length > 0) return sources
    const source = mapAt(spec, "source")
    return source === undefined ? [] : [source]
}

/** Turns a Git URL into a form that two spellings of one repository share: `git.example.com/acme/gitops`. */
export function normalizeRepoURL(url: string): string {
    return (
        url
            .trim()
            .replace(/^git@([^:]+):/, "$1/")
            .replace(/^[a-z+]+:\/\//, "")
            .replace(/^[^@/]+@/, "")
            // A port names no part of the repository: `ssh://git@host:2222/team/web` and `https://host/team/web` clone the same one.
            .replace(/^([^/:]+):\d+\//, "$1/")
            .replace(/\/+$/, "")
            .replace(/\.git$/, "")
            .toLowerCase()
    )
}
