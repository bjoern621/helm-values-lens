import { isMap, isScalar, LineCounter, type Node, parseDocument, resolvedIn } from "./yaml"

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

/** Segments may hold dots, so `pathKey` joins them with a character that YAML keys rarely hold. */
const PATH_KEY_SEPARATOR = "\u0000"

/** Joins a path to one map key. */
export function pathKey(path: ValuePath): string {
    return path.join(PATH_KEY_SEPARATOR)
}

export function splitPathKey(key: string): string[] {
    return key === "" ? [] : key.split(PATH_KEY_SEPARATOR)
}

/** Whether the path of `key` lies inside the path of `parent`. False for `parent` itself. */
export function isKeyBelow(key: string, parent: string): boolean {
    return key.startsWith(parent + PATH_KEY_SEPARATOR)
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
    const document = parseDocument(text, "goYamlV2", { lineCounter, keepSourceTokens: false })
    const sites = new Map<string, KeySite>()
    const at = (offset: number): Position => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
    const contents =
        document.contents === null
            ? null
            : resolvedIn(document.contents, document.contents, "goYamlV2")
    collectSites(contents, [], sites, at)
    return {
        data: contents?.toJS(document, { maxAliasCount: -1 }) ?? undefined,
        sites,
        errors: document.errors.map((error) => error.message)
    }
}

/**
 * Records the site of every key that the text writes inside `node` under `path`.
 * `node` must come from `resolvedIn`.
 * A key that a `<<` key or an alias brings in gets no site, since the text writes it under another path.
 */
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
        const inPlace = (value?.range?.[0] ?? -1) >= pair.key.range[1]
        if (isMap(value) && inPlace) collectSites(value, childPath, sites, at)
    }
}

/** Maps a position inside a block scalar back to the file that holds the block. */
export interface Offset {
    lineDelta: number
    columnDelta: number
}

/** The position in the file of `position` inside a block. An undefined offset keeps the position, for a layer that reads the whole file. */
export function shifted(position: Position, offset: Offset | undefined): Position {
    if (offset === undefined) return position
    return { line: position.line + offset.lineDelta, column: position.column + offset.columnDelta }
}
