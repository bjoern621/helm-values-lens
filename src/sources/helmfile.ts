import { existsSync } from "node:fs"
import { basename, dirname, isAbsolute, join, normalize } from "node:path"
import { isMap, isScalar, isSeq, LineCounter, parse, type Node, type YAMLMap } from "yaml"
import type { ChartRef, LayerSource, Parameter, ReleaseSpec } from "../argo"
import type { KeySite } from "../yamlPaths"
import { renderTemplate, type Rendering, type TemplateData, type UnreadAction } from "./goTemplate"
import type { SourceContext, SourceReader, WorkspaceFile } from "./types"
import {
    type At,
    existsInWorkspace,
    lineOf,
    mapAt,
    mapDocuments,
    mapsAt,
    missingLayer,
    nodeAt,
    objectLayer,
    parameterSite,
    readWorkspaceText,
    scalarAt,
    splitOciChart,
    stringAt,
    withoutOciScheme
} from "./yamlNodes"

const HELMFILE_NAME = /^helmfile\.ya?ml(\.gotmpl)?$/
const HELMFILE_D_ENTRY = /\.(ya?ml|gotmpl)$/
/** Helmfile splits a state file into parts at each line that holds `---` alone, and renders each part on its own. */
const PART_SEPARATOR = /\r?\n---\r?\n/g
/**
 * Stands in for a template expression that the reader leaves unrendered, to keep the YAML parseable.
 * It keeps the length of the expression where it can. The columns after it stay in place.
 */
const PLACEHOLDER = /§(\d+)§+/g
const PLACEHOLDER_MARK = "§"
const DEFAULT_ENVIRONMENT = "default"
/** How often helmfile renders the fields of a release before it gives up on a field that keeps changing. */
const RELEASE_PASSES_MAX_COUNT = 6
const LEFT_OUT = "which the trace leaves out"

/**
 * Finds the releases of a helmfile and the layers that helmfile hands Helm, in the order of
 * `namespaceAndValuesFlags` in `pkg/state/state.go` of helmfile v1:
 * - `valuesTemplate`, which helmfile puts in front of `values`.
 * - `values` in their order. A string names a file relative to the helmfile and a map holds the values.
 * - `secrets`, which helm-secrets decrypts and the trace leaves out.
 * - `setTemplate` and `set` as `--set`, then `setString` as `--set-string`, then each `set` entry with a `file` as `--set-file`.
 *   Helm applies the flags in that order, whatever their order on the command line.
 *
 * Helmfile reads a state file in two passes, which the reader follows:
 * - The state pass renders each part of a state file ending in `.gotmpl` as a Go template.
 *   `.Values` holds the values of `values:` and of the environment, as the parts before it set them.
 * - The release pass renders the name, chart, namespace, version and labels of each release, its `values` paths,
 *   `valuesTemplate`, `setTemplate`, `secrets` and every `.gotmpl` values file. It leaves `set` and `setString` as they stand.
 *   `.Release` holds the fields of the release.
 *
 * An expression that the reader cannot render leaves its layer unread with a problem, or its chart unresolved.
 * A release that the environments render alike stays one release.
 * One that they render apart turns into one release per environment, its name and id carrying the environment.
 */
export const readHelmfile: SourceReader = (file, context) => {
    if (!isHelmfile(file.fsPath)) return []
    const rendered = environmentNames(file).map((environment) => ({
        environment,
        releases: readState(file, context, environment)
    }))
    const first = rendered[0]!
    if (rendered.every((each) => signature(each.releases) === signature(first.releases)))
        return first.releases
    return rendered.flatMap(({ environment, releases }) =>
        releases.map((release) => ({
            ...release,
            id: `${release.id}:${environment}`,
            name: `${release.name} (${environment})`
        }))
    )
}

function isHelmfile(fsPath: string): boolean {
    const name = basename(fsPath)
    if (HELMFILE_NAME.test(name)) return true
    return basename(dirname(fsPath)) === "helmfile.d" && HELMFILE_D_ENTRY.test(name)
}

