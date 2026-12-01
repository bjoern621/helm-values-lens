import { readdirSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"
import {
    isMap,
    isScalar,
    isSeq,
    LineCounter,
    Pair,
    parse,
    parseAllDocuments,
    type Node,
    type YAMLMap,
    type YAMLSeq
} from "yaml"
import {
    helmSourcesOf,
    type ReleaseSpec,
    readRelease,
    sourceLine,
    sourcesOf,
    sourceTitle
} from "../argo"
import type { Position } from "../yamlPaths"
import type { SourceContext, SourceReader, WorkspaceFile } from "./types"
import { mapDocuments } from "./yamlNodes"

/**
 * The parameters of one generated Application.
 * Under fasttemplate, a flat map of strings by dotted name (`path.basename`).
 * Under `goTemplate: true`, nested data (`{ path: { basename } }`).
 */
type Params = Record<string, unknown>

interface Mode {
    goTemplate: boolean
    /** Set by `goTemplateOptions: ["missingkey=error"]`. Without it, Go prints a missing key as `<no value>`. */
    missingKeyError: boolean
}

/** What the ApplicationSets of one file generate and why a generator or a set yields nothing. */
export interface ApplicationSetReading {
    releases: ReleaseSpec[]
    /** Log lines, one per generator or ApplicationSet that the reader leaves out. */
    skips: string[]
}

/** Thrown where a generator yields nothing that the reader could trust. */
class Skip extends Error {}

/** Thrown where a template expression holds something that the reader cannot evaluate. */
class Unevaluable extends Error {}

/** What a generator reads beyond the file. */
interface GeneratorContext extends SourceContext {
    /** Log lines on what a generator leaves out while it still yields parameters. */
    notes: Set<string>
}

const OUTSIDE_GENERATORS = ["scmProvider", "pullRequest", "plugin", "clusterDecisionResource"]

/** Fields of a rendered template that decide the chart and the layers. An expression that fails elsewhere, such as in a label, changes no value. */
const DECISIVE_FIELDS = ["metadata.name", "spec.source", "spec.sources", "spec.destination"]

/** Reads the Applications that the ApplicationSets of a file generate. */
export const readApplicationSets: SourceReader = (file, context) =>
    readApplicationSetsWithSkips(file, context).releases

/**
 * Like `readApplicationSets`. Also returns why a generator or an ApplicationSet yields no release.
 * Generators that read state outside the workspace (`scmProvider`, `pullRequest`, ...) yield no release.
 * The `clusters` generator reads the cluster Secrets of the workspace files.
 * Each generated Application keeps the positions of the ApplicationSet's `template:` block.
 * An expression that the reader cannot evaluate in a decisive field gives a release with an unresolved chart that names it.
 */
export function readApplicationSetsWithSkips(
    file: WorkspaceFile,
    context: SourceContext
): ApplicationSetReading {
    const reading: ApplicationSetReading = { releases: [], skips: [] }
    const { fsPath, text } = file
    if (!text.includes("argoproj.io") || !/kind:\s*ApplicationSet\b/.test(text)) return reading
    const { documents, lineCounter } = parsedFile(fsPath, text)
    const at = (offset: number): Position => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
    for (const document of documents) {
        if (!("contents" in document) || !isMap(document.contents)) continue
        const root = document.contents
        if (scalarAt(root, "kind") !== "ApplicationSet") continue
        if (!String(scalarAt(root, "apiVersion") ?? "").startsWith("argoproj.io/")) continue
        const setName = String(scalarAt(mapAt(root, "metadata"), "name") ?? "")
        const spec = mapAt(root, "spec")
        const template = mapAt(spec, "template")
        const nameNode = mapAt(template, "metadata")?.get("name", true) as Node | undefined
        if (spec === undefined || template === undefined || !isScalar(nameNode)) {
            reading.skips.push(`${fsPath}: ApplicationSet ${setName} has no template.metadata.name`)
            continue
        }
        if (spec.has("templatePatch")) {
            reading.skips.push(
                `${fsPath}: ApplicationSet ${setName} sets templatePatch, which the reader does not apply`
            )
            continue
        }
        const options = spec.get("goTemplateOptions", true)
        const mode: Mode = {
            goTemplate: scalarAt(spec, "goTemplate") === true,
            missingKeyError:
                isSeq(options) &&
                options.items.some((item) => isScalar(item) && item.value === "missingkey=error")
        }
        const generators = spec.get("generators", true)
        const paramSets: Params[] = []
        for (const [index, generator] of (isSeq(generators) ? generators.items : []).entries()) {
            const prefix = `${fsPath}: ApplicationSet ${setName}, generator ${index}: `
            const notes = new Set<string>()
            try {
                paramSets.push(
                    ...generate((generator as Node).toJSON(), mode, { ...context, notes })
                )
            } catch (error) {
                if (!(error instanceof Skip)) throw error
                notes.add(error.message)
            }
            for (const note of notes) reading.skips.push(prefix + note)
        }
        const appLine = nameNode.range ? at(nameNode.range[0]).line : 0
        const ids = new Set<string>()
        for (const params of paramSets) {
            for (const release of generatedReleases(
                file,
                context,
                template,
                params,
                mode,
                appLine,
                at
            )) {
                if (ids.has(release.id)) {
                    reading.skips.push(
                        `${fsPath}: ApplicationSet ${setName} generates ${release.name} twice, the reader keeps the first`
                    )
                    continue
                }
                ids.add(release.id)
                reading.releases.push(release)
            }
        }
    }
    return reading
}

const parsedFiles = new Map<
    string,
    { text: string; documents: ReturnType<typeof parseAllDocuments>; lineCounter: LineCounter }
>()

/**
 * Parses the YAML documents of a file once per text, since each pause in typing reads every ApplicationSet again.
 * The documents must stay unchanged, since the next pass reads them again: `renderNode` copies what it changes.
 */
function parsedFile(fsPath: string, text: string) {
    const cached = parsedFiles.get(fsPath)
    if (cached !== undefined && cached.text === text) return cached
    const lineCounter = new LineCounter()
    const entry = { text, documents: parseAllDocuments(text, { lineCounter }), lineCounter }
    parsedFiles.set(fsPath, entry)
    return entry
}

/** Forgets the parsed files, for `Reload Releases`. A cached parse never goes stale, since it holds its text. */
export function clearApplicationSetCache(): void {
    parsedFiles.clear()
}

/** Renders the template with one parameter set and reads each of its Helm sources. Empty for an Application without one. */
function generatedReleases(
    file: WorkspaceFile,
    context: SourceContext,
    template: YAMLMap,
    params: Params,
    mode: Mode,
    appLine: number,
    at: (offset: number) => Position
): ReleaseSpec[] {
    const failures: string[] = []
    const rendered = renderNode(template, params, mode, [], failures)
    const metadata = mapAt(rendered, "metadata")
    const spec = mapAt(rendered, "spec")
    if (spec === undefined) return []
    const name = String(scalarAt(metadata, "name") ?? "")
    const sources = sourcesOf(spec)
    const id = `${file.fsPath}:${appLine}:${name}`
    const base = {
        id,
        name,
        origin: "Argo CD ApplicationSet",
        appFile: file.fsPath,
        appLine,
        namespace:
            (scalarAt(mapAt(spec, "destination"), "namespace") as string | undefined) ?? undefined
    }
    const decisive = failures.find((failure) =>
        DECISIVE_FIELDS.some((field) => failure.startsWith(`template.${field}`))
    )
    if (decisive !== undefined)
        return [
            {
                ...base,
                releaseName: name,
                chart: { kind: "unresolved", reason: decisive },
                layers: []
            }
        ]
    return helmSourcesOf(sources).map((helmSource) => {
        const release = readRelease(
            file.fsPath,
            file.text,
            helmSource.source,
            sources,
            context.checkoutOf,
            at
        )
        return {
            ...base,
            id: id + helmSource.idSuffix,
            name: sourceTitle(name, helmSource),
            appLine: sourceLine(helmSource, appLine, at),
            releaseName: release.releaseName ?? name,
            chart: release.chart,
            layers: release.layers
        }
    })
}

/**
 * Substitutes the parameters into every string scalar under `node`. Keys and ranges stay.
 * Copies each node that changes and the nodes above it. Every other node gets shared.
 * The parsed file stays untouched.
 */
function renderNode<T>(node: T, params: Params, mode: Mode, path: string[], failures: string[]): T {
    if (isScalar(node)) {
        if (typeof node.value !== "string" || !node.value.includes("{{")) return node
        try {
            const value = render(node.value, params, mode)
            if (value === node.value) return node
            const copy = shallowCopy(node)
            copy.value = value
            return copy
        } catch (error) {
            if (!(error instanceof Unevaluable)) throw error
            failures.push(
                `${["template", ...path].join(".")}: cannot evaluate ${JSON.stringify(node.value)} (${error.message})`
            )
            return node
        }
    }
    if (isMap(node)) {
        let changed = false
        const items = node.items.map((pair) => {
            const key = isScalar(pair.key) ? String(pair.key.value) : ""
            const value = renderNode(pair.value, params, mode, [...path, key], failures)
            if (value === pair.value) return pair
            changed = true
            return new Pair(pair.key, value)
        })
        return changed ? withItems(node, items) : node
    }
    if (isSeq(node)) {
        let changed = false
        const items = node.items.map((item, index) => {
            const value = renderNode(item, params, mode, [...path, String(index)], failures)
            changed ||= value !== item
            return value
        })
        return changed ? withItems(node, items) : node
    }
    return node
}

/** A copy of `node` that shares its children. */
function shallowCopy<T extends object>(node: T): T {
    return Object.create(
        Object.getPrototypeOf(node) as object,
        Object.getOwnPropertyDescriptors(node)
    ) as T
}

function withItems<T extends YAMLMap | YAMLSeq>(node: T, items: unknown[]): T {
    const copy = shallowCopy(node)
    copy.items = items as T["items"]
    return copy
}

function render(text: string, params: Params, mode: Mode): string {
    return mode.goTemplate
        ? renderGoTemplate(text, params, mode.missingKeyError)
        : renderFasttemplate(text, params)
}

/** Replaces each `{{name}}` with its parameter. Argo CD leaves a tag without a parameter, or with one that holds no text, as written. */
function renderFasttemplate(text: string, params: Params): string {
    return text.replace(/\{\{([\s\S]*?)\}\}/g, (tag, inner: string) => {
        const value = params[inner.trim()]
        return Object.hasOwn(params, inner.trim()) && typeof value === "string" ? value : tag
    })
}

/** Renders `data` with its strings substituted, for a generator that reads the parameters of another. */
function renderData(data: unknown, params: Params, mode: Mode): unknown {
    if (typeof data === "string") {
        try {
            return render(data, params, mode)
        } catch (error) {
            // The string may name a parameter of the generator itself, such as its own `{{.path.basename}}`.
            if (error instanceof Unevaluable) return data
            throw error
        }
    }
    if (Array.isArray(data)) return data.map((item) => renderData(item, params, mode))
    if (isObject(data))
        return Object.fromEntries(
            Object.entries(data).map(([key, value]) => [key, renderData(value, params, mode)])
        )
    return data
}

/**
 * Renders a child generator of a matrix with the parameters of the child before it.
 * Argo CD renders the `values` of a generator under `missingkey=error` and keeps a value that names a missing key as written.
 * The generator then renders that value with its own parameters, such as the `server` of a cluster.
 */
function renderChild(generator: unknown, params: Params, mode: Mode): unknown {
    if (!isObject(generator)) return generator
    return Object.fromEntries(
        Object.entries(generator).map(([kind, spec]) => {
            if (!isObject(spec) || !isObject(spec.values))
                return [kind, renderData(spec, params, mode)]
            const { values, ...rest } = spec
            const strict = { ...mode, missingKeyError: true }
            return [
                kind,
                {
                    ...(renderData(rest, params, mode) as object),
                    values: renderData(values, params, strict)
                }
            ]
        })
    )
}

// Generators

function generate(generator: unknown, mode: Mode, context: GeneratorContext): Params[] {
    if (!isObject(generator)) throw new Skip("the generator holds no map")
    if (isObject(generator.selector))
        throw new Skip("the reader does not apply a generator selector")
    if (isObject(generator.template) && !isEmptyTemplate(generator.template))
        throw new Skip("the reader does not apply a template set on the generator")
    const kind = Object.keys(generator).find((key) => key !== "selector" && key !== "template")
    const spec = kind === undefined ? undefined : generator[kind]
    if (kind === undefined || !isObject(spec)) throw new Skip("the generator names no kind")
    if (OUTSIDE_GENERATORS.includes(kind))
        throw new Skip(`the ${kind} generator reads state outside the workspace`)
    if (isObject(spec.template) && !isEmptyTemplate(spec.template))
        throw new Skip(`the reader does not apply ${kind}.template`)
    switch (kind) {
        case "list":
            return listParams(spec, mode)
        case "git":
            return gitParams(spec, mode, context)
        case "clusters":
            return clusterParams(spec, mode, context)
        case "matrix":
            return matrixParams(spec, mode, context)
        case "merge":
            return mergeParams(spec, mode, context)
        default:
            throw new Skip(`the reader does not know the ${kind} generator`)
    }
}

/** True for the template that the API server writes on each generator: empty strings and empty maps. */
function isEmptyTemplate(data: unknown): boolean {
    if (data === null || data === "" || data === undefined) return true
    if (Array.isArray(data)) return data.length === 0
    if (isObject(data)) return Object.values(data).every(isEmptyTemplate)
    return false
}

function listParams(spec: Record<string, unknown>, mode: Mode): Params[] {
    const elements = Array.isArray(spec.elements) ? [...spec.elements] : []
    if (typeof spec.elementsYaml === "string") {
        let parsed: unknown
        try {
            parsed = parse(spec.elementsYaml)
        } catch (error) {
            throw new Skip(`elementsYaml does not parse: ${String(error)}`)
        }
        if (!Array.isArray(parsed)) throw new Skip("elementsYaml holds no list")
        elements.push(...parsed)
    }
    return elements.map((element) => {
        if (!isObject(element)) throw new Skip("a list element holds no map")
        return mode.goTemplate ? element : flatten(element)
    })
}

function gitParams(spec: Record<string, unknown>, mode: Mode, context: SourceContext): Params[] {
    const repoURL = String(spec.repoURL ?? "")
    const checkout = context.checkoutOf(repoURL)
    if (checkout === undefined) throw new Skip(`${repoURL} is not checked out in the workspace`)
    const prefix = typeof spec.pathParamPrefix === "string" ? spec.pathParamPrefix : ""
    const values = isObject(spec.values) ? spec.values : {}
    const withValues = (params: Params): Params => appendValues(params, values, mode)
    if (Array.isArray(spec.directories)) {
        const { include, exclude } = globs(spec.directories)
        return walk(checkout, include, "directories")
            .filter((dir) => !exclude.some((pattern) => matches(pattern, dir)))
            .map((dir) => withValues(pathParams(dir, undefined, prefix, mode)))
    }
    if (Array.isArray(spec.files)) {
        const { include, exclude } = globs(spec.files)
        return walk(checkout, include, "files")
            .filter((file) => !exclude.some((pattern) => matches(pattern, file)))
            .flatMap((file) => {
                const params = pathParams(posix.dirname(file), posix.basename(file), prefix, mode)
                return fileContents(checkout, file).map((content) =>
                    withValues(
                        mode.goTemplate
                            ? { ...content, ...params }
                            : { ...flatten(content), ...params }
                    )
                )
            })
    }
    throw new Skip("the git generator names neither directories nor files")
}

/** The path parameters that Argo CD's git generator sets for a directory, or for a file in it. */
function pathParams(dir: string, filename: string | undefined, prefix: string, mode: Mode): Params {
    const base = posix.basename(dir)
    const fields: Record<string, string> = {
        basename: base,
        basenameNormalized: sanitizeName(base)
    }
    if (filename !== undefined) {
        fields.filename = filename
        fields.filenameNormalized = sanitizeName(filename)
    }
    const segments = dir.split("/")
    if (mode.goTemplate) {
        const path = { path: dir, ...fields, segments }
        return prefix === "" ? { path } : { [prefix]: { path } }
    }
    const name = prefix === "" ? "path" : `${prefix}.path`
    const params: Params = { [name]: dir }
    for (const [field, value] of Object.entries(fields)) params[`${name}.${field}`] = value
    segments.forEach((segment, index) => (params[`${name}[${index}]`] = segment))
    return params
}

/** Adds the generator's `values`, rendered with its parameters, under `values`. */
function appendValues(params: Params, values: Record<string, unknown>, mode: Mode): Params {
    const entries = Object.entries(values)
    if (entries.length === 0) return params
    const rendered = entries.map(([key, value]) => {
        try {
            return [key, render(String(value), params, mode)] as const
        } catch (error) {
            if (error instanceof Unevaluable)
                throw new Skip(
                    `values.${key}: cannot evaluate ${JSON.stringify(value)} (${error.message})`
                )
            throw error
        }
    })
    if (mode.goTemplate) return { ...params, values: Object.fromEntries(rendered) }
    return {
        ...params,
        ...Object.fromEntries(rendered.map(([key, value]) => [`values.${key}`, value]))
    }
}

function fileContents(checkout: string, file: string): Record<string, unknown>[] {
    let data: unknown
    try {
        data = parse(readFileSync(join(checkout, file), "utf8"))
    } catch (error) {
        throw new Skip(`${file} does not parse: ${String(error)}`)
    }
    const items = Array.isArray(data) ? data : [data]
    return items.map((item) => {
        if (!isObject(item)) throw new Skip(`${file} holds no map`)
        return item
    })
}

/** The label that marks a Secret as a cluster of Argo CD. */
const SECRET_TYPE_LABEL = "argocd.argoproj.io/secret-type"

/** The cluster that Argo CD runs in, which the `clusters` generator adds where no Secret names its server. */
const IN_CLUSTER = { name: "in-cluster", server: "https://kubernetes.default.svc" }

/** Annotations of a cluster Secret that Argo CD keeps out of the parameters (`excludedClusterAnnotations` in `cluster.go`). */
const EXCLUDED_CLUSTER_ANNOTATIONS = new Set([
    "argocd.argoproj.io/refresh",
    "argocd.argoproj.io/refresh-timestamp",
    "argocd.argoproj.io/hydrate",
    "argocd.argoproj.io/hydrate-timestamp",
    "argocd.argoproj.io/tracking-id",
    "argocd.argoproj.io/installation-id",
    "kubectl.kubernetes.io/last-applied-configuration"
])

interface ClusterSecret {
    /** The Secret's own `metadata.name`, which orders Secrets that name one cluster. */
    secretName: string
    data: Record<string, string>
    labels: Record<string, string>
    annotations: Record<string, string>
}

/**
 * The parameters of each cluster Secret in the workspace files that the selector matches, the way Argo CD's `clusters` generator sets them.
 * The in-cluster cluster comes last, unless the selector names a label or a Secret names its server.
 * A cluster that only the cluster knows, such as one added with `argocd cluster add`, stays out.
 */
function clusterParams(
    spec: Record<string, unknown>,
    mode: Mode,
    context: GeneratorContext
): Params[] {
    const selector = isObject(spec.selector) ? spec.selector : {}
    const matches = labelMatcher(selector)
    const byName = new Map<string, ClusterSecret>()
    for (const secret of clusterSecrets(context.files))
        if (matches(secret.labels)) byName.set(secret.data.name ?? "", secret)
    const clusters = [...byName.values()].sort((a, b) =>
        compareText(a.data.name ?? "", b.data.name ?? "")
    )
    const values = isObject(spec.values) ? spec.values : {}
    const paramSets = clusters.map((secret) =>
        appendValues(secretParams(secret, mode), values, mode)
    )
    const selects =
        Object.keys(isObject(selector.matchLabels) ? selector.matchLabels : {}).length > 0 ||
        (Array.isArray(selector.matchExpressions) && selector.matchExpressions.length > 0)
    // A note in place of a Skip: inside a matrix, the other parameter sets keep their Applications.
    if (clusters.length === 0 && selects)
        context.notes.add(
            `no cluster Secret in the workspace matches the selector ${selectorText(selector)}`
        )
    else if (clusters.length === 0)
        context.notes.add(
            "no cluster Secret in the workspace: the generator yields in-cluster alone"
        )
    if (!selects && !clusters.some((secret) => secret.data.server === IN_CLUSTER.server))
        paramSets.push(
            appendValues(
                { ...IN_CLUSTER, nameNormalized: IN_CLUSTER.name, project: "" },
                values,
                mode
            )
        )
    return spec.flatList === true ? [{ clusters: paramSets }] : paramSets
}

function secretParams(secret: ClusterSecret, mode: Mode): Params {
    const name = secret.data.name ?? ""
    const params: Params = {
        name,
        nameNormalized: sanitizeName(name),
        server: secret.data.server ?? "",
        project: secret.data.project ?? ""
    }
    const annotations = Object.fromEntries(
        Object.entries(secret.annotations).filter(([key]) => !EXCLUDED_CLUSTER_ANNOTATIONS.has(key))
    )
    if (mode.goTemplate) {
        const metadata: Params = {}
        if (Object.keys(secret.annotations).length > 0) metadata.annotations = annotations
        if (Object.keys(secret.labels).length > 0) metadata.labels = secret.labels
        return { ...params, metadata }
    }
    for (const [key, value] of Object.entries(annotations))
        params[`metadata.annotations.${key}`] = value
    for (const [key, value] of Object.entries(secret.labels))
        params[`metadata.labels.${key}`] = value
    return params
}

/** The Secrets of the workspace files that carry the cluster label, ordered by their own name. Their `stringData` wins over their `data`, as in Kubernetes. */
function clusterSecrets(files: readonly WorkspaceFile[]): ClusterSecret[] {
    const secrets: ClusterSecret[] = []
    for (const file of files) {
        if (!file.text.includes(SECRET_TYPE_LABEL)) continue
        for (const root of mapDocuments(file.text).roots) {
            if (scalarAt(root, "kind") !== "Secret") continue
            const metadata = mapAt(root, "metadata")
            const labels = textMap(metadata?.get("labels"))
            if (!Object.hasOwn(labels, SECRET_TYPE_LABEL)) continue
            const encoded = textMap(root.get("data"))
            const data: Record<string, string> = {}
            for (const [key, value] of Object.entries(encoded))
                data[key] = Buffer.from(value, "base64").toString("utf8")
            Object.assign(data, textMap(root.get("stringData")))
            secrets.push({
                secretName: String(scalarAt(metadata, "name") ?? ""),
                data,
                labels,
                annotations: textMap(metadata?.get("annotations"))
            })
        }
    }
    return secrets.sort((a, b) => compareText(a.secretName, b.secretName))
}

/** The entries of a YAML map with a text value each, as Kubernetes reads labels and Secret data. */
function textMap(node: unknown): Record<string, string> {
    if (!isMap(node)) return {}
    const entries: Record<string, string> = {}
    for (const pair of node.items) {
        if (!isScalar(pair.key) || !isScalar(pair.value)) continue
        const value = pair.value.value
        if (value === null || value === undefined) continue
        entries[String(pair.key.value)] = String(value)
    }
    return entries
}

/**
 * Turns a Kubernetes label selector into a test on the labels of a Secret.
 * Argo CD adds the cluster label to every selector.
 * An operator other than `In`, `NotIn`, `Exists` and `DoesNotExist` fails, as Kubernetes fails it.
 */
function labelMatcher(
    selector: Record<string, unknown>
): (labels: Record<string, string>) => boolean {
    const tests: ((labels: Record<string, string>) => boolean)[] = [
        (labels) => labels[SECRET_TYPE_LABEL] === "cluster"
    ]
    const matchLabels = isObject(selector.matchLabels) ? selector.matchLabels : {}
    for (const [key, value] of Object.entries(matchLabels))
        tests.push((labels) => labels[key] === String(value))
    const expressions = Array.isArray(selector.matchExpressions) ? selector.matchExpressions : []
    for (const expression of expressions) {
        if (!isObject(expression) || typeof expression.key !== "string")
            throw new Skip("a matchExpressions entry names no key")
        const key = expression.key
        const values = Array.isArray(expression.values) ? expression.values.map(String) : []
        switch (expression.operator) {
            case "In":
                tests.push((labels) => Object.hasOwn(labels, key) && values.includes(labels[key]!))
                break
            case "NotIn":
                tests.push(
                    (labels) => !Object.hasOwn(labels, key) || !values.includes(labels[key]!)
                )
                break
            case "Exists":
                tests.push((labels) => Object.hasOwn(labels, key))
                break
            case "DoesNotExist":
                tests.push((labels) => !Object.hasOwn(labels, key))
                break
            default:
                throw new Skip(
                    `the selector operator ${JSON.stringify(expression.operator)} is not a Kubernetes operator`
                )
        }
    }
    return (labels) => tests.every((test) => test(labels))
}

/** Writes a label selector the way `kubectl get -l` takes it: `env=prod,tier in (api,web)`. */
function selectorText(selector: Record<string, unknown>): string {
    const parts = Object.entries(isObject(selector.matchLabels) ? selector.matchLabels : {}).map(
        ([key, value]) => `${key}=${String(value)}`
    )
    for (const expression of Array.isArray(selector.matchExpressions)
        ? selector.matchExpressions
        : []) {
        if (!isObject(expression)) continue
        const key = String(expression.key)
        const values = Array.isArray(expression.values)
            ? expression.values.map(String).join(",")
            : ""
        if (expression.operator === "In") parts.push(`${key} in (${values})`)
        else if (expression.operator === "NotIn") parts.push(`${key} notin (${values})`)
        else if (expression.operator === "Exists") parts.push(key)
        else parts.push(`!${key}`)
    }
    return parts.join(",")
}

function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0
}

