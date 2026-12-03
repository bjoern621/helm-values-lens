import { readdirSync, readFileSync } from "node:fs"
import { basename, join, posix } from "node:path"
import {
    type Document,
    isMap,
    isScalar,
    isSeq,
    Pair,
    parse,
    parsedText,
    resolvedIn,
    stringify,
    type Node,
    type YAMLMap,
    type YAMLSeq
} from "../yaml"
import {
    helmSourcesOf,
    missingCheckoutReason,
    withCacheHint,
    type ReleaseSpec,
    readRelease,
    sourceLine,
    sourcesOf,
    sourceTitle
} from "../argo"
import { isPlainMap } from "../coalesce"
import { type GitRevision, revisionProblem } from "../revision"
import { messageOf } from "../text"
import type { Position } from "../yamlPaths"
import type { SourceContext, SourceNote, SourceReader, WorkspaceFile } from "./types"
import { logBrokenDocuments, mapAt, mapDocuments, pushNote, scalarAt, stringAt } from "./yamlNodes"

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
    /** One note per generator or ApplicationSet that the reader leaves out, at its line. */
    skips: SourceNote[]
}

interface Span {
    start: Position
    end: Position
}

/** Thrown where a generator yields nothing that the reader could trust. */
class Skip extends Error {}

/** Thrown where a template expression holds something that the reader cannot evaluate. */
class Unevaluable extends Error {}

/** What a generator reads beyond the file. */
interface GeneratorContext extends Omit<SourceContext, "notes"> {
    /** Notes on what a generator leaves out while it still yields parameters. */
    notes: Set<string>
    /** Problems of the generator, for the log where it yields no Application to carry them. */
    problems: Set<string>
}

/** The problems that the Application of a parameter set carries, such as a git generator revision that differs from the checkout. */
const paramProblems = new WeakMap<Params, readonly string[]>()

function problemsOf(params: Params): readonly string[] {
    return paramProblems.get(params) ?? []
}

/** Gives `joined` the problems of each parameter set it joins. */
function withProblemsOf(joined: Params, ...parts: Params[]): Params {
    const problems = [...new Set(parts.flatMap(problemsOf))]
    if (problems.length > 0) paramProblems.set(joined, problems)
    return joined
}

const OUTSIDE_GENERATORS = ["scmProvider", "pullRequest", "plugin", "clusterDecisionResource"]

/** Fields of a rendered template that decide the chart and the layers. An expression that fails elsewhere, such as in a label, changes no value. */
const DECISIVE_FIELDS = ["metadata.name", "spec.source", "spec.sources", "spec.destination"]