function isTemplated(fsPath: string): boolean {
    return fsPath.endsWith(".gotmpl")
}

function signature(releases: ReleaseSpec[]): string {
    return JSON.stringify(releases, (_, value: unknown) =>
        value instanceof Map ? [...value.entries()] : value
    )
}

interface Part {
    text: string
    /** The offset of the part in the state file. */
    start: number
}

function partsOf(text: string): Part[] {
    const parts: Part[] = []
    let start = 0
    for (const separator of text.matchAll(PART_SEPARATOR)) {
        parts.push({ text: text.slice(start, separator.index), start })
        start = separator.index + separator[0].length
    }
    parts.push({ text: text.slice(start), start })
    return parts
}

/** The keys of `environments:` across every part of the state file, or `default` if it names none. */
function environmentNames(file: WorkspaceFile): string[] {
    const names = new Set<string>()
    for (const part of partsOf(file.text)) {
        const text = isTemplated(file.fsPath)
            ? renderTemplate(part.text, undefined, (action) => placeholderText(0, action)).text
            : part.text
        for (const root of mapDocuments(text).roots) {
            const environments = mapAt(root, "environments")
            for (const pair of environments?.items ?? [])
                if (isScalar(pair.key)) names.add(String(pair.key.value))
        }
    }
    return names.size === 0 ? [DEFAULT_ENVIRONMENT] : [...names]
}

function placeholderText(index: number, action: UnreadAction): string {
    return `${PLACEHOLDER_MARK}${index}${PLACEHOLDER_MARK}`.padEnd(
        action.expression.length,
        PLACEHOLDER_MARK
    )
}

/** Turns an offset of a text into a zero-based line and column. */
function positionsOf(text: string): At {
    const lineCounter = new LineCounter()
    lineCounter.addNewLine(0)
    for (const line of text.matchAll(/\n/g)) lineCounter.addNewLine(line.index + 1)
    return (offset) => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
}

interface Repository {
    url: string
    oci: boolean
}

/** The environment of a state file, as `environment.Environment` of helmfile holds it. */
interface Environment {
    name: string
    kubeContext: string
    /** The values of `environments.<name>.values`, which `.Environment.Values` shows. */
    values: Record<string, unknown>
    /** The values of `values:` at the top level, which `.Values` shows below the environment values. */
    defaults: Record<string, unknown>
    /** Why the values may lack a key: a source of them that the reader leaves unread. */
    incomplete: string | undefined
}

interface State {
    file: WorkspaceFile
    context: SourceContext
    dir: string
    environment: Environment
    /** The expressions that stayed unrendered, by the index in their placeholder, shared by every text of the state file. */
    unread: UnreadAction[]
    repositories: Map<string, Repository>
    missingFileHandler: string | undefined
    commonLabels: Record<string, string>
}

/** A release entry with the positions of the part that holds it. */
interface Placed {
    entry: YAMLMap
    at: At
}

/**
 * Reads the parts of a state file in their order, as `load` of helmfile does.
 * A part sees the environment that the parts before it set up.
 * Each part with releases replaces the releases of the parts before it.
 */
function readState(
    file: WorkspaceFile,
    context: SourceContext,
    environment: string
): ReleaseSpec[] {
    const state: State = {
        file,
        context,
        dir: dirname(file.fsPath),
        environment: {
            name: environment,
            kubeContext: "",
            values: {},
            defaults: {},
            incomplete: undefined
        },
        unread: [],
        repositories: new Map(),
        missingFileHandler: undefined,
        commonLabels: {}
    }
    const positions = positionsOf(file.text)
    let releases: Placed[] = []
    for (const part of partsOf(file.text)) {
        const rendered = isTemplated(file.fsPath)
            ? render(state, part.text, stateData(state))
            : { text: part.text, sourceOffset: (offset: number) => offset }
        const at: At = (offset) => positions(part.start + rendered.sourceOffset(offset))
        const own = readPart(state, mapDocuments(rendered.text).roots, at)
        if (own.length > 0) releases = own
    }
    return releases.flatMap((placed) => {
        if (scalarAt(placed.entry, "installed") === false) return []
        return [readRelease(state, placed)]
    })
}