/** Takes the first child's parameters into the second child, the way Argo CD does, and joins each pair. */
function matrixParams(
    spec: Record<string, unknown>,
    mode: Mode,
    context: GeneratorContext
): Params[] {
    const children = Array.isArray(spec.generators) ? spec.generators : []
    if (children.length !== 2) throw new Skip("a matrix generator must hold exactly two generators")
    const result: Params[] = []
    for (const first of generate(children[0], mode, context)) {
        for (const second of generate(renderChild(children[1], first, mode), mode, context))
            result.push(mode.goTemplate ? deepMerge(first, second) : { ...first, ...second })
    }
    return result
}

/** Overrides each parameter set of the first child with the sets of later children that share its `mergeKeys` values. */
function mergeParams(
    spec: Record<string, unknown>,
    mode: Mode,
    context: GeneratorContext
): Params[] {
    const children = Array.isArray(spec.generators) ? spec.generators : []
    const mergeKeys = Array.isArray(spec.mergeKeys) ? spec.mergeKeys.map(String) : []
    if (children.length < 2) throw new Skip("a merge generator must hold at least two generators")
    if (mergeKeys.length === 0) throw new Skip("a merge generator must name mergeKeys")
    const keyOf = (params: Params): string | undefined => {
        const values = mergeKeys.map((key) =>
            mode.goTemplate ? lookupDotted(params, key) : params[key]
        )
        return values.some((value) => value === undefined) ? undefined : JSON.stringify(values)
    }
    let base = generate(children[0], mode, context)
    for (const child of children.slice(1)) {
        const byKey = new Map<string, Params>()
        for (const params of generate(child, mode, context)) {
            const key = keyOf(params)
            if (key !== undefined) byKey.set(key, params)
        }
        base = base.map((params) => {
            const key = keyOf(params)
            const override = key === undefined ? undefined : byKey.get(key)
            if (override === undefined) return params
            return mode.goTemplate ? deepMerge(params, override) : { ...params, ...override }
        })
    }
    return base
}

