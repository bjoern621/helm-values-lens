import {
    isMap,
    isScalar,
    LineCounter,
    parseDocument,
    type Node,
    type ScalarTag,
    type Tags
} from "yaml"

const INT_TAG = "tag:yaml.org,2002:int"
const FLOAT_TAG = "tag:yaml.org,2002:float"

/** Reads `0o12` as the number 10, as go-yaml v2 does. */
const octalNumber: ScalarTag = {
    tag: INT_TAG,
    format: "OCT",
    default: true,
    test: /^[-+]?0[oO]_*[0-7][0-7_]*$/,
    resolve: (text) => parseInt(text.replace(/_/g, "").replace(/^([-+]?)0[oO]/, "$1"), 8)
}

/**
 * The texts that go-yaml v2 reads as a number of each stock 1.1 tag, found by its tag, its format and one text that it reads.
 * `resolve` in go-yaml v2 hands a text that starts with `.` to `strconv.ParseFloat`, which takes `_` between two digits alone.
 * A text that starts with a digit or a sign loses every `_` first and then has to match `yamlStyleFloat` or Go's integer syntax.
 * The stock tags read `.`, `-.` and `e3` as NaN. They read `0X1F` as a string.
 */
const GO_YAML_V2_NUMBERS: { tag: string; format?: string; reads: string; test: RegExp }[] = [
    { tag: INT_TAG, format: "BIN", reads: "0b1", test: /^[-+]?0[bB]_*[01][01_]*$/ },
    { tag: INT_TAG, format: "OCT", reads: "01", test: /^[-+]?0_*[0-7][0-7_]*$/ },
    {
        tag: INT_TAG,
        format: "HEX",
        reads: "0x1",
        test: /^[-+]?0[xX]_*[0-9a-fA-F][0-9a-fA-F_]*$/
    },
    {
        tag: FLOAT_TAG,
        format: "EXP",
        reads: "1e3",
        test: /^(?:\.[0-9](?:_?[0-9])*[eE][-+]?[0-9](?:_?[0-9])*|(?:[-+]_*\._*[0-9][0-9_]*|(?:[-+]_*)?[0-9][0-9_]*(?:\.[0-9_]*)?)[eE]_*(?:[-+]_*)?[0-9][0-9_]*)$/
    },
    {
        tag: FLOAT_TAG,
        reads: "1.5",
        test: /^(?:\.[0-9](?:_?[0-9])*|[-+]_*\._*[0-9][0-9_]*|(?:[-+]_*)?[0-9][0-9_]*\.[0-9_]*)$/
    }
]

/** The stock tag with the test of go-yaml v2 where `GO_YAML_V2_NUMBERS` lists one for it. */
function readingNumbersAsGoYamlV2(tag: Tags[number]): Tags[number] {
    if (typeof tag === "string" || tag.test === undefined) return tag
    const stock = tag.test
    const go = GO_YAML_V2_NUMBERS.find(
        (each) => each.tag === tag.tag && each.format === tag.format && stock.test(each.reads)
    )
    return go === undefined ? tag : { ...tag, test: go.test }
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
 * A plain `.` reads as a string.
 */
export const goYamlV2 = {
    version: "1.1",
    customTags: (tags: Tags): Tags => [
        ...tags.filter((tag) => !readsTime(tag)).map(readingNumbersAsGoYamlV2),
        octalNumber
    ]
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
