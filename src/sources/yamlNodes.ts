import { existsSync, readFileSync, statSync } from "node:fs"
import {
    type At,
    type Dialect,
    isMap,
    isScalar,
    isSeq,
    type Node,
    type ParsedText,
    parsedText,
    resolvedIn,
    type Scalar,
    YAMLMap
} from "../yaml"
import type { LayerSource } from "../argo"
import { settingPath } from "../strvals"
import { collectSites, type KeySite, type Offset, pathKey, type Position } from "../yamlPaths"
import type { SourceContext, SourceNote, WorkspaceFile } from "./types"
import { sameFile } from "../paths"

export type { At }

interface MapDocuments {
    roots: YAMLMap[]
    at: At
    /**
     * The documents that `roots` leaves out for a YAML error, each with the span and the message of its first error.
     * `offsets` holds the span as offsets into the text, for a caller that maps them back through a render.
     */
    broken: {
        source: string
        start: Position
        end: Position
        offsets: [number, number]
        message: string
    }[]
}

/** The map documents of each parse that `parsedText` keeps. */
const mapDocumentsOf = new WeakMap<ParsedText, MapDocuments>()

/**
 * The documents of a YAML text whose top level holds a map, with aliases and `<<` keys resolved.
 * Documents with errors get skipped.
 * `dialect` names the parser that the tool reads the text with.
 * The nodes come from a cache shared by every caller, which must not change them.
 */
export function mapDocuments(text: string, dialect: Dialect): MapDocuments {
    const parsed = parsedText(text, dialect)
    let documents = mapDocumentsOf.get(parsed)
    if (documents === undefined) {
        documents = mapDocumentsIn(text, parsed, dialect)
        mapDocumentsOf.set(parsed, documents)
    }
    return documents
}

function mapDocumentsIn(
    text: string,
    { documents, at }: ParsedText,
    dialect: Dialect
): MapDocuments {
    const roots: YAMLMap[] = []
    const broken: MapDocuments["broken"] = []
    for (const document of documents) {
        const error = document.errors[0]
        if (error !== undefined) {
            const [from, to] = document.range
            const offsets: [number, number] = [error.pos[0], Math.max(error.pos[1], error.pos[0])]
            broken.push({
                source: text.slice(from, to),
                start: at(offsets[0]),
                end: at(offsets[1]),
                offsets,
                message: error.message
            })
        } else if (isMap(document.contents))
            roots.push(resolvedIn(document.contents, document.contents, dialect))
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

/** The maps in the list under `key`. Undefined if `key` holds no list. */
export function mapsAt(map: YAMLMap | undefined, key: string): YAMLMap[] | undefined {
    const value = map?.get(key, true)
    return isSeq(value) ? value.items.filter((item): item is YAMLMap => isMap(item)) : undefined
}

/**
 * The value of the scalar under `key`.
 * Undefined for a missing key, a null, a map or a list, since Kubernetes drops a null field of a custom resource before it stores it.
 */
export function scalarAt(map: YAMLMap | undefined, key: string): unknown {
    const value = map?.get(key, true)
    return isScalar(value) && value.value !== null ? value.value : undefined
}

/** The scalar under `key` as text. Undefined for a missing key, a null, a map or a list. */
export function stringAt(map: YAMLMap | undefined, key: string): string | undefined {
    const value = scalarAt(map, key)
    return value === undefined ? undefined : String(value)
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
    pushNote(notes, { fsPath, start, end, message })
}

/**
 * Adds `note` unless `notes` holds its message at its start.
 * A reader may read one file several times, such as a Helmfile state file once per environment and caller.
 */
export function pushNote(notes: SourceNote[] | undefined, note: SourceNote): void {
    const known = notes?.some(
        (each) =>
            each.message === note.message &&
            sameFile(each.fsPath, note.fsPath) &&
            each.start.line === note.start.line &&
            each.start.column === note.start.column
    )
    if (!known) notes?.push(note)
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

/** The resources of each parse that `mapDocuments` keeps, by the path of the file that holds the text. */
const resourcesIn = new WeakMap<MapDocuments, Map<string, Resource[]>>()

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
    const documents = mapDocuments(file.text, "yaml12")
    let byPath = resourcesIn.get(documents)
    if (byPath === undefined) {
        byPath = new Map()
        resourcesIn.set(documents, byPath)
    }
    const cached = byPath.get(file.fsPath)
    if (cached !== undefined) return cached
    const { roots, at } = documents
    const resources = roots.flatMap((root) => {
        const kind = stringAt(root, "kind")
        const metadata = mapAt(root, "metadata")
        const name = stringAt(metadata, "name")
        if (kind === undefined || name === undefined) return []
        return [{ file, kind, name, namespace: stringAt(metadata, "namespace"), root, at }]
    })
    byPath.set(file.fsPath, resources)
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