// Paths and globs

function globs(entries: unknown[]): { include: string[][]; exclude: string[][] } {
    const include: string[][] = []
    const exclude: string[][] = []
    for (const entry of entries) {
        if (!isObject(entry) || typeof entry.path !== "string") continue
        const segments = entry.path.replace(/^(\.?\/)+/, "").split("/")
        ;(entry.exclude === true ? exclude : include).push(segments)
    }
    return { include, exclude }
}

/**
 * Lists the directories or the files under `root` that some pattern matches, as slash-separated paths relative to `root`, sorted.
 * The walk enters only folders that could lead to a match.
 * Directories whose name starts with a dot stay out of a directory listing, the way Argo CD leaves them out.
 */
function walk(root: string, patterns: string[][], want: "directories" | "files"): string[] {
    const found: string[] = []
    const visit = (relative: string[]): void => {
        let entries
        try {
            entries = readdirSync(join(root, ...relative), { withFileTypes: true })
        } catch {
            return
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for (const entry of entries) {
            const path = [...relative, entry.name]
            if (entry.isDirectory()) {
                if (entry.name === ".git") continue
                if (want === "directories" && entry.name.startsWith(".")) continue
                if (
                    want === "directories" &&
                    patterns.some((pattern) => matchSegments(pattern, path))
                )
                    found.push(path.join("/"))
                if (patterns.some((pattern) => couldMatchBelow(pattern, path))) visit(path)
            } else if (want === "files" && entry.isFile()) {
                if (patterns.some((pattern) => matchSegments(pattern, path)))
                    found.push(path.join("/"))
            }
        }
    }
    visit([])
    return found
}

function matches(pattern: string[], path: string): boolean {
    return matchSegments(pattern, path.split("/"))
}

/** Whether a path with `/` between its folders matches a glob such as `charts/*`. `**` matches any number of folders. */
export function matchesGlob(pattern: string, path: string): boolean {
    return matches(pattern.split("/"), path)
}

/** Matches a path segment by segment. `**` matches any number of segments. `*` stays within one. */
function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
    const [head, ...rest] = pattern
    if (head === undefined) return path.length === 0
    if (head === "**")
        return (
            matchSegments(rest, path) || (path.length > 0 && matchSegments(pattern, path.slice(1)))
        )
    return (
        path.length > 0 && segmentRegExp(head).test(path[0]!) && matchSegments(rest, path.slice(1))
    )
}