/** Reads the repositories, the values and the environment of one part and returns its releases. */
function readPart(state: State, roots: YAMLMap[], at: At): Placed[] {
    const releases: Placed[] = []
    const defaults: Node[] = []
    const environmentValues: Node[] = []
    let environmentHandler: string | undefined
    let kubeContext: string | undefined
    for (const root of roots) {
        for (const repository of mapsAt(root, "repositories") ?? []) {
            const name = stringAt(repository, "name")
            if (name === undefined) continue
            state.repositories.set(name, {
                url: stringAt(repository, "url") ?? "",
                oci: scalarAt(repository, "oci") === true
            })
        }
        state.missingFileHandler = stringAt(root, "missingFileHandler") ?? state.missingFileHandler
        const labels = nodeAt(root, "commonLabels")
        if (isMap(labels)) Object.assign(state.commonLabels, stringMap(labels.toJSON()))
        defaults.push(...itemsAt(root, "values"))
        const spec = mapAt(mapAt(root, "environments"), state.environment.name)
        environmentValues.push(...itemsAt(spec, "values"))
        for (const secret of itemsAt(spec, "secrets"))
            state.environment.incomplete ??= `helm-secrets decrypts ${textOf(secret)}`
        environmentHandler = stringAt(spec, "missingFileHandler") ?? environmentHandler
        kubeContext = stringAt(spec, "kubeContext") ?? kubeContext
        for (const entry of mapsAt(root, "releases") ?? []) releases.push({ entry, at })
    }
    // Both lists render with the environment of the parts before this one.
    const data = stateData(state)
    const values = loadValues(state, environmentValues, environmentHandler, data)
    const added = loadValues(state, defaults, "Error", data)
    const environment = state.environment
    environment.values = merged(environment.values, values)
    environment.defaults = merged(environment.defaults, added)
    environment.kubeContext = kubeContext ?? environment.kubeContext
    return releases
}

function itemsAt(map: YAMLMap | undefined, key: string): Node[] {
    const node = nodeAt(map, key)
    return isSeq(node) ? (node.items as Node[]) : []
}

function textOf(node: Node): string {
    return isScalar(node) ? String(node.value) : "a values entry"
}

function stringMap(data: unknown): Record<string, string> {
    if (data === null || typeof data !== "object") return {}
    return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)]))
}

/**
 * Merges the entries of an environment or of `values:`, as `LoadEnvironmentValues` of helmfile does.
 * A string names a values file relative to the state file, a map holds values.
 * An entry that the reader cannot read marks the environment incomplete.
 */
