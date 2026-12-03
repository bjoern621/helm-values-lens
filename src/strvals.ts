import type { Parameter } from "./argo"
import { isPlainMap } from "./coalesce"

/**
 * How a tool hands a parameter to the `--set` parser of Helm.
 * - `argo`: Argo CD escapes each comma outside braces. `{a,b}` turns into a list.
 * - `verbatim`: Helmfile and a Flux `literal` escape each character that the parser reads. The value arrives as written.
 * - `raw`: Flux passes the text as it stands. `{a,b}` turns into a list. A comma outside braces ends the setting.
 */
export type SetSyntax = "argo" | "verbatim" | "raw"

/**
 * Builds the parameters layer of a release the way Helm parses its `--set`, `--set-string` and `--set-file` flags.
 * `below` holds the values that the user layers below merge to, which a list index such as `a[0]` writes into.
 * Helm reads every `--set` before every `--set-string`, whatever the order of the flags. Argo CD mixes both in `helm.parameters`.
 * A parameter that Helm refuses stays out, named in `refused` with the reason.
 */
export function parametersData(
    parameters: readonly Parameter[],
    below: Record<string, unknown>
): { data: Record<string, unknown>; refused: { name: string; reason: string }[] } {
    let data: Record<string, unknown> = {}
    const refused: { name: string; reason: string }[] = []
    for (const parameter of inHelmOrder(parameters)) {
        const text = setArgument(
            parameter.name,
            parameter.file ?? parameter.value,
            parameter.syntax
        )
        const read: ValueReader =
            parameter.file !== undefined
                ? () => parameter.value
                : parameter.forceString === true
                  ? (value) => value
                  : typedValue
        const parsed = structuredClone(data)
        try {
            parseSetting(text, parsed, below, read)
            data = parsed
        } catch (error) {
            if (!(error instanceof SettingError)) throw error
            refused.push({ name: parameter.name, reason: error.message })
        }
    }
    return { data, refused }
}

function inHelmOrder(parameters: readonly Parameter[]): Parameter[] {
    const rank = (parameter: Parameter) => {
        if (parameter.file !== undefined) return 2
        return parameter.forceString === true && (parameter.syntax ?? "argo") === "argo" ? 1 : 0
    }
    return [...parameters].sort((a, b) => rank(a) - rank(b))
}

/**
 * Writes `name=value` for `--set` the way the tool of the release does.
 * Argo CD puts a backslash before each comma outside braces, since Helm splits a value at a comma.
 * A value in braces, such as `{a,b}`, keeps its commas, since Helm reads it as a list.
 */
export function setArgument(name: string, value: string, syntax: SetSyntax = "argo"): string {
    if (syntax === "raw") return `${name}=${value}`
    if (syntax === "verbatim") return `${name}=${value.replace(/[\\,[\]{}]/g, "\\$&")}`
    if (value.startsWith("{") && value.endsWith("}")) return `${name}=${value}`
    return `${name}=${value.replace(/(?<!\\),/g, "\\,")}`
}

/** The highest list index that Helm accepts in a `--set` name, from `MaxIndex` in Helm's `pkg/strvals/parser.go`. */
const MAX_LIST_INDEX = 65536

/** The deepest nesting of dotted names that Helm accepts, from `MaxNestedNameLevel` in the same file. */
const MAX_NESTED_NAME_LEVEL = 30

/** Turns the text after `=` into a value: typed for `--set`, a string for `--set-string`, a file's text for `--set-file`. */
export type ValueReader = (text: string) => unknown

/** A setting that Helm refuses, with Helm's reason. */
export class SettingError extends Error {}

/**
 * Parses `--set` text such as `a.b[0]=x,c={1,2}` into `data`, the way Helm's `strvals` parser does.
 * Helm parses into the values that it merged from the layers below.
 * A list index changes a list of those layers.
 * `below` holds them: a list that `data` lacks gets copied from `below` before an index writes into it.
 * Throws a `SettingError` where Helm fails the render.
 */
export function parseSetting(
    text: string,
    data: Record<string, unknown>,
    below: Record<string, unknown>,
    read: ValueReader
): void {
    const scanner = new Scanner(text)
    // Each round reads one setting of a comma-separated text.
    while (key(scanner, data, [], below, read, 0));
}