/** True once some path below the folder `path` could match `pattern`. */
function couldMatchBelow(pattern: readonly string[], path: readonly string[]): boolean {
    const [head, ...rest] = pattern
    if (path.length === 0) return pattern.length > 0
    if (head === undefined) return false
    if (head === "**") return true
    return segmentRegExp(head).test(path[0]!) && couldMatchBelow(rest, path.slice(1))
}

/** Turns one segment of a Go `path.Match` pattern into a regular expression: `*`, `?`, `[a-z]`, `[^a]` and `\` escapes. */
function segmentRegExp(segment: string): RegExp {
    let source = ""
    for (let index = 0; index < segment.length; index++) {
        const char = segment[index]!
        if (char === "*") source += "[^/]*"
        else if (char === "?") source += "[^/]"
        else if (char === "\\" && index + 1 < segment.length)
            source += escapeRegExp(segment[++index]!)
        else if (char === "[") {
            const end = segment.indexOf("]", index + 2)
            if (end === -1) {
                source += "\\["
                continue
            }
            const body = segment.slice(index + 1, end)
            source += body.startsWith("^") ? `[^${body.slice(1)}]` : `[${body}]`
            index = end
        } else source += escapeRegExp(char)
    }
    return new RegExp(`^${source}$`)
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
}