function loadValues(
    state: State,
    nodes: Node[],
    handler: string | undefined,
    data: TemplateData
): Record<string, unknown> {
    let values: Record<string, unknown> = {}
    const environment = state.environment
    for (const node of nodes) {
        if (isMap(node)) {
            const unread = unrenderedIn(state, JSON.stringify(node.toJSON()))
            if (unread !== undefined) environment.incomplete ??= `a map holds ${described(unread)}`
            else values = merged(values, node.toJSON() as Record<string, unknown>)
            continue
        }
        if (!isScalar(node) || typeof node.value !== "string") continue
        const raw = node.value
        const unread = unrenderedIn(state, raw)
        if (unread !== undefined) {
            environment.incomplete ??= `the path ${restored(state, raw)} holds ${described(unread)}`
            continue
        }
        if (/[*?[]/.test(raw) || /^[a-z0-9+]+:\/\//i.test(raw) || raw.includes("::")) {
            environment.incomplete ??= `the reader leaves the values file ${raw} unread`
            continue
        }
        const fsPath = normalize(isAbsolute(raw) ? raw : join(state.dir, raw))
        const text = readWorkspaceText(fsPath, state.context)
        if (text === undefined) {
            // Helmfile fails on a missing file under `Error` and skips it under `Warn`, `Info` or `Debug`.
            if ((handler ?? state.missingFileHandler ?? "Error") === "Error")
                environment.incomplete ??= `the values file ${raw} does not exist`
            continue
        }
        const rendered = isTemplated(raw) ? render(state, text, data) : undefined
        const first = rendered?.unread[0]
        if (first !== undefined) {
            environment.incomplete ??= `the values file ${raw} holds ${described(first)}`
            continue
        }
        try {
            const parsed: unknown = parse(rendered?.text ?? text)
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
                values = merged(values, parsed as Record<string, unknown>)
        } catch {
            environment.incomplete ??= `the values file ${raw} holds no valid YAML`
        }
    }
    return values
}

/** Merges `over` into `base` as helmfile merges values: maps key by key, a list or a scalar in place of the old one. */
function merged(
    base: Record<string, unknown>,
    over: Record<string, unknown>
): Record<string, unknown> {
    const result: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(over)) {
        const old = result[key]
        if (value === null || value === undefined) {
            if (!(key in result)) result[key] = null
        } else if (isObject(value) && isObject(old)) result[key] = merged(old, value)
        else result[key] = value
    }
    return result
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The values that `.Values` shows: the defaults of `values:`, then the environment values. */
function stateValues(environment: Environment): Record<string, unknown> {
    return merged(environment.defaults, environment.values)
}

function environmentFields(environment: Environment): Record<string, unknown> {
    return {
        Name: environment.name,
        KubeContext: environment.kubeContext,
        Values: environment.values,
        Defaults: environment.defaults
    }
}

/** The fields of `EnvironmentTemplateData`, which a state file and an environment values file see. */
function stateData(state: State): TemplateData {
    const values = stateValues(state.environment)
    return {
        fields: {
            Environment: environmentFields(state.environment),
            Namespace: "",
            Values: values,
            StateValues: values
        },
        absent: {
            Release: "which fails, since helmfile renders the state file before it reads a release"
        },
        incomplete: state.environment.incomplete
    }
}

interface ReleaseFields {
    Name: string
    Namespace: string
    Labels: Record<string, string>
    Chart: string
    ChartVersion: string
    KubeContext: string
}

/** The fields of `releaseTemplateData`, which the release pass and a `.gotmpl` values file see. */
function releaseData(state: State, release: ReleaseFields): TemplateData {
    const values = stateValues(state.environment)
    return {
        fields: {
            Environment: environmentFields(state.environment),
            KubeContext: "",
            Namespace: "",
            Chart: "",
            Values: values,
            StateValues: values,
            Release: release
        },
        incomplete: state.environment.incomplete
    }
}

/** Renders a template text and puts a placeholder in place of every expression that stays unread. */
function render(state: State, text: string, data: TemplateData): Rendering {
    return renderTemplate(text, data, (action) => {
        let index = state.unread.findIndex(
            (each) => each.expression === action.expression && each.reason === action.reason
        )
        if (index === -1) index = state.unread.push(action) - 1
        return placeholderText(index, action)
    })
}

/** Renders a field of a release, for the release pass. */
function renderField(state: State, text: string, data: TemplateData): string {
    return text.includes("{{") ? render(state, text, data).text : text
}

/** The first expression that a placeholder in `text` stands in for. */
function unrenderedIn(state: State, text: string): UnreadAction | undefined {
    const match = new RegExp(PLACEHOLDER.source).exec(text)
    if (match === null) return undefined
    return state.unread[Number(match[1])] ?? { expression: match[0], reason: undefined }
}

/** Puts the expressions back in place of their placeholders, for a name that the editor shows. */
function restored(state: State, text: string): string {
    return text.replace(
        PLACEHOLDER,
        (match, index: string) => state.unread[Number(index)]?.expression ?? match
    )
}

/** Names an unread expression and why it stays unread. */
function described(action: UnreadAction): string {
    return `the template expression ${action.expression}, ${action.reason ?? LEFT_OUT}`
}

/**
 * Renders the fields of a release as `ExecuteTemplates` of helmfile does.
 * Each pass sees the fields that the pass before it rendered, until they stop changing.
 */
function releaseFields(state: State, entry: YAMLMap): ReleaseFields {
    const chart = stringAt(entry, "chart") ?? ""
    const name = stringAt(entry, "name") ?? ""
    const namespace = stringAt(entry, "namespace") ?? ""
    const labels = isMap(nodeAt(entry, "labels"))
        ? stringMap(nodeAt(entry, "labels")!.toJSON())
        : {}
    let fields: ReleaseFields = {
        Name: name,
        Namespace: namespace,
        // `GetReleasesWithLabels` adds the name, namespace and chart from the fields as written.
        // `ExecuteTemplates` then puts `commonLabels` over every label.
        Labels: {
            ...labels,
            name,
            namespace,
            chart: chart.split("/").pop() ?? "",
            ...state.commonLabels
        },
        Chart: chart,
        ChartVersion: stringAt(entry, "version") ?? "",
        KubeContext: stringAt(entry, "kubeContext") ?? ""
    }
    for (let pass = 0; pass < RELEASE_PASSES_MAX_COUNT; pass++) {
        const data = releaseData(state, fields)
        const next: ReleaseFields = {
            Name: renderField(state, fields.Name, data).trim(),
            Namespace: renderField(state, fields.Namespace, data).trim(),
            Labels: Object.fromEntries(
                Object.entries(fields.Labels).map(([key, value]) => [
                    key,
                    renderField(state, value, data)
                ])
            ),
            Chart: renderField(state, fields.Chart, data).trim(),
            ChartVersion: renderField(state, fields.ChartVersion, data).trim(),
            KubeContext: fields.KubeContext
        }
        if (JSON.stringify(next) === JSON.stringify(fields)) break
        fields = next
    }
    return fields
}

function readRelease(state: State, { entry, at }: Placed): ReleaseSpec {
    const { file } = state
    const release = releaseFields(state, entry)
    const name = restored(state, release.Name)
    const appLine = lineOf(nodeAt(entry, "name"), at)
    return {
        id: `${file.fsPath}:${appLine}:${name}`,
        name,
        origin: "Helmfile release",
        appFile: file.fsPath,
        appLine,
        releaseName: name,
        namespace: release.Namespace === "" ? undefined : restored(state, release.Namespace),
        chart: chartOf(state, release.Chart, release.ChartVersion),
        layers: valueLayers(state, entry, at, releaseData(state, release))
    }
}

/**
 * Resolves a chart as helmfile does: a folder relative to the helmfile wins.
 * `oci://` names a registry. `repo/chart` names a chart from the repository that `repositories:` names.
 */
function chartOf(state: State, chart: string, version: string): ChartRef {
    const unread = unrenderedIn(state, chart + version)
    if (unread !== undefined)
        return { kind: "unresolved", reason: `the chart holds ${described(unread)}` }
    if (chart === "") return { kind: "unresolved", reason: "the release names no chart" }
    if (chart.startsWith("oci://")) return { kind: "repository", ...splitOciChart(chart), version }
    const dir = normalize(isAbsolute(chart) ? chart : join(state.dir, chart))
    if (existsSync(dir)) return { kind: "directory", dir }
    const parts = chart.split("/")
    const repository = parts.length === 2 ? state.repositories.get(parts[0]!) : undefined
    if (repository !== undefined)
        return {
            kind: "repository",
            repoURL: repository.oci ? withoutOciScheme(repository.url) : repository.url,
            chart: parts[1]!,
            version
        }
    if (/^\.{0,2}\//.test(chart) || parts.length !== 2)
        return { kind: "unresolved", reason: `no chart at ${dir}` }
    return { kind: "unresolved", reason: `no repository ${parts[0]} under repositories:` }
}

function valueLayers(state: State, entry: YAMLMap, at: At, data: TemplateData): LayerSource[] {
    const handler = stringAt(entry, "missingFileHandler") ?? state.missingFileHandler ?? "Error"
    const layers: LayerSource[] = []
    const reading: Reading = { state, at, data, handler }
    itemsAt(entry, "valuesTemplate").forEach((node, index) =>
        layers.push(...valuesEntry(reading, node, `valuesTemplate[${index}]`, true))
    )
    itemsAt(entry, "values").forEach((node, index) =>
        layers.push(...valuesEntry(reading, node, `values[${index}]`, false))
    )
    for (const node of itemsAt(entry, "secrets")) {
        const raw = isScalar(node) ? renderField(state, String(node.value), data) : "secrets"
        layers.push(missingLayer(restored(state, raw), `helm-secrets decrypts it, ${LEFT_OUT}`))
    }
    const set = setEntries(reading, "set", [
        ...itemsAt(entry, "setTemplate").map((node) => ({ node, template: true })),
        ...itemsAt(entry, "set").map((node) => ({ node, template: false }))
    ])
    const setString = setEntries(
        reading,
        "setString",
        itemsAt(entry, "setString").map((node) => ({ node, template: false }))
    )
    const files = set.settings.filter(({ parameter }) => parameter.file !== undefined)
    // Helm reads every --set-file after every --set and --set-string.
    layers.push(
        ...parametersLayer(
            reading,
            "set",
            set.settings.filter((each) => !files.includes(each))
        ),
        ...parametersLayer(reading, "setString", setString.settings),
        ...parametersLayer(reading, "set file", files),
        ...set.problems,
        ...setString.problems
    )
    return layers
}

/** What reading the layers of one release needs. */
interface Reading {
    state: State
    at: At
    /** The fields that the release pass renders with. */
    data: TemplateData
    handler: string
}

/** Reads one entry of `values` or `valuesTemplate`. Yields nothing for a missing file that `missingFileHandler` skips. */
function valuesEntry(
    reading: Reading,
    node: Node,
    label: string,
    template: boolean
): LayerSource[] {
    const { state, at, data } = reading
    if (isMap(node)) {
        const layer = objectLayer(label, state.file.fsPath, node, at)
        if (layer.kind !== "object") return [layer]
        // Helmfile renders a map under `valuesTemplate`. It passes a map under `values` as it stands.
        if (template) layer.data = renderedData(state, layer.data, data)
        const unread = unrenderedIn(state, JSON.stringify(layer.data))
        if (unread !== undefined) return [missingLayer(label, `holds ${described(unread)}`)]
        return [layer]
    }
    if (!isScalar(node) || typeof node.value !== "string") return []
    const raw = renderField(state, node.value, data)
    const unread = unrenderedIn(state, raw)
    if (unread !== undefined)
        return [missingLayer(restored(state, raw), `the path holds ${described(unread)}`)]
    if (/^[a-z0-9+]+:\/\//i.test(raw) || raw.includes("::"))
        return [missingLayer(raw, "a remote values file gets no lookup")]
    const fsPath = normalize(isAbsolute(raw) ? raw : join(state.dir, raw))
    if (!existsInWorkspace(fsPath, state.context)) {
        // Helmfile fails on a missing file under `Error` and skips it under `Warn`, `Info` or `Debug`.
        if (reading.handler !== "Error") return []
        return [{ kind: "file", label: raw, fsPath, raw }]
    }
    if (!isTemplated(raw)) return [{ kind: "file", label: raw, fsPath, raw }]
    const source = readWorkspaceText(fsPath, state.context) ?? ""
    const rendered = render(state, source, data)
    const first = rendered.unread[0]
    if (first !== undefined) return [missingLayer(raw, `holds ${described(first)}`)]
    if (rendered.text === source) return [{ kind: "file", label: raw, fsPath, raw }]
    return [
        {
            kind: "inline",
            label: raw,
            fsPath,
            text: rendered.text,
            offset: { lineDelta: 0, columnDelta: 0 }
        }
    ]
}

/** Renders each string of a `valuesTemplate` map with the fields of the release. */
function renderedData(state: State, value: unknown, data: TemplateData): unknown {
    if (typeof value === "string") return renderField(state, value, data)
    if (Array.isArray(value)) return value.map((item) => renderedData(state, item, data))
    if (isObject(value))
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, renderedData(state, item, data)])
        )
    return value
}

