import { existsSync, readFileSync, statSync } from "node:fs"
import {
    type Dialect,
    isAlias,
    isMap,
    isScalar,
    isSeq,
    LineCounter,
    type Node,
    Pair,
    parseAllDocuments,
    type Scalar,
    visit,
    YAMLMap,
    YAMLSeq
} from "../yaml"
import type { LayerSource } from "../argo"
import { settingPath } from "../strvals"
import { collectSites, type KeySite, type Offset, pathKey, type Position } from "../yamlPaths"
import type { SourceContext, SourceNote, WorkspaceFile } from "./types"
import { sameFile } from "../paths"

/** Turns a character offset of a parsed text into a zero-based line and column. */
export type At = (offset: number) => Position

/**
 * The parses that `mapDocuments` keeps, by text, oldest first.
 * Discovery runs after each pause in typing and reads each file again, while most texts stay the same.
 */
const parsedTexts = new Map<string, MapDocuments>()

interface MapDocuments {
    roots: YAMLMap[]
    at: At
    /** The documents that `roots` leaves out for a YAML error, each with the span and the message of its first error. */
    broken: { source: string; start: Position; end: Position; message: string }[]
}

/** How many parsed texts `mapDocuments` keeps before it drops the oldest. */
const PARSED_TEXTS_MAX_COUNT = 1000

/**
 * The documents of a YAML text whose top level holds a map, with aliases and `<<` keys resolved.
 * Documents with errors get skipped.
 * `dialect` names the parser that the tool reads the text with.
 * The nodes come from a cache shared by every caller, which must not change them.
 */
export function mapDocuments(text: string, dialect: Dialect): MapDocuments {
    const key = `${dialect}\u0000${text}`
    const cached = parsedTexts.get(key)
    if (cached !== undefined) {
        parsedTexts.delete(key)
        parsedTexts.set(key, cached)
        return cached
    }
    const parsed = parsedMapDocuments(text, dialect)
    parsedTexts.set(key, parsed)
    if (parsedTexts.size > PARSED_TEXTS_MAX_COUNT)
        parsedTexts.delete(parsedTexts.keys().next().value!)
    return parsed
}

function parsedMapDocuments(text: string, dialect: Dialect): MapDocuments {
    const lineCounter = new LineCounter()
    const at: At = (offset) => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
    const roots: YAMLMap[] = []
    const broken: MapDocuments["broken"] = []
    const options = { lineCounter, prettyErrors: false }
    for (const document of parseAllDocuments(text, dialect, options)) {
        if (!("contents" in document)) continue
        const error = document.errors[0]
        if (error !== undefined) {
            const [from, to] = document.range
            broken.push({
                source: text.slice(from, to),
                start: at(error.pos[0]),
                end: at(Math.max(error.pos[1], error.pos[0])),
                message: error.message
            })
        } else if (isMap(document.contents))
            roots.push(resolvedIn(document.contents, document.contents))
    }
    return { roots, at, broken }
}

/** Logs each document of `text` that holds a YAML error and matches `pattern`, at the error. */
export function logBrokenDocuments(
    logs: SourceNote[] | undefined,
    fsPath: string,
    text: string,
    dialect: Dialect,
    pattern: RegExp,
    what: string
): void {
    for (const { source, start, end, message } of mapDocuments(text, dialect).broken)
        if (pattern.test(source))
            logs?.push({ fsPath, start, end, message: `${what} holds a YAML error: ${message}` })
}

export function mapAt(map: YAMLMap | undefined, key: string): YAMLMap | undefined {
    const value = map?.get(key, true)
    return isMap(value) ? value : undefined
}

/** `node` with its aliases and `<<` keys resolved against the document `root`. */
export function resolvedIn<T extends Node>(node: T, root: YAMLMap): T {
    return resolved(node, root, new Set()) as T
}

/**
 * Replaces each alias with the node that its anchor marks and resolves each `<<` key, as go-yaml does for helmfile, Argo CD, Flux and kustomize.
 * A key of a map wins over a merged one.
 * An earlier map of `<<: [*a, *b]` wins over a later one.
 * A changed node comes as a fresh copy, since the cached nodes must stay as they are.
 * An alias inside the node that its own anchor marks stays an alias.
 */
function resolved(node: Node, root: YAMLMap, open: Set<Node>): Node {
    if (isAlias(node)) {
        const target = anchored(root, node.source, node.range?.[0] ?? 0)
        if (target === undefined || open.has(target)) return node
        return resolved(target, root, open)
    }
    if (!isMap(node) && !isSeq(node)) return node
    open.add(node)
    const copy = isMap(node) ? resolvedMap(node, root, open) : resolvedSeq(node, root, open)
    open.delete(node)
    return copy
}