/** Argo CD's `SanitizeName`: lower case, every character outside `a-z0-9-.` turned into `-`, at most 253 characters. */
function sanitizeName(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^-a-z0-9.]/g, "-")
        .slice(0, 253)
        .replace(/^[-.]+|[-.]+$/g, "")
}

// Parameter data

/** Flattens nested data into dotted keys with string values, the way fasttemplate mode sees a list element or a file. */
function flatten(data: Record<string, unknown>): Params {
    const params: Params = {}
    const visit = (value: unknown, key: string): void => {
        if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${key}.${index}`))
        else if (isObject(value))
            for (const [child, item] of Object.entries(value))
                visit(item, key === "" ? child : `${key}.${child}`)
        else params[key] = value === null ? "<nil>" : String(value)
    }
    visit(data, "")
    return params
}

function deepMerge(base: Params, override: Params): Params {
    const merged: Params = { ...base }
    for (const [key, value] of Object.entries(override)) {
        const current = merged[key]
        merged[key] = isObject(current) && isObject(value) ? deepMerge(current, value) : value
    }
    return merged
}

function lookupDotted(params: Params, key: string): unknown {
    let value: unknown = params
    for (const segment of key.split(".")) {
        if (!isObject(value) || !Object.hasOwn(value, segment)) return undefined
        value = value[segment]
    }
    return value
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function mapAt(map: YAMLMap | undefined, key: string): YAMLMap | undefined {
    const value = map?.get(key, true)
    return isMap(value) ? value : undefined
}

function scalarAt(map: YAMLMap | undefined, key: string): unknown {
    const value = map?.get(key, true)
    return isScalar(value) ? value.value : undefined
}

// Go templates

/**
 * Renders the subset of Go's text/template that ApplicationSets use for names and paths:
 * field chains (`.path.basename`), literals, pipelines and a few Sprig functions.
 * A missing last key of a field chain prints `<no value>`. It throws under `missingKeyError`, as `missingkey=error` fails in Argo CD.
 * A missing key inside the chain, such as `a` of `.a.b`, throws either way, as Go does.
 */
function renderGoTemplate(text: string, params: Params, missingKeyError: boolean): string {
    let output = ""
    let index = 0
    for (;;) {
        const open = text.indexOf("{{", index)
        if (open === -1) return output + text.slice(index)
        let literal = text.slice(index, open)
        let start = open + 2
        if (text[start] === "-" && /\s/.test(text[start + 1] ?? "")) {
            literal = literal.trimEnd()
            start++
        }
        const close = closingBraces(text, start)
        let end = close
        let trimAfter = false
        if (text[close - 1] === "-" && /\s/.test(text[close - 2] ?? "")) {
            end = close - 1
            trimAfter = true
        }
        output += literal + evaluateAction(text.slice(start, end).trim(), params, missingKeyError)
        index = close + 2
        if (trimAfter) while (/\s/.test(text[index] ?? "")) index++
    }
}

function closingBraces(text: string, start: number): number {
    let quote: string | undefined
    for (let index = start; index < text.length; index++) {
        const char = text[index]!
        if (quote !== undefined) {
            if (char === "\\" && quote === '"') index++
            else if (char === quote) quote = undefined
        } else if (char === '"' || char === "`") quote = char
        else if (text.startsWith("}}", index)) return index
    }
    throw new Unevaluable("an action misses its closing }}")
}

