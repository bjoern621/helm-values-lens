import {
    isMap,
    isScalar,
    LineCounter,
    parseDocument,
    type Node,
    type ScalarTag,
    type Tags
} from "yaml"

/** Reads `0o12` as the number 10, as go-yaml v2 does. */
const octalNumber: ScalarTag = {
    tag: "tag:yaml.org,2002:int",
    format: "OCT",
    default: true,
    test: /^[-+]?0o[0-7_]+$/,
    resolve: (text) => parseInt(text.replace(/_/g, "").replace(/^([-+]?)0o/, "$1"), 8)
}

/** True for a tag that turns `1:20` or `2001-12-14` into a number or a date, where go-yaml v2 keeps a string. */
function readsTime(tag: Tags[number]): boolean {
    if (typeof tag === "string") return false
    return tag.format === "TIME" || tag.tag === "tag:yaml.org,2002:timestamp"
}

/**
 * Options that read and write YAML the way go-yaml v2 reads it.
 * Helm reads a values file with it, and kubectl, Argo CD and kustomize read a manifest with it, through sigs.k8s.io/yaml.
 * A plain `off`, `on`, `yes`, `no`, `y` or `n` reads as a boolean, in a key as well.
 */
export const goYamlV2 = {
    version: "1.1",
    customTags: (tags: Tags): Tags => [...tags.filter((tag) => !readsTime(tag)), octalNumber]
} as const

/** A key path through nested maps, such as `["general", "email", "smtpHost"]`. */
export type ValuePath = readonly string[]

/** A zero-based line and column. */
export interface Position {
    line: number
    column: number
}

/** Where a values text sets one key: the key itself and the end of its value. */
export interface KeySite {
    key: Position
    /** Undefined for a map or a list, whose value spans the lines below the key. */
    valueEnd: Position | undefined
}

export interface ParsedValues {
    /** The values as plain data. Undefined for an empty text. */
    data: unknown
    /** The site of every key in every map, by `pathKey`. */
    sites: Map<string, KeySite>
    errors: string[]
}

/** Joins a path to one map key. Segments may hold dots, so they get joined with a character that YAML keys rarely hold. */
export function pathKey(path: ValuePath): string {
    return path.join("\u0000")
}

export function splitPathKey(key: string): string[] {
    return key === "" ? [] : key.split("\u0000")
}

export function samePath(a: ValuePath, b: ValuePath): boolean {
    return a.length === b.length && startsWith(a, b)
}

/** True if `path` equals `prefix` or lies inside it. */
export function startsWith(path: ValuePath, prefix: ValuePath): boolean {
    return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment)
}

/** Writes a path the way a template reads it: `general.email.smtpHost`. */
export function dottedPath(path: ValuePath): string {
    return path
        .map((segment) => (/^[A-Za-z_][\w]*$/.test(segment) ? segment : `"${segment}"`))
        .join(".")
}

/** Parses a values text as Helm does and records where each key sits. */
export function parseValues(text: string): ParsedValues {
    const lineCounter = new LineCounter()
    const document = parseDocument(text, { ...goYamlV2, lineCounter, keepSourceTokens: false })
    const sites = new Map<string, KeySite>()
    const at = (offset: number): Position => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
    collectSites(document.contents, [], sites, at)
    return {
        data: document.toJS({ maxAliasCount: -1 }) ?? undefined,
        sites,
        errors: document.errors.map((error) => error.message)
    }
}

/** Records the site of every key inside `node` under `path`. */
export function collectSites(
    node: Node | null,
    path: string[],
    sites: Map<string, KeySite>,
    at: (offset: number) => Position
): void {
    if (!isMap(node)) return
    for (const pair of node.items) {
        if (!isScalar(pair.key) || pair.key.range === undefined || pair.key.range === null) continue
        const childPath = [...path, String(pair.key.value)]
        const value = pair.value as Node | null
        const scalarEnd = isScalar(value) ? value.range?.[1] : undefined
        sites.set(pathKey(childPath), {
            key: at(pair.key.range[0]),
            valueEnd: scalarEnd === undefined ? undefined : at(scalarEnd)
        })
        if (isMap(value)) collectSites(value, childPath, sites, at)
    }
}

/** Maps a position inside a block scalar back to the file that holds the block. */
export interface Offset {
    lineDelta: number
    columnDelta: number
}

export function shifted(position: Position, offset: Offset): Position {
    return { line: position.line + offset.lineDelta, column: position.column + offset.columnDelta }
}