interface Setting {
    parameter: Parameter
    name: Node | undefined
}

/**
 * Reads the entries of `set` or `setString` as `setFlags` and `setStringFlags` of helmfile do.
 * An entry passes its `value`. Without one, a `set` entry passes its `file` through `--set-file`.
 * Otherwise it passes its `values` as a list. An entry with none of them passes nothing.
 * The release pass renders the entries of `setTemplate` alone.
 */
function setEntries(
    reading: Reading,
    key: "set" | "setString",
    entries: { node: Node; template: boolean }[]
): { settings: Setting[]; problems: LayerSource[] } {
    const { state } = reading
    const settings: Setting[] = []
    const problems: LayerSource[] = []
    for (const { node, template } of entries) {
        if (!isMap(node)) continue
        const field = (text: string) => (template ? renderField(state, text, reading.data) : text)
        const name = field(stringAt(node, "name") ?? "")
        const read = setValue(reading, key, node, field)
        const unread = unrenderedIn(state, [name, ...read.texts].join(""))
        if (unread !== undefined) {
            problems.push(
                missingLayer(`${key} ${restored(state, name)}`, `holds ${described(unread)}`)
            )
            continue
        }
        if (read.parameter === undefined) continue
        settings.push({ parameter: { name, ...read.parameter }, name: nodeAt(node, "name") })
    }
    return { settings, problems }
}