function resolvedMap(map: YAMLMap, root: YAMLMap, open: Set<Node>): YAMLMap {
    const pairs: Pair[] = []
    const add = (pair: Pair) => {
        if (!pairs.some((each) => keyOf(each) === keyOf(pair))) pairs.push(pair)
    }
    for (const pair of map.items) {
        if (isMergePair(pair)) continue
        const value = pair.value as Node | null
        const copy = value === null ? value : resolved(value, root, open)
        add(copy === value ? pair : new Pair(pair.key, copy))
    }
    for (const pair of map.items) {
        if (!isMergePair(pair)) continue
        const value = pair.value as Node | null
        const merged = isSeq(value) ? (value.items as Node[]) : value === null ? [] : [value]
        for (const node of merged) {
            const source = resolved(node, root, open)
            if (isMap(source)) source.items.forEach(add)
        }
    }
    if (
        pairs.length === map.items.length &&
        pairs.every((pair, index) => pair === map.items[index])
    )
        return map
    const result = new YAMLMap()
    result.items = pairs
    result.range = map.range
    return result
}

function resolvedSeq(seq: YAMLSeq, root: YAMLMap, open: Set<Node>): YAMLSeq {
    const items = seq.items.map((item) => resolved(item as Node, root, open))
    if (items.every((item, index) => item === seq.items[index])) return seq
    const result = new YAMLSeq()
    result.items = items
    result.range = seq.range
    return result
}

/** True for a `<<` key, which a dialect of YAML 1.1 reads as the symbol `<<`. */
function isMergePair(pair: Pair): boolean {
    if (!isScalar(pair.key)) return false
    const key = pair.key.value
    return key === "<<" || (typeof key === "symbol" && key.description === "<<")
}

function keyOf(pair: Pair): unknown {
    return isScalar(pair.key) ? pair.key.value : pair.key
}

/** The node that the last anchor `name` before `offset` marks, as YAML resolves an alias. */
function anchored(root: YAMLMap, name: string, offset: number): Node | undefined {
    let found: Node | undefined
    visit(root, (_key, node) => {
        const marked = node as Node & { anchor?: string }
        if (marked.anchor === name && (marked.range?.[0] ?? 0) < offset) found = marked
    })
    return found
}

/** The maps in the list under `key`. Undefined if `key` holds no list. */
export function mapsAt(map: YAMLMap | undefined, key: string): YAMLMap[] | undefined {
    const value = map?.get(key, true)
    return isSeq(value) ? value.items.filter((item): item is YAMLMap => isMap(item)) : undefined
}

export function scalarAt(map: YAMLMap | undefined, key: string): unknown {
    const value = map?.get(key, true)
    return isScalar(value) ? value.value : undefined
}

/** The scalar under `key` as text. Undefined for a missing key, a null, a map or a list. */
export function stringAt(map: YAMLMap | undefined, key: string): string | undefined {
    const value = scalarAt(map, key)
    return value === undefined || value === null ? undefined : String(value)
}

/** Like `stringAt`. A number or a boolean reads as written, as `scalarText` reads it. */
export function textAt(map: YAMLMap | undefined, key: string): string | undefined {
    const value = map?.get(key, true)
    return isScalar(value) ? scalarText(value) : undefined
}

/**
 * The text of a scalar as go-yaml decodes it into a string field of a Go struct: as written, such as `1.10` for the number 1.1.
 * Undefined for a null.
 */
export function scalarText(node: Scalar): string | undefined {
    if (node.value === null || node.value === undefined) return undefined
    return typeof node.value === "string" ? node.value : (node.source ?? String(node.value))
}

export function nodeAt(map: YAMLMap | undefined, key: string): Node | undefined {
    return (map?.get(key, true) as Node | undefined) ?? undefined
}

/** The line where `node` starts, or 0 for a node without a range. */
export function lineOf(node: Node | undefined, at: At): number {
    return node?.range ? at(node.range[0]).line : 0
}

/** Notes why the file yields no release for `node`, at its span. A node without a range takes the start of the file. */
export function addNote(
    notes: SourceNote[] | undefined,
    fsPath: string,
    node: Node | undefined,
    at: At,
    message: string
): void {
    const start = node?.range ? at(node.range[0]) : { line: 0, column: 0 }
    const end = node?.range ? at(node.range[1]) : start
    notes?.push({ fsPath, start, end, message })
}

/** A map in the file as a layer, with the site of each of its keys. */
export function objectLayer(label: string, fsPath: string, node: YAMLMap, at: At): LayerSource {
    const sites = new Map<string, KeySite>()
    collectSites(node, [], sites, at)
    return { kind: "object", label, fsPath, data: node.toJSON() ?? {}, sites }
}