/**
 * Gives the path of the value that a `--set` name writes, up to its first list index: `a.b[0].c` gives `a`, `b`.
 * A backslash keeps the next character as written, such as the dot in `a\.b`.
 */
export function settingPath(name: string): string[] {
    const path = [""]
    for (let index = 0; index < name.length; index++) {
        const char = name[index]!
        if (char === "[") break
        if (char === ".") path.push("")
        else path[path.length - 1] += char === "\\" ? (name[++index] ?? "") : char
    }
    return path
}

/**
 * Merges the values of `over` into `base` the way Helm merges its `--values` files: `MergeMaps` of `pkg/chart/v2/loader` in helm 4, `mergeMaps` of `pkg/cli/values` in helm 3.
 * A map merges key by key. Any other value replaces, a null included.
 */
export function mergeMaps(
    base: Record<string, unknown>,
    over: Record<string, unknown>
): Record<string, unknown> {
    const merged = { ...base }
    for (const [key, value] of Object.entries(over)) {
        const below = merged[key]
        merged[key] = isPlainMap(value) && isPlainMap(below) ? mergeMaps(below, value) : value
    }
    return merged
}

/** The reader of `--set`: `true`, `false`, `null` and integers turn into their types, as `typedVal` of Helm does. */
export function typedValue(text: string): unknown {
    const lower = text.toLowerCase()
    if (lower === "true") return true
    if (lower === "false") return false
    if (lower === "null") return null
    if (text === "0") return 0
    if (text !== "" && text[0] !== "0" && /^[+-]?\d+$/.test(text)) {
        const number = Number(text)
        if (Number.isSafeInteger(number)) return number === 0 ? 0 : number
    }
    return text
}

class Scanner {
    private index = 0
    constructor(private readonly text: string) {}

    /** Reads up to the first of `stops` that no backslash escapes. `stop` stays undefined at the end of the text. */
    until(stops: string): { text: string; stop: string | undefined } {
        let read = ""
        while (this.index < this.text.length) {
            const char = this.text[this.index++]!
            if (stops.includes(char)) return { text: read, stop: char }
            if (char === "\\") {
                if (this.index >= this.text.length) return { text: read, stop: undefined }
                read += this.text[this.index++]
                continue
            }
            read += char
        }
        return { text: read, stop: undefined }
    }

    peek(): string | undefined {
        return this.text[this.index]
    }

    skip(): void {
        this.index++
    }

    atEnd(): boolean {
        return this.index >= this.text.length
    }
}

/**
 * Reads one setting into `data`.
 * True once it read a setting, as Go's `nil`. False where the text ended first, as Go's `io.EOF`, which ends the parse without an error.
 */
function key(
    scanner: Scanner,
    data: Record<string, unknown>,
    path: readonly string[],
    below: Record<string, unknown>,
    read: ValueReader,
    level: number
): boolean {
    const { text: name, stop } = scanner.until("=[,.")
    if (stop === undefined) {
        if (name === "") return false
        throw new SettingError(`key "${name}" has no value`)
    }
    if (stop === "[") {
        const index = keyIndex(scanner)
        const item = listItem(
            scanner,
            listAt(data, name, [...path, name], below),
            index,
            read,
            level
        )
        set(data, name, item.list)
        return item.parsed
    }
    if (stop === "=") {
        const list = valueList(scanner, read)
        if (list !== undefined) {
            set(data, name, list)
            return true
        }
        if (scanner.atEnd()) {
            set(data, name, "")
            return false
        }
        set(data, name, read(scanner.until(",").text))
        return true
    }
    if (stop === ",") throw new SettingError(`key "${name}" has no value (cannot end with ,)`)
    if (level + 1 > MAX_NESTED_NAME_LEVEL)
        throw new SettingError(
            `value name nested level is greater than maximum supported nested level of ${MAX_NESTED_NAME_LEVEL}`
        )
    const inner = mapAt(data, name, [...path, name], below)
    const parsed = key(scanner, inner, [...path, name], below, read, level + 1)
    const empty = Object.keys(inner).length === 0
    if (parsed && empty) throw new SettingError(`key map "${name}" has no value`)
    if (!empty) set(data, name, inner)
    return parsed
}

function set(data: Record<string, unknown>, name: string, value: unknown): void {
    if (name !== "") data[name] = value
}