/** The value of one entry of `set` or `setString`, with each text that it reads. */
function setValue(
    reading: Reading,
    key: "set" | "setString",
    node: YAMLMap,
    field: (text: string) => string
): { parameter: Omit<Parameter, "name"> | undefined; texts: string[] } {
    const forceString = key === "setString"
    const value = field(stringAt(node, "value") ?? "")
    if (value !== "")
        return { parameter: { value, forceString, syntax: "verbatim" }, texts: [value] }
    // `setStringFlags` of helmfile has no branch for `file`.
    const file = key === "set" ? field(stringAt(node, "file") ?? "") : ""
    if (file !== "") {
        const fsPath = normalize(isAbsolute(file) ? file : join(reading.state.dir, file))
        return { parameter: { value: "", file: fsPath, syntax: "verbatim" }, texts: [file] }
    }
    const items = listItems(nodeAt(node, "values"), field)
    if (items.length === 0) return { parameter: undefined, texts: items }
    const list = `{${items.map(escapedItem).join(",")}}`
    return { parameter: { value: list, forceString, syntax: "raw" }, texts: items }
}

/**
 * The items under `values:` of a `set` entry.
 * Helmfile passes a string item as it stands and any other item as JSON, as `renderValsSecretsAny` does.
 */
function listItems(node: Node | undefined, field: (text: string) => string): string[] {
    if (!isSeq(node)) return []
    return node.items.map((item) =>
        isScalar(item) && typeof item.value === "string"
            ? field(item.value)
            : JSON.stringify((item as Node).toJSON())
    )
}

/**
 * Escapes one item of a list as `escapeValue` of helmfile does, for Helm to read it back as written.
 * Helmfile 1.8.0 leaves a backslash as it stands, which Helm then reads as an escape.
 */
function escapedItem(item: string): string {
    return item.replace(/[\\{},]/g, "\\$&")
}

/** Builds a parameters layer out of `settings`. Yields nothing for no settings. */
function parametersLayer(reading: Reading, label: string, settings: Setting[]): LayerSource[] {
    if (settings.length === 0) return []
    const sites = new Map<string, KeySite>()
    for (const { parameter, name } of settings)
        parameterSite(sites, parameter.name, name, reading.at)
    return [
        {
            kind: "parameters",
            label,
            fsPath: reading.state.file.fsPath,
            parameters: settings.map(({ parameter }) => parameter),
            sites
        }
    ]
}