type Token =
    | { kind: "field"; path: string[] }
    | { kind: "literal"; value: string | number | boolean }
    | { kind: "name"; name: string }
    | { kind: "pipe" }

const KEYWORDS = [
    "if",
    "else",
    "end",
    "range",
    "with",
    "define",
    "template",
    "block",
    "break",
    "continue"
]

function evaluateAction(source: string, params: Params, missingKeyError: boolean): string {
    if (/^\/\*[\s\S]*\*\/$/.test(source)) return ""
    const commands: Token[][] = [[]]
    for (const token of tokenize(source)) {
        if (token.kind === "pipe") commands.push([])
        else commands[commands.length - 1]!.push(token)
    }
    let value: unknown
    commands.forEach((command, position) => {
        const [head, ...rest] = command
        if (head === undefined) throw new Unevaluable("an empty command")
        const piped = position === 0 ? [] : [value]
        if (head.kind === "name") {
            value = callFunction(head.name, [
                ...rest.map((token) => operand(token, params, missingKeyError)),
                ...piped
            ])
            return
        }
        if (rest.length > 0 || piped.length > 0)
            throw new Unevaluable(`${source} passes arguments to a value`)
        value = operand(head, params, missingKeyError)
    })
    return printed(value)
}

function tokenize(source: string): Token[] {
    const tokens: Token[] = []
    let index = 0
    while (index < source.length) {
        const rest = source.slice(index)
        const space = /^\s+/.exec(rest)
        if (space !== null) {
            index += space[0].length
            continue
        }
        let match: RegExpExecArray | null
        if (rest.startsWith("|")) {
            tokens.push({ kind: "pipe" })
            index++
        } else if ((match = /^"(?:[^"\\]|\\.)*"/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: JSON.parse(match[0]) as string })
            index += match[0].length
        } else if ((match = /^`[^`]*`/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: match[0].slice(1, -1) })
            index += match[0].length
        } else if ((match = /^-?\d+(?![\w.])/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: Number(match[0]) })
            index += match[0].length
        } else if ((match = /^(?:\.[A-Za-z_]\w*)+|^\./.exec(rest)) !== null) {
            const path = match[0] === "." ? [] : match[0].slice(1).split(".")
            tokens.push({ kind: "field", path })
            index += match[0].length
        } else if ((match = /^[A-Za-z_]\w*/.exec(rest)) !== null) {
            const name = match[0]
            if (KEYWORDS.includes(name)) throw new Unevaluable(`the reader does not run ${name}`)
            if (name === "true" || name === "false")
                tokens.push({ kind: "literal", value: name === "true" })
            else tokens.push({ kind: "name", name })
            index += name.length
        } else {
            throw new Unevaluable(
                `the reader does not take ${JSON.stringify(rest[0])} in an action`
            )
        }
    }
    return tokens
}

function operand(token: Token, params: Params, missingKeyError: boolean): unknown {
    if (token.kind === "literal") return token.value
    if (token.kind === "field") {
        let value: unknown = params
        token.path.forEach((segment, index) => {
            if (!isObject(value)) throw new Unevaluable("a key is missing")
            if (Object.hasOwn(value, segment)) value = value[segment]
            else if (missingKeyError || index < token.path.length - 1)
                throw new Unevaluable("a key is missing")
            else value = undefined
        })
        return value
    }
    if (token.kind === "name") return callFunction(token.name, [])
    throw new Unevaluable("a pipe stands where a value belongs")
}

function callFunction(name: string, args: unknown[]): unknown {
    // Go refuses a missing value as the argument of a function that takes a string.
    const text = (value: unknown): string => {
        if (value === undefined || value === null) throw new Unevaluable("a key is missing")
        return printed(value)
    }
    switch (name) {
        case "index": {
            let [value, ...keys] = args
            for (const key of keys) {
                if (Array.isArray(value) && typeof key === "number") {
                    if (key < 0 || key >= value.length)
                        throw new Unevaluable(`index ${key} lies outside a list of ${value.length}`)
                    value = value[key]
                } else if (isObject(value) && typeof key === "string") {
                    value = Object.hasOwn(value, key) ? value[key] : undefined
                } else {
                    throw new Unevaluable(
                        `cannot index ${printedType(value)} with ${JSON.stringify(key)}`
                    )
                }
            }
            return value
        }
        case "default": {
            const [fallback, value] = args
            return isEmpty(value) ? fallback : value
        }
        case "lower":
            return text(args[0]).toLowerCase()
        case "upper":
            return text(args[0]).toUpperCase()
        case "trim":
            return text(args[0]).trim()
        case "base":
            return posix.basename(text(args[0])) || "."
        case "dir":
            return posix.dirname(text(args[0]))
        case "trimPrefix": {
            const [prefix, value] = args.map(text)
            return value!.startsWith(prefix!) ? value!.slice(prefix!.length) : value
        }
        case "trimSuffix": {
            const [suffix, value] = args.map(text)
            return value!.endsWith(suffix!)
                ? value!.slice(0, value!.length - suffix!.length)
                : value
        }
        case "replace": {
            const [from, to, value] = args.map(text)
            return value!.split(from!).join(to!)
        }
        case "normalize":
            return sanitizeName(text(args[0]))
        default:
            throw new Unevaluable(`the reader does not know the function ${name}`)
    }
}

function isEmpty(value: unknown): boolean {
    if (value === undefined || value === null || value === "" || value === 0 || value === false)
        return true
    if (Array.isArray(value)) return value.length === 0
    if (isObject(value)) return Object.keys(value).length === 0
    return false
}

/** Writes a value the way Go prints it. A map and a list throw, since their text would be no real value. */
function printed(value: unknown): string {
    if (typeof value === "string") return value
    if (typeof value === "number" || typeof value === "boolean") return String(value)
    if (value === undefined || value === null) return "<no value>"
    throw new Unevaluable(`the action yields ${printedType(value)}`)
}

function printedType(value: unknown): string {
    if (Array.isArray(value)) return "a list"
    if (isObject(value)) return "a map"
    return value === undefined || value === null ? "a missing value" : typeof value
}