/** Reads the Applications that the ApplicationSets of a file generate. Hands the skips to the notes of the context. */
export const readApplicationSets: SourceReader = (file, context) => {
    if (!file.text.includes("argoproj.io") || !/kind:\s*ApplicationSet\b/.test(file.text)) return []
    logBrokenDocuments(
        context.logs,
        file.fsPath,
        file.text,
        "goYamlV2",
        /kind:\s*ApplicationSet\b/,
        "the ApplicationSet"
    )
    const { releases, skips } = readApplicationSetsWithSkips(file, context)
    for (const skip of skips) pushNote(context.notes, skip)
    return releases
}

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
    const { documents, at } = parsedText(text, "goYamlV2")
    const spanOf = (node: Node | undefined): Span | undefined =>
        node?.range ? { start: at(node.range[0]), end: at(node.range[1]) } : undefined
    const skip = (span: Span, message: string) => reading.skips.push({ fsPath, ...span, message })
    for (const document of documents) {
        if (!isMap(document.contents)) continue
        const root = resolvedIn(document.contents, document.contents, "goYamlV2")
        if (scalarAt(root, "kind") !== "ApplicationSet") continue
        if (!String(scalarAt(root, "apiVersion") ?? "").startsWith("argoproj.io/")) continue
        const setName = String(scalarAt(mapAt(root, "metadata"), "name") ?? "")
        // An ApplicationSet without a name gets its notes at `kind`.
        const setSpan = spanOf(
            (mapAt(root, "metadata")?.get("name", true) ?? root.get("kind", true)) as Node
        ) ?? { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } }
        const spec = mapAt(root, "spec")
        const template = mapAt(spec, "template")
        // A kustomize patch of an ApplicationSet may carry its metadata or its generators alone.
        if (spec === undefined || template === undefined) continue
        const nameNode = mapAt(template, "metadata")?.get("name", true) as Node | undefined
        if (!isScalar(nameNode)) {
            skip(setSpan, `ApplicationSet ${setName} has no template.metadata.name`)
            continue
        }
        const patchNode = spec.get("templatePatch", true)
        const patch = isScalar(patchNode) ? String(patchNode.value ?? "") : undefined
        if (patchNode !== undefined && patch === undefined) {
            skip(setSpan, `ApplicationSet ${setName} sets a templatePatch that holds no text`)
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
        const paramSets: { params: Params; problems: readonly string[] }[] = []
        for (const [index, generator] of (isSeq(generators) ? generators.items : []).entries()) {
            const prefix = `ApplicationSet ${setName}, generator ${index}: `
            // A generator gets its notes at its kind, such as `git`.
            const generatorSpan =
                spanOf((isMap(generator) ? generator.items[0]?.key : generator) as Node) ?? setSpan
            const notes = new Set<string>()
            const problems = new Set<string>()
            let generated: Params[] = []
            try {
                generated = generate((generator as Node).toJSON(), mode, {
                    ...context,
                    notes,
                    problems
                })
            } catch (error) {
                if (!(error instanceof Skip)) throw error
                notes.add(error.message)
            }
            for (const params of generated) paramSets.push({ params, problems: problemsOf(params) })
            // Without an Application to carry it, a problem goes to the notes, since it may explain the empty generator.
            if (generated.length === 0) for (const problem of problems) notes.add(problem)
            for (const note of notes) skip(generatorSpan, prefix + note)
        }
        const set: TemplateSet = {
            name: setName,
            template,
            patch,
            mode,
            appLine: nameNode.range ? at(nameNode.range[0]).line : 0,
            at,
            skip: (message) => skip(setSpan, message)
        }
        const ids = new Set<string>()
        for (const { params, problems } of paramSets) {
            for (const release of generatedReleases(file, context, set, params, problems)) {
                if (ids.has(release.id)) {
                    skip(
                        setSpan,
                        `ApplicationSet ${setName} generates ${release.name} twice, the reader keeps the first`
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

/** The line of `template.metadata.name` in each ApplicationSet of a text, such as a chart template with its actions blanked out. */
export function templateNameLines(text: string): number[] {
    const { documents, at } = parsedText(text, "goYamlV2")
    const lines: number[] = []
    for (const document of documents) {
        if (!isMap(document.contents)) continue
        if (scalarAt(document.contents, "kind") !== "ApplicationSet") continue
        const template = mapAt(mapAt(document.contents, "spec"), "template")
        const name = mapAt(template, "metadata")?.get("name", true) as Node | undefined
        if (name?.range) lines.push(at(name.range[0]).line)
    }
    return lines
}

/** Renders the template with one parameter set and reads each of its Helm sources. Empty for an Application without one. */
/** What every Application of one ApplicationSet shares. */
interface TemplateSet {
    name: string
    template: YAMLMap
    /** The text of `templatePatch`, if the ApplicationSet sets one. */
    patch: string | undefined
    mode: Mode
    appLine: number
    at: (offset: number) => Position
    /** Notes an Application that the ApplicationSet leaves out, at its name. */
    skip: (message: string) => void
}

function generatedReleases(
    file: WorkspaceFile,
    context: SourceContext,
    set: TemplateSet,
    params: Params,
    problems: readonly string[]
): ReleaseSpec[] {
    const { mode, appLine, at } = set
    const failures: string[] = []
    let rendered = renderNode(set.template, params, mode, [], failures)
    if (set.patch !== undefined) {
        try {
            rendered = patchedTemplate(rendered, set.patch, params, mode, failures)
        } catch (error) {
            if (!(error instanceof Skip)) throw error
            const name = String(scalarAt(mapAt(rendered, "metadata"), "name") ?? "")
            set.skip(
                `ApplicationSet ${set.name} leaves out ${name}, as Argo CD does: ${error.message}`
            )
            return []
        }
    }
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
        namespace: stringAt(mapAt(spec, "destination"), "namespace")
    }
    // A patch that the reader cannot render may set any field.
    const decisive = failures.find(
        (failure) =>
            failure.startsWith("templatePatch") ||
            DECISIVE_FIELDS.some((field) => failure.startsWith(`template.${field}`))
    )
    if (decisive !== undefined)
        return [
            {
                ...base,
                releaseName: name,
                chart: { kind: "unresolved", reason: decisive },
                layers: [],
                ...(problems.length > 0 ? { problems: [...problems] } : {})
            }
        ]
    return helmSourcesOf(sources, context.checkoutOf).map((helmSource) => {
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
            layers: release.layers,
            ...withProblems([...unsaid(problems, release.problems), ...release.problems])
        }
    })
}

function withProblems(problems: string[]): { problems?: string[] } {
    return problems.length > 0 ? { problems } : {}
}

/**
 * Leaves out a git generator problem that a `targetRevision` problem of the release already says.
 * An ApplicationSet often names one revision for both.
 */
function unsaid(
    generatorProblems: readonly string[],
    releaseProblems: readonly string[]
): string[] {
    return generatorProblems.filter(
        (problem) =>
            !releaseProblems.some((said) =>
                said.endsWith(problem.replace(/^git generator revision/, "targetRevision"))
            )
    )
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

// Template patches

/**
 * Renders `templatePatch` with the parameters and merges it into the rendered template, as Argo CD applies it with a strategic merge patch.
 * Argo CD applies the patch under fasttemplate as well, although its docs ask for `goTemplate: true`.
 * A patch that the reader cannot render or apply adds a failure and leaves the template as it stands.
 * Throws a Skip where Argo CD fails the patch and leaves the Application out.
 */
function patchedTemplate(
    template: YAMLMap,
    patch: string,
    params: Params,
    mode: Mode,
    failures: string[]
): YAMLMap {
    let text: string
    try {
        text = render(patch, params, mode)
    } catch (error) {
        if (!(error instanceof Unevaluable)) throw error
        failures.push(`templatePatch: cannot evaluate the patch (${error.message})`)
        return template
    }
    const patchMap = parsedPatch(text)
    if (patchMap === undefined) return template
    try {
        return mergePatch(template, patchMap, false)
    } catch (error) {
        if (!(error instanceof Unevaluable)) throw error
        failures.push(`templatePatch: ${error.message}`)
        return template
    }
}

/** The map of each rendered patch, with aliases and `<<` keys resolved. */
const patchMaps = new WeakMap<Document.Parsed, YAMLMap | undefined>()

/**
 * The map of a rendered patch, or undefined for an empty patch.
 * Its nodes hold no ranges, since those point into the rendered text, which no file holds.
 */
function parsedPatch(text: string): YAMLMap | undefined {
    const { documents, at } = parsedText(text, "goYamlV2")
    if (documents.length === 0) return undefined
    if (documents.length > 1) throw new Skip("templatePatch holds more than one YAML document")
    const document = documents[0]!
    const error = document.errors[0]
    if (error !== undefined) {
        const { line, column } = at(error.pos[0])
        throw new Skip(
            `templatePatch does not parse as YAML (${error.message} at line ${line + 1}, column ${column + 1})`
        )
    }
    if (patchMaps.has(document)) return patchMaps.get(document)
    const root = document.contents
    let patchMap: YAMLMap | undefined
    if (root !== null && !isNull(root)) {
        if (!isMap(root)) throw new Skip("templatePatch holds no map")
        // The resolved map shares its nodes with the parse that other readers of the text get.
        patchMap = resolvedIn(root, root, "goYamlV2").clone() as YAMLMap
        dropRanges(patchMap)
    }
    patchMaps.set(document, patchMap)
    return patchMap
}

function dropRanges(node: unknown): void {
    if (isScalar(node) || isMap(node) || isSeq(node)) node.range = undefined
    if (isMap(node))
        for (const pair of node.items) {
            dropRanges(pair.key)
            dropRanges(pair.value)
        }
    if (isSeq(node)) for (const item of node.items) dropRanges(item)
}

/**
 * Merges a patch map into a map the way Kubernetes' strategic merge patch does for an Application.
 * Two maps merge key by key. A null deletes its key.
 * Every other value replaces the one before it, lists included.
 * `$patch: replace` and `$patch: delete` replace or empty the map that holds them.
 * Copies each map that changes. The template and the patch stay untouched.
 */
function mergePatch(original: YAMLMap, patch: YAMLMap, insideValuesObject: boolean): YAMLMap {
    const directive = patch.get("$patch")
    if (directive === "replace") return withoutDirectives(patch) as YAMLMap
    if (directive === "delete") return withItems(original, [])
    if (directive !== undefined)
        throw new Skip(`templatePatch sets $patch: ${String(directive)}, which Kubernetes refuses`)
    const items = [...original.items]
    for (const pair of patch.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : ""
        if (key.startsWith("$"))
            throw new Unevaluable(`the reader does not apply the directive ${key}`)
        const index = items.findIndex(
            (item) => isScalar(item.key) && String(item.key.value) === key
        )
        if (isNull(pair.value)) {
            if (index !== -1) items.splice(index, 1)
            continue
        }
        const before = index === -1 ? undefined : items[index]!.value
        if (
            insideValuesObject &&
            ((isMap(before) && isMap(pair.value)) || (isSeq(before) && isSeq(pair.value)))
        )
            // valuesObject holds raw JSON, for which the strategic merge patch finds no field to merge.
            throw new Skip(
                `templatePatch merges ${key} inside valuesObject, which Argo CD refuses with "unable to find api field in struct RawExtension"`
            )
        const value =
            isMap(before) && isMap(pair.value)
                ? mergePatch(before, pair.value, key === "valuesObject")
                : withoutDirectives(pair.value)
        if (index === -1 && value !== undefined) items.push(new Pair(pair.key, value))
        else if (value !== undefined) items[index] = new Pair(items[index]!.key, value)
        else if (index !== -1) items.splice(index, 1)
    }
    return withItems(original, items)
}

/** A patch value as Kubernetes adds it where the key is new: without null entries and `$patch` keys. A map with `$patch: delete` yields nothing. */
function withoutDirectives(node: unknown): unknown {
    if (isMap(node)) {
        if (node.get("$patch") === "delete") return undefined
        const items = node.items.flatMap((pair) => {
            const key = isScalar(pair.key) ? String(pair.key.value) : ""
            if (key === "$patch" || isNull(pair.value)) return []
            const value = withoutDirectives(pair.value)
            if (value === undefined) return []
            return [value === pair.value ? pair : new Pair(pair.key, value)]
        })
        return withItems(node, items)
    }
    if (isSeq(node)) {
        const items = node.items.flatMap((item) => {
            if (isNull(item)) return []
            const value = withoutDirectives(item)
            return value === undefined ? [] : [value]
        })
        return withItems(node, items)
    }
    return node
}

function isNull(node: unknown): boolean {
    return node === null || node === undefined || (isScalar(node) && node.value === null)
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
    if (isPlainMap(data))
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
    if (!isPlainMap(generator)) return generator
    return Object.fromEntries(
        Object.entries(generator).map(([kind, spec]) => {
            // Argo CD reads the selector before it renders the generator.
            if (kind === "selector") return [kind, spec]
            if (!isPlainMap(spec) || !isPlainMap(spec.values))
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

/**
 * The parameter sets of one generator that its `selector` matches.
 * Argo CD tests the selector against the parameters flattened to dotted keys, such as `metadata.labels.env`.
 * A generator without a selector keeps every set.
 */
function generate(generator: unknown, mode: Mode, context: GeneratorContext): Params[] {
    if (!isPlainMap(generator)) throw new Skip("the generator holds no map")
    const paramSets = generatedParams(generator, mode, context)
    if (!isPlainMap(generator.selector)) return paramSets
    const matches = labelMatcher(generator.selector)
    return paramSets.filter((params) => matches(flatParams(params)))
}

/**
 * Flattens parameters the way Argo CD does before it applies a generator selector.
 * Nested maps and lists join their keys with dots, list items by index.
 * A typed list stays one value, such as `[apps web]` for `path.segments`, since Argo CD's flatten step descends into untyped lists alone.
 * Each value gets written as Go's `%v` writes it.
 * An empty map or list leaves no key.
 */
function flatParams(params: Params): Record<string, string> {
    const flat: Record<string, string> = {}
    const visit = (value: unknown, key: string): void => {
        if (Array.isArray(value) && !typedLists.has(value))
            value.forEach((item, index) => visit(item, `${key}.${index}`))
        else if (isPlainMap(value))
            for (const [name, item] of Object.entries(value)) visit(item, `${key}.${name}`)
        else flat[key] = goText(value)
    }
    for (const [name, value] of Object.entries(params)) visit(value, name)
    return flat
}

/**
 * The lists that Argo CD builds as a typed Go slice, such as the `[]string` of `path.segments` or the `[]map[string]any` of a `clusters` flat list.
 * A list from the YAML of an element or a file stays untyped (`[]any`).
 */
const typedLists = new WeakSet<unknown[]>()

function typedList<T>(items: T[]): T[] {
    typedLists.add(items)
    return items
}

/** Writes a value as Go's `%v` writes it: `[apps web]` for a list, `map[a:1 b:2]` with sorted keys for a map. */
function goText(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(goText).join(" ")}]`
    if (isPlainMap(value))
        return `map[${Object.keys(value)
            .sort()
            .map((key) => `${key}:${goText(value[key])}`)
            .join(" ")}]`
    return value === null || value === undefined ? "<nil>" : String(value)
}

function generatedParams(
    generator: Record<string, unknown>,
    mode: Mode,
    context: GeneratorContext
): Params[] {
    if (isPlainMap(generator.template) && !isEmptyTemplate(generator.template))
        throw new Skip("the reader does not apply a template set on the generator")
    const kind = Object.keys(generator).find((key) => key !== "selector" && key !== "template")
    const spec = kind === undefined ? undefined : generator[kind]
    if (kind === undefined || !isPlainMap(spec)) throw new Skip("the generator names no kind")
    if (OUTSIDE_GENERATORS.includes(kind))
        throw new Skip(`the ${kind} generator reads state outside the workspace`)
    if (isPlainMap(spec.template) && !isEmptyTemplate(spec.template))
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
    if (isPlainMap(data)) return Object.values(data).every(isEmptyTemplate)
    return false
}

function listParams(spec: Record<string, unknown>, mode: Mode): Params[] {
    const elements = Array.isArray(spec.elements) ? [...spec.elements] : []
    if (typeof spec.elementsYaml === "string") {
        let parsed: unknown
        try {
            parsed = parse(spec.elementsYaml, "goYamlV2")
        } catch (error) {
            throw new Skip(`elementsYaml does not parse: ${messageOf(error)}`)
        }
        if (!Array.isArray(parsed)) throw new Skip("elementsYaml holds no list")
        elements.push(...parsed)
    }
    return elements.map((element) => {
        if (!isPlainMap(element)) throw new Skip("a list element holds no map")
        return mode.goTemplate ? element : flatten(element)
    })
}

function gitParams(spec: Record<string, unknown>, mode: Mode, context: GeneratorContext): Params[] {
    const repoURL = String(spec.repoURL ?? "")
    const revision = typeof spec.revision === "string" ? spec.revision : ""
    const gitRevision: GitRevision = { tool: "argo", revision }
    const checkout = context.checkoutOf(repoURL, gitRevision)
    if (checkout === undefined)
        throw new Skip(missingCheckoutReason(context.checkoutOf, repoURL, gitRevision))
    // Argo CD lists the directories and files of the revision that the generator names, so a checkout on another revision yields other Applications.
    const head = context.checkoutOf.headOf?.(checkout)
    const problem =
        context.checkoutOf.fetchFailure?.(repoURL, gitRevision) ??
        (head === undefined
            ? undefined
            : withCacheHint(
                  context.checkoutOf,
                  revisionProblem(revision, head, basename(checkout), "", "git generator revision")
              ))
    if (problem !== undefined) context.problems.add(problem)
    const prefix = typeof spec.pathParamPrefix === "string" ? spec.pathParamPrefix : ""
    const values = isPlainMap(spec.values) ? spec.values : {}
    const withValues = (params: Params): Params => {
        const appended = appendValues(params, values, mode)
        if (problem !== undefined) paramProblems.set(appended, [problem])
        return appended
    }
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
        const path = { path: dir, ...fields, segments: typedList(segments) }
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
        data = parse(readFileSync(join(checkout, file), "utf8"), "goYamlV2")
    } catch (error) {
        throw new Skip(`${file} does not parse: ${messageOf(error)}`)
    }
    const items = Array.isArray(data) ? data : [data]
    return items.map((item) => {
        if (!isPlainMap(item)) throw new Skip(`${file} holds no map`)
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
    const selector = isPlainMap(spec.selector) ? spec.selector : {}
    const selected = labelMatcher(selector)
    const matches = (labels: Record<string, string>) =>
        labels[SECRET_TYPE_LABEL] === "cluster" && selected(labels)
    const byName = new Map<string, ClusterSecret>()
    for (const secret of clusterSecrets(context.files))
        if (matches(secret.labels)) byName.set(secret.data.name ?? "", secret)
    const clusters = [...byName.values()].sort((a, b) =>
        compareText(a.data.name ?? "", b.data.name ?? "")
    )
    const values = isPlainMap(spec.values) ? spec.values : {}
    const paramSets = clusters.map((secret) =>
        appendValues(secretParams(secret, mode), values, mode)
    )
    const selects =
        Object.keys(isPlainMap(selector.matchLabels) ? selector.matchLabels : {}).length > 0 ||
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
    return spec.flatList === true ? [{ clusters: typedList(paramSets) }] : paramSets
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
        for (const root of mapDocuments(file.text, "yaml12").roots) {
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
 * Turns a Kubernetes label selector into a test on a set of labels, such as those of a Secret or the flattened parameters of a generator.
 * An operator other than `In`, `NotIn`, `Exists` and `DoesNotExist` fails, as Kubernetes fails it.
 */
function labelMatcher(
    selector: Record<string, unknown>
): (labels: Record<string, string>) => boolean {
    const tests: ((labels: Record<string, string>) => boolean)[] = []
    const matchLabels = isPlainMap(selector.matchLabels) ? selector.matchLabels : {}
    for (const [key, value] of Object.entries(matchLabels))
        tests.push((labels) => labels[key] === String(value))
    const expressions = Array.isArray(selector.matchExpressions) ? selector.matchExpressions : []
    for (const expression of expressions) {
        if (!isPlainMap(expression) || typeof expression.key !== "string")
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
    const parts = Object.entries(isPlainMap(selector.matchLabels) ? selector.matchLabels : {}).map(
        ([key, value]) => `${key}=${String(value)}`
    )
    for (const expression of Array.isArray(selector.matchExpressions)
        ? selector.matchExpressions
        : []) {
        if (!isPlainMap(expression)) continue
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

/**
 * Takes the first child's parameters into the second child and joins each pair, as `GenerateParams` in
 * `applicationset/generators/matrix.go` of Argo CD does.
 * Under `goTemplate`, a value of the first child wins over the second.
 */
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
            result.push(
                withProblemsOf(
                    mode.goTemplate ? deepMerge(second, first) : combinedFlat(first, second),
                    first,
                    second
                )
            )
    }
    return result
}

/** Joins two flat parameter sets as `CombineStringMaps` of Argo CD does, which fails the matrix on a key that the two sets give different values. */
function combinedFlat(first: Params, second: Params): Params {
    for (const [key, value] of Object.entries(second))
        if (Object.hasOwn(first, key) && String(first[key]) !== String(value))
            throw new Skip(
                `Argo CD fails the matrix generator, since both generators set ${key}: ${String(first[key])} and ${String(value)}`
            )
    return { ...first, ...second }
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
            return withProblemsOf(
                mode.goTemplate ? deepMerge(params, override) : { ...params, ...override },
                params,
                override
            )
        })
    }
    return base
}

// Paths and globs

function globs(entries: unknown[]): { include: string[][]; exclude: string[][] } {
    const include: string[][] = []
    const exclude: string[][] = []
    for (const entry of entries) {
        if (!isPlainMap(entry) || typeof entry.path !== "string") continue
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
        else if (isPlainMap(value))
            for (const [child, item] of Object.entries(value))
                visit(item, key === "" ? child : `${key}.${child}`)
        else params[key] = value === null ? "<nil>" : String(value)
    }
    visit(data, "")
    return params
}

/** Merges `override` into `base` as `mergo.Merge` with `mergo.WithOverride` does in `applicationset/generators/merge.go` of Argo CD. */
function deepMerge(base: Params, override: Params): Params {
    const merged: Params = { ...base }
    for (const [key, value] of Object.entries(override)) {
        const current = merged[key]
        merged[key] = isPlainMap(current) && isPlainMap(value) ? deepMerge(current, value) : value
    }
    return merged
}

function lookupDotted(params: Params, key: string): unknown {
    let value: unknown = params
    for (const segment of key.split(".")) {
        if (!isPlainMap(value) || !Object.hasOwn(value, segment)) return undefined
        value = value[segment]
    }
    return value
}

// Go templates

/**
 * Renders the subset of Go's text/template that ApplicationSets use:
 * field chains (`.path.basename`), variables, literals, pipelines, parentheses, `if`, `range`, `with` and a set of Sprig functions.
 * A missing last key of a field chain prints `<no value>`. It throws under `missingKeyError`, as `missingkey=error` fails in Argo CD.
 * A missing key inside the chain, such as `a` of `.a.b`, throws either way, as Go does.
 */
function renderGoTemplate(text: string, params: Params, missingKeyError: boolean): string {
    const output: string[] = []
    execute(parsedTemplate(text), { dot: params, vars: [["$", params]], missingKeyError }, output)
    return output.join("")
}

const parsedTemplates = new Map<string, TemplateNode[]>()

/** Parses a template once per text, since each pass renders the same scalars again. */
function parsedTemplate(text: string): TemplateNode[] {
    let nodes = parsedTemplates.get(text)
    if (nodes === undefined) {
        nodes = parseTemplate(text)
        if (parsedTemplates.size >= 1000) parsedTemplates.clear()
        parsedTemplates.set(text, nodes)
    }
    return nodes
}

type TemplateNode =
    | { kind: "text"; text: string }
    | { kind: "action"; pipe: Pipe }
    | { kind: "if" | "with" | "range"; pipe: Pipe; body: TemplateNode[]; else: TemplateNode[] }

interface Pipe {
    /** The variables that `$x :=` or `$k, $v :=` declare, or that `$x =` sets. */
    variables: string[]
    assigns: boolean
    commands: Operand[][]
}

type Operand =
    | { kind: "field"; path: string[] }
    | { kind: "variable"; name: string; path: string[] }
    | { kind: "literal"; value: string | number | boolean | null }
    | { kind: "function"; name: string }
    | { kind: "group"; pipe: Pipe; path: string[] }

interface Scope {
    dot: unknown
    /** The variables in scope, innermost last. `$` holds the parameters. */
    vars: [string, unknown][]
    missingKeyError: boolean
}

type Segment = { kind: "text"; text: string } | { kind: "action"; source: string }

/** Splits a template into its text and its actions, with the blanks that `{{-` and `-}}` trim taken out. */
function segments(text: string): Segment[] {
    const parts: Segment[] = []
    let index = 0
    for (;;) {
        const open = text.indexOf("{{", index)
        if (open === -1) {
            parts.push({ kind: "text", text: text.slice(index) })
            return parts
        }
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
        parts.push({ kind: "text", text: literal })
        parts.push({ kind: "action", source: text.slice(start, end).trim() })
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

/** Keywords of text/template that the reader does not run. */
const UNSUPPORTED_KEYWORDS = ["define", "template", "block", "break", "continue"]

function parseTemplate(text: string): TemplateNode[] {
    const parts = segments(text)
    let index = 0
    type List = { nodes: TemplateNode[]; end: "end" | "else" | "eof"; elseRest: string }
    const parseList = (): List => {
        const nodes: TemplateNode[] = []
        while (index < parts.length) {
            const part = parts[index++]!
            if (part.kind === "text") {
                if (part.text !== "") nodes.push(part)
                continue
            }
            if (/^\/\*[\s\S]*\*\/$/.test(part.source)) continue
            const [, word = "", rest = ""] =
                /^([a-z]+)(?![\w.])\s*([\s\S]*)$/.exec(part.source) ?? []
            if (word === "end") return { nodes, end: "end", elseRest: "" }
            if (word === "else") return { nodes, end: "else", elseRest: rest }
            if (word === "if" || word === "with" || word === "range")
                nodes.push(parseBlock(word, rest))
            else if (UNSUPPORTED_KEYWORDS.includes(word))
                throw new Unevaluable(`the reader does not run ${word}`)
            else nodes.push({ kind: "action", pipe: parsePipe(part.source) })
        }
        return { nodes, end: "eof", elseRest: "" }
    }
    const parseBlock = (word: "if" | "with" | "range", source: string): TemplateNode => {
        const pipe = parsePipe(source)
        const body = parseList()
        if (body.end === "eof") throw new Unevaluable(`${word} misses its end`)
        let otherwise: TemplateNode[] = []
        if (body.end === "else") {
            // `else if` and `else with` open a block that shares the end of this one.
            const [, chained, rest = ""] =
                /^(if|with)(?![\w.])\s*([\s\S]*)$/.exec(body.elseRest) ?? []
            if (chained === "if" || chained === "with") otherwise = [parseBlock(chained, rest)]
            else if (body.elseRest !== "")
                throw new Unevaluable(`the reader does not run else ${body.elseRest}`)
            else {
                const after = parseList()
                if (after.end !== "end") throw new Unevaluable(`${word} misses its end`)
                otherwise = after.nodes
            }
        }
        return { kind: word, pipe, body: body.nodes, else: otherwise }
    }
    const list = parseList()
    if (list.end !== "eof") throw new Unevaluable(`an ${list.end} without a block`)
    return list.nodes
}

type Token =
    | { kind: "field"; path: string[]; joined: boolean }
    | { kind: "variable"; name: string; path: string[] }
    | { kind: "literal"; value: string | number | boolean | null }
    | { kind: "name"; name: string }
    | { kind: "punct"; text: "|" | "(" | ")" | ":=" | "=" | "," }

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
        if ((match = /^(:=|[|(),=])/.exec(rest)) !== null) {
            tokens.push({ kind: "punct", text: match[0] as ":=" })
        } else if ((match = /^"(?:[^"\\]|\\.)*"/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: JSON.parse(match[0]) as string })
        } else if ((match = /^`[^`]*`/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: match[0].slice(1, -1) })
        } else if ((match = /^-?\d+(?:\.\d+)?(?![\w.])/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: Number(match[0]) })
        } else if ((match = /^\$(\w*)((?:\.[A-Za-z_]\w*)*)/.exec(rest)) !== null) {
            const path = match[2] === "" ? [] : match[2]!.slice(1).split(".")
            tokens.push({ kind: "variable", name: `$${match[1]}`, path })
        } else if ((match = /^(?:\.[A-Za-z_]\w*)+|^\./.exec(rest)) !== null) {
            const path = match[0] === "." ? [] : match[0].slice(1).split(".")
            // A chain right after `)` reads a field of the group: `(index .a 0).name`.
            tokens.push({ kind: "field", path, joined: index > 0 && source[index - 1] === ")" })
        } else if ((match = /^[A-Za-z_]\w*/.exec(rest)) !== null) {
            const name = match[0]
            if (name === "true" || name === "false")
                tokens.push({ kind: "literal", value: name === "true" })
            else if (name === "nil") tokens.push({ kind: "literal", value: null })
            else tokens.push({ kind: "name", name })
        } else {
            throw new Unevaluable(
                `the reader does not take ${JSON.stringify(rest[0])} in an action`
            )
        }
        index += match[0].length
    }
    return tokens
}

function parsePipe(source: string): Pipe {
    const tokens = tokenize(source)
    let index = 0
    const variables: string[] = []
    let assigns = false
    const declaration = tokens.findIndex(
        (token) => token.kind === "punct" && (token.text === ":=" || token.text === "=")
    )
    if (declaration !== -1) {
        for (const token of tokens.slice(0, declaration)) {
            if (token.kind === "variable" && token.path.length === 0) variables.push(token.name)
            else if (!(token.kind === "punct" && token.text === ",")) {
                variables.length = 0
                break
            }
        }
        if (variables.length > 0) {
            assigns = (tokens[declaration] as { text: string }).text === "="
            index = declaration + 1
        }
    }
    const pipe = (): Pipe => {
        const commands: Operand[][] = [[]]
        while (index < tokens.length) {
            const token = tokens[index]!
            if (token.kind === "punct" && token.text === ")") break
            index++
            const command = commands[commands.length - 1]!
            if (token.kind === "punct" && token.text === "|") commands.push([])
            else if (token.kind === "punct" && token.text === "(") {
                const inner = pipe()
                if (tokens[index]?.kind !== "punct") throw new Unevaluable("a ( misses its )")
                index++
                const next = tokens[index]
                const path = next?.kind === "field" && next.joined ? next.path : []
                if (path.length > 0) index++
                command.push({ kind: "group", pipe: inner, path })
            } else if (token.kind === "punct")
                throw new Unevaluable(`the reader does not take ${token.text} here`)
            else if (token.kind === "name") command.push({ kind: "function", name: token.name })
            else if (token.kind === "field") command.push({ kind: "field", path: token.path })
            else command.push(token)
        }
        if (commands.some((command) => command.length === 0))
            throw new Unevaluable("an empty command")
        return { variables: [], assigns: false, commands }
    }
    const result = pipe()
    if (index < tokens.length) throw new Unevaluable("a ) without its (")
    return { ...result, variables, assigns }
}

function execute(nodes: readonly TemplateNode[], scope: Scope, output: string[]): void {
    for (const node of nodes) {
        if (node.kind === "text") output.push(node.text)
        else if (node.kind === "action") {
            const value = evaluatePipe(node.pipe, scope)
            if (node.pipe.variables.length === 0) output.push(printed(value))
            else bind(node.pipe, [value], scope)
        } else if (node.kind === "range") executeRange(node, scope, output)
        else {
            const depth = scope.vars.length
            const value = evaluatePipe(node.pipe, scope)
            bind(node.pipe, [value], scope)
            const dot = node.kind === "with" ? value : scope.dot
            if (truthy(value)) execute(node.body, { ...scope, dot }, output)
            else execute(node.else, scope, output)
            scope.vars.length = depth
        }
    }
}

function executeRange(
    node: { pipe: Pipe; body: TemplateNode[]; else: TemplateNode[] },
    scope: Scope,
    output: string[]
): void {
    const value = evaluatePipe({ ...node.pipe, variables: [] }, scope)
    let entries: [unknown, unknown][]
    if (Array.isArray(value)) entries = value.map((item, index) => [index, item])
    else if (isPlainMap(value))
        entries = Object.keys(value)
            .sort(compareText)
            .map((key) => [key, value[key]])
    else if (typeof value === "number" && Number.isInteger(value))
        entries = Array.from({ length: Math.max(value, 0) }, (_, index) => [index, index])
    // Go ranges over a missing value zero times.
    else if (value === undefined || value === null) entries = []
    else throw new Unevaluable(`range cannot iterate over ${printedType(value)}`)
    if (entries.length === 0) {
        execute(node.else, scope, output)
        return
    }
    for (const [key, item] of entries) {
        const depth = scope.vars.length
        const values = node.pipe.variables.length === 2 ? [key, item] : [item]
        bind({ ...node.pipe, assigns: false }, values, scope)
        execute(node.body, { ...scope, dot: item }, output)
        scope.vars.length = depth
    }
}

/** Declares or sets the variables of a pipe. */
function bind(pipe: Pipe, values: unknown[], scope: Scope): void {
    pipe.variables.forEach((name, position) => {
        const value = values[position]
        if (!pipe.assigns) {
            scope.vars.push([name, value])
            return
        }
        const slot = variable(scope, name)
        if (slot === undefined) throw new Unevaluable(`${name} is not declared`)
        slot[1] = value
    })
}

/** The innermost variable of that name. */
function variable(scope: Scope, name: string): [string, unknown] | undefined {
    for (let index = scope.vars.length - 1; index >= 0; index--)
        if (scope.vars[index]![0] === name) return scope.vars[index]
    return undefined
}

function evaluatePipe(pipe: Pipe, scope: Scope): unknown {
    let value: unknown
    pipe.commands.forEach((command, position) => {
        const [head, ...rest] = command
        const piped = position === 0 ? [] : [() => value]
        if (head!.kind === "function") {
            const args = [...rest.map((operand) => () => evaluateOperand(operand, scope)), ...piped]
            value = callFunction(head!.name, args)
            return
        }
        if (rest.length > 0 || piped.length > 0)
            throw new Unevaluable("an action passes arguments to a value")
        value = evaluateOperand(head!, scope)
    })
    return value
}

function evaluateOperand(operand: Operand, scope: Scope): unknown {
    switch (operand.kind) {
        case "literal":
            return operand.value
        case "field":
            return fieldOf(scope.dot, operand.path, scope.missingKeyError)
        case "variable": {
            const slot = variable(scope, operand.name)
            if (slot === undefined) throw new Unevaluable(`${operand.name} is not declared`)
            return fieldOf(slot[1], operand.path, scope.missingKeyError)
        }
        case "group":
            return fieldOf(evaluatePipe(operand.pipe, scope), operand.path, scope.missingKeyError)
        case "function":
            return callFunction(operand.name, [])
    }
}

function fieldOf(value: unknown, path: readonly string[], missingKeyError: boolean): unknown {
    path.forEach((segment, index) => {
        if (!isPlainMap(value)) throw new Unevaluable("a key is missing")
        if (Object.hasOwn(value, segment)) value = value[segment]
        else if (missingKeyError || index < path.length - 1)
            throw new Unevaluable("a key is missing")
        else value = undefined
    })
    return value
}

/** Whether `if` and `with` take the branch: Go skips false, 0, "", a missing value and an empty list or map. */
function truthy(value: unknown): boolean {
    return !isEmpty(value)
}

/** Calls a function of text/template or Sprig. Each argument comes as a thunk, since `and` and `or` stop at the first value that decides. */
function callFunction(name: string, thunks: (() => unknown)[]): unknown {
    if (name === "and" || name === "or") {
        let value: unknown
        for (const thunk of thunks) {
            value = thunk()
            if (truthy(value) !== (name === "and")) return value
        }
        return value
    }
    const args = thunks.map((thunk) => thunk())
    // Go refuses a missing value as the argument of a function that takes a string.
    const text = (value: unknown): string => {
        if (value === undefined || value === null) throw new Unevaluable("a key is missing")
        return printed(value)
    }
    const number = (value: unknown): number => {
        if (typeof value !== "number") throw new Unevaluable(`${name} takes numbers`)
        return value
    }
    switch (name) {
        case "index": {
            let [value, ...keys] = args
            for (const key of keys) {
                if (Array.isArray(value) && typeof key === "number") {
                    if (key < 0 || key >= value.length)
                        throw new Unevaluable(`index ${key} lies outside a list of ${value.length}`)
                    value = value[key]
                } else if (isPlainMap(value) && typeof key === "string") {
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
        case "empty":
            return isEmpty(args[0])
        case "coalesce":
            return args.find((value) => !isEmpty(value))
        case "ternary":
            return truthy(args[2]) ? args[0] : args[1]
        case "not":
            return !truthy(args[0])
        case "eq":
            return args.slice(1).some((value) => equal(args[0], value))
        case "ne":
            return !equal(args[0], args[1])
        case "lt":
        case "le":
        case "gt":
        case "ge":
            return compare(name, args[0], args[1])
        case "len": {
            const [value] = args
            if (typeof value === "string") return Buffer.byteLength(value)
            if (Array.isArray(value)) return value.length
            if (isPlainMap(value)) return Object.keys(value).length
            throw new Unevaluable(`len of ${printedType(value)}`)
        }
        case "list":
            return args
        case "dict": {
            const map: Record<string, unknown> = {}
            for (let index = 0; index < args.length; index += 2)
                map[text(args[index])] = args[index + 1] ?? ""
            return map
        }
        case "hasKey":
            return isPlainMap(args[0]) && Object.hasOwn(args[0], text(args[1]))
        case "print":
            return args
                .map((value, index) =>
                    index > 0 && typeof value !== "string" && typeof args[index - 1] !== "string"
                        ? ` ${printed(value)}`
                        : printed(value)
                )
                .join("")
        case "printf":
            return formatted(text(args[0]), args.slice(1))
        case "toString":
            return printed(args[0])
        case "quote":
            return args
                .filter((value) => value !== undefined && value !== null)
                .map((value) => JSON.stringify(printed(value)))
                .join(" ")
        case "squote":
            return args
                .filter((value) => value !== undefined && value !== null)
                .map((value) => `'${printed(value)}'`)
                .join(" ")
        case "toJson":
            return goJson(args[0])
        case "toYaml":
            return args[0] === undefined || args[0] === null
                ? "null"
                : stringify(args[0], "goYamlV2", { sortMapEntries: true }).replace(/\n$/, "")
        case "indent":
            return indented(number(args[0]), text(args[1]))
        case "nindent":
            return "\n" + indented(number(args[0]), text(args[1]))
        case "join":
            if (!Array.isArray(args[1])) throw new Unevaluable("join takes a list")
            return args[1].map(printed).join(text(args[0]))
        case "contains":
            return text(args[1]).includes(text(args[0]))
        case "hasPrefix":
            return text(args[1]).startsWith(text(args[0]))
        case "hasSuffix":
            return text(args[1]).endsWith(text(args[0]))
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

/** Compares as Go's `eq` does: a missing value equals nothing but another missing value. */
function equal(a: unknown, b: unknown): boolean {
    if (a === undefined || a === null || b === undefined || b === null)
        return (a ?? undefined) === (b ?? undefined)
    if (typeof a === "object" || typeof b === "object")
        throw new Unevaluable("eq cannot compare a list or a map")
    return a === b
}

function compare(name: "lt" | "le" | "gt" | "ge", a: unknown, b: unknown): boolean {
    if (!(typeof a === typeof b && (typeof a === "number" || typeof a === "string")))
        throw new Unevaluable(`${name} compares two numbers or two texts`)
    const order = (a as number | string) < (b as number | string) ? -1 : a === b ? 0 : 1
    return { lt: order < 0, le: order <= 0, gt: order > 0, ge: order >= 0 }[name]
}

/** Sprig's `indent`: puts `width` blanks before each line. */
function indented(width: number, text: string): string {
    const pad = " ".repeat(width)
    return pad + text.replaceAll("\n", "\n" + pad)
}

/** Formats as Go's `fmt.Sprintf` does for `%s`, `%d`, `%v`, `%q` and `%%`. */
function formatted(format: string, args: unknown[]): string {
    let next = 0
    return format.replace(/%([%sdvq])/g, (_, verb: string) => {
        if (verb === "%") return "%"
        if (next >= args.length) return `%!${verb}(MISSING)`
        const value = args[next++]
        return verb === "q" ? JSON.stringify(printed(value)) : printed(value)
    })
}

/** Writes JSON as Go's `encoding/json` does: map keys in order, `<`, `>` and `&` escaped. */
function goJson(value: unknown): string {
    const sorted = (data: unknown): unknown =>
        Array.isArray(data)
            ? data.map(sorted)
            : isPlainMap(data)
              ? Object.fromEntries(
                    Object.keys(data)
                        .sort(compareText)
                        .map((key) => [key, sorted(data[key])])
                )
              : data
    return (JSON.stringify(sorted(value ?? null)) ?? "null")
        .replaceAll("<", "\\u003c")
        .replaceAll(">", "\\u003e")
        .replaceAll("&", "\\u0026")
}

function isEmpty(value: unknown): boolean {
    if (value === undefined || value === null || value === "" || value === 0 || value === false)
        return true
    if (Array.isArray(value)) return value.length === 0
    if (isPlainMap(value)) return Object.keys(value).length === 0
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
    if (isPlainMap(value)) return "a map"
    return value === undefined || value === null ? "a missing value" : typeof value
}