/** The list that an index under `name` writes into: the one in `data`, a copy of the one below or a new one. */
function listAt(
    data: Record<string, unknown>,
    name: string,
    path: readonly string[],
    below: Record<string, unknown>
): unknown[] {
    if (name in data) {
        const value = data[name]
        if (!Array.isArray(value)) throw new SettingError(`${dotted(path)} holds no list`)
        return value
    }
    const lower = valueBelow(below, path)
    if (lower === undefined) return []
    if (!Array.isArray(lower)) throw new SettingError(`${dotted(path)} holds no list`)
    return structuredClone(lower)
}

/** The map that a dotted name writes into. A map of a layer below stays below, since the layers merge maps. */
function mapAt(
    data: Record<string, unknown>,
    name: string,
    path: readonly string[],
    below: Record<string, unknown>
): Record<string, unknown> {
    if (name in data) {
        const value = data[name]
        if (!isPlainMap(value)) throw new SettingError(`${dotted(path)} holds no map`)
        return value
    }
    const lower = valueBelow(below, path)
    if (lower !== undefined && !isPlainMap(lower))
        throw new SettingError(`${dotted(path)} holds no map`)
    return {}
}

function valueBelow(below: Record<string, unknown>, path: readonly string[]): unknown {
    let value: unknown = below
    for (const segment of path) {
        if (!isPlainMap(value) || !(segment in value)) return undefined
        value = value[segment]
    }
    return value
}

function keyIndex(scanner: Scanner): number {
    const { text, stop } = scanner.until("]")
    if (stop === undefined) throw new SettingError("error parsing index: unexpected end of text")
    if (!/^[+-]?\d+$/.test(text))
        throw new SettingError(`error parsing index: "${text}" is no number`)
    return Number(text)
}

function setIndex(list: unknown[], index: number, value: unknown): unknown[] {
    if (index < 0) throw new SettingError(`negative ${index} index not allowed`)
    if (index > MAX_LIST_INDEX)
        throw new SettingError(
            `index of ${index} is greater than maximum supported index of ${MAX_LIST_INDEX}`
        )
    while (list.length <= index) list.push(null)
    list[index] = value
    return list
}

/** Writes the item at `index`. `parsed` follows `key`: false where the text ended first, leaving the item as it was. */
function listItem(
    scanner: Scanner,
    list: unknown[],
    index: number,
    read: ValueReader,
    level: number
): { list: unknown[]; parsed: boolean } {
    if (index < 0) throw new SettingError(`negative ${index} index not allowed`)
    const { text, stop } = scanner.until("[.=")
    if (text.length > 0) throw new SettingError(`unexpected data at end of array index: "${text}"`)
    if (stop === undefined) return { list, parsed: false }
    if (stop === "=") {
        const items = valueList(scanner, read)
        const value = items ?? (scanner.atEnd() ? "" : read(scanner.until(",").text))
        return { list: setIndex(list, index, value), parsed: true }
    }
    if (stop === "[") {
        const next = keyIndex(scanner)
        const existing = list[index]
        if (existing !== undefined && existing !== null && !Array.isArray(existing))
            throw new SettingError(`item ${index} holds no list`)
        const inner = listItem(scanner, Array.isArray(existing) ? existing : [], next, read, level)
        if (!inner.parsed) return { list, parsed: false }
        return { list: setIndex(list, index, inner.list), parsed: true }
    }
    let inner: Record<string, unknown> = {}
    if (list.length > index) {
        const existing = list[index]
        if (isPlainMap(existing)) inner = existing
        else list[index] = inner
    }
    // The copy of the list holds the maps of the layers below already.
    if (!key(scanner, inner, [], {}, read, level)) return { list, parsed: false }
    return { list: setIndex(list, index, inner), parsed: true }
}

/** Reads `{a,b}` after `=`. Undefined where the value opens with no brace. */
function valueList(scanner: Scanner, read: ValueReader): unknown[] | undefined {
    if (scanner.peek() !== "{") return undefined
    scanner.skip()
    const items: unknown[] = []
    for (;;) {
        const { text, stop } = scanner.until(",}")
        if (stop === undefined) throw new SettingError("list must terminate with '}'")
        items.push(read(text))
        if (stop === "}") {
            if (scanner.peek() === ",") scanner.skip()
            return items
        }
    }
}

function dotted(path: readonly string[]): string {
    return path.join(".")
}