/** A string in the file that holds a values text, such as `data.values.yaml` of a ConfigMap. */
export function inlineLayer(
    label: string,
    fsPath: string,
    text: string,
    node: Node,
    at: At
): LayerSource {
    const value = isScalar(node) ? String(node.value ?? "") : ""
    return { kind: "inline", label, fsPath, text: value, offset: blockOffset(text, node, at) }
}

/** A layer that cannot load. The editor reports `problem` and the trace leaves the layer out. */
export function missingLayer(label: string, problem: string): LayerSource {
    return { kind: "file", label, fsPath: undefined, raw: label, problem }
}

/** The site of a `--set` style name, split at each dot that no backslash escapes. */
export function parameterSite(
    sites: Map<string, KeySite>,
    name: string,
    node: Node | undefined,
    at: At
): void {
    if (!node?.range) return
    sites.set(pathKey(settingPath(name)), { key: at(node.range[0]), valueEnd: undefined })
}

/**
 * Finds how far the lines of a block scalar sit from the lines of its text.
 * The text of `values: |` starts on the line after the indicator, indented by the indentation of its first line.
 * Undefined for a quoted or flow string, whose lines the editor cannot map.
 */
export function blockOffset(text: string, node: Node, at: At): Offset | undefined {
    if (
        !isScalar(node) ||
        (node.type !== "BLOCK_LITERAL" && node.type !== "BLOCK_FOLDED") ||
        !node.range
    )
        return undefined
    const header = at(node.range[0])
    const lines = text.split("\n")
    for (let line = header.line + 1; line < lines.length; line++) {
        const content = lines[line]!
        if (content.trim() === "") continue
        const indent = content.length - content.trimStart().length
        return { lineDelta: header.line + 1, columnDelta: indent }
    }
    return undefined
}

/** Reads a file of the workspace, from the editor where it holds unsaved changes. Undefined if it does not exist or leads to a folder. */
export function readWorkspaceText(fsPath: string, context: SourceContext): string | undefined {
    const open = context.files.find((file) => sameFile(file.fsPath, fsPath))
    if (open !== undefined) return open.text
    return statSync(fsPath, { throwIfNoEntry: false })?.isFile() === true
        ? readFileSync(fsPath, "utf8")
        : undefined
}

export function existsInWorkspace(fsPath: string, context: SourceContext): boolean {
    return context.files.some((file) => sameFile(file.fsPath, fsPath)) || existsSync(fsPath)
}

/**
 * A Kubernetes resource in a file of the workspace.
 * `namespace` stays undefined where the manifest leaves it to the namespace that it gets applied to.
 */
export interface Resource {
    file: WorkspaceFile
    kind: string
    name: string
    namespace: string | undefined
    root: YAMLMap
    at: At
}

const parsedResources = new Map<string, { text: string; resources: Resource[] }>()

/**
 * Finds a resource by kind and name in the files of the workspace.
 * A resource without a namespace matches any `namespace`. An undefined `namespace` matches any resource.
 * A resource in the exact namespace wins over one that leaves it open.
 * Each file gets parsed once per text.
 */
export function findResource(
    context: SourceContext,
    kind: string,
    name: string,
    namespace: string | undefined
): Resource | undefined {
    let loose: Resource | undefined
    for (const file of context.files) {
        if (!file.text.includes(kind) || !file.text.includes(name)) continue
        for (const resource of resourcesOf(file)) {
            if (resource.kind !== kind || resource.name !== name) continue
            if (namespace !== undefined && resource.namespace === namespace) return resource
            if (namespace === undefined || resource.namespace === undefined) loose ??= resource
        }
    }
    return loose
}

function resourcesOf(file: WorkspaceFile): Resource[] {
    const cached = parsedResources.get(file.fsPath)
    if (cached !== undefined && cached.text === file.text) return cached.resources
    const { roots, at } = mapDocuments(file.text, "yaml12")
    const resources = roots.flatMap((root) => {
        const kind = stringAt(root, "kind")
        const metadata = mapAt(root, "metadata")
        const name = stringAt(metadata, "name")
        if (kind === undefined || name === undefined) return []
        return [{ file, kind, name, namespace: stringAt(metadata, "namespace"), root, at }]
    })
    parsedResources.set(file.fsPath, { text: file.text, resources })
    return resources
}

/** Splits an OCI chart URL such as `oci://ghcr.io/org/charts/app` into the registry path and the chart. */
export function splitOciChart(url: string): { repoURL: string; chart: string } {
    const path = withoutOciScheme(url).replace(/\/$/, "")
    const slash = path.lastIndexOf("/")
    return { repoURL: path.slice(0, Math.max(slash, 0)), chart: path.slice(slash + 1) }
}

/** `chartDir` reads a `repoURL` without a scheme as an OCI registry. */
export function withoutOciScheme(url: string): string {
    return url.replace(/^oci:\/\//, "")
}
