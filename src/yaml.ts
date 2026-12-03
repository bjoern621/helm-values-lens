import {
    Document,
    type DocumentOptions,
    isAlias,
    isMap,
    isScalar,
    isSeq,
    LineCounter,
    type Node,
    Pair,
    parseAllDocuments as parseAll,
    parseDocument as parseOne,
    type ParseOptions,
    type ScalarTag,
    type SchemaOptions,
    stringify as stringifyValue,
    type Tags,
    type ToStringOptions,
    visit,
    YAMLMap,
    YAMLSeq
} from "yaml"

export {
    isAlias,
    isMap,
    isPair,
    isScalar,
    isSeq,
    LineCounter,
    Pair,
    visit,
    YAMLMap,
    YAMLSeq
} from "yaml"
export type { Document, Node, Scalar } from "yaml"
import type { Position } from "./yamlPaths"

/**
 * The parser that reads a YAML text in reality, which decides what a plain scalar such as `on`, `0777` or `1_000` means.
 * `goYamlV2`: go-yaml v2. Helm reads a values file and a chart with it, through sigs.k8s.io/yaml. Kubectl and Argo CD read a manifest the same way. Kustomize reads a kustomization file the same way.
 * `goYamlV3`: go-yaml v3. Helmfile v1 reads its state files and environment values with it (Helmfile v0.x and `HELMFILE_GO_YAML_V3=false` read go-yaml v2).
 * Kustomize reads a resource with it, such as the HelmRelease that kustomize-controller of Flux builds before it applies it.
 * `yaml12`: the YAML 1.2 core schema of the yaml package. A hash input takes it, since no tool reads that text.
 * The reader of the Secrets and ConfigMaps of the workspace takes it as well, until the parser that their tool reaches them through gets checked.
 */
export type Dialect = "goYamlV2" | "goYamlV3" | "yaml12"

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
 * A plain `off`, `on`, `yes`, `no`, `y` or `n` reads as a boolean, in a key as well.
 * A plain `.` reads as a string.
 */
const goYamlV2 = {
    version: "1.1",
    customTags: (tags: Tags): Tags => [
        ...tags.filter((tag) => !readsTime(tag)).map(readingNumbersAsGoYamlV2),
        octalNumber
    ]
} as const

const BOOL_TAG = "tag:yaml.org,2002:bool"

/**
 * The plain texts that `resolve` in go-yaml v3 reads as a boolean, an integer or a float, each found by the stock 1.1 tag that reads `reads`.
 * Only `true` and `false` read as a boolean, in three spellings each.
 * A text that starts with a digit or a sign loses every `_` first.
 * It then reads as an integer where `strconv.ParseInt` with base 0 takes it, as 511 for `0777`.
 * Any other text that matches `yamlStyleFloat` reads as a float.
 * A text that starts with `.` keeps its `_` and goes to `strconv.ParseFloat`.
 */
const GO_YAML_V3_SCALARS: {
    tag: string
    reads: string
    test: RegExp
    resolve?: (text: string) => number
}[] = [
    { tag: BOOL_TAG, reads: "yes", test: /^(?:[Tt]rue|TRUE)$/ },
    { tag: BOOL_TAG, reads: "no", test: /^(?:[Ff]alse|FALSE)$/ },
    {
        tag: INT_TAG,
        reads: "1",
        test: /^(?:[-+]_*)?(?:0_*[bB]_*[01][01_]*|0_*[oO]_*[0-7][0-7_]*|0_*[xX]_*[0-9a-fA-F][0-9a-fA-F_]*|0[0-7_]*|[1-9][0-9_]*)$/,
        resolve: goInteger
    },
    {
        tag: FLOAT_TAG,
        reads: "1.5",
        test: /^(?:(?:[-+]_*(?:\._*[0-9][0-9_]*|[0-9][0-9_]*(?:\.[0-9_]*)?)|[0-9][0-9_]*(?:\.[0-9_]*)?)(?:[eE]_*(?:[-+]_*)?[0-9][0-9_]*)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?)$/,
        resolve: (text) => parseFloat(text.replace(/_/g, ""))
    }
]

/** Reads an integer that `GO_YAML_V3_SCALARS` matches as `strconv.ParseInt` with base 0 reads it. */
function goInteger(text: string): number {
    const plain = text.replace(/_/g, "")
    const digits = plain.replace(/^[-+]/, "")
    const prefix = /^0([bBoOxX])/.exec(digits)?.[1]?.toLowerCase()
    const radix =
        prefix === "b" ? 2 : prefix === "o" ? 8 : prefix === "x" ? 16 : /^0./.test(digits) ? 8 : 10
    const value = parseInt(prefix === undefined ? digits : digits.slice(2), radix)
    return plain.startsWith("-") ? -value : value
}

/** The stock tag with the test of go-yaml v3, or undefined for a stock tag that go-yaml v3 has no counterpart of. */
function readingAsGoYamlV3(tag: Tags[number]): Tags[number] | undefined {
    if (typeof tag === "string" || tag.test === undefined) return tag
    if (readsTime(tag)) return undefined
    const stock = tag.test
    const go = GO_YAML_V3_SCALARS.find((each) => each.tag === tag.tag && stock.test(each.reads))
    if (go !== undefined) return { ...tag, test: go.test, resolve: go.resolve ?? tag.resolve }
    const number = tag.tag === INT_TAG || (tag.tag === FLOAT_TAG && !stock.test(".nan"))
    return number ? undefined : tag
}

/**
 * Options that read YAML the way go-yaml v3 reads it into an `any`.
 * A plain `on`, `yes` or `y` reads as a string.
 * A `<<` key merges a map.
 * A plain `2001-12-14` reads as a string, where go-yaml v3 gives a `time.Time`.
 */
const goYamlV3 = {
    version: "1.1",
    customTags: (tags: Tags): Tags => tags.map(readingAsGoYamlV3).filter((tag) => tag !== undefined)
} as const

const DIALECTS: Record<Dialect, ParseOptions & DocumentOptions & SchemaOptions> = {
    goYamlV2,
    goYamlV3,
    yaml12: { version: "1.2" }
}

/** Options of the yaml package that leave the dialect alone. */
type ReadOptions = Omit<
    ParseOptions & DocumentOptions & SchemaOptions,
    "version" | "schema" | "customTags" | "merge"
>

/** Reads a text of one document into plain data, with its `<<` keys merged as `resolvedIn` merges them. Throws the first YAML error. */
export function parse(text: string, dialect: Dialect): unknown {
    const document = parseOne(text, DIALECTS[dialect])
    const error = document.errors[0]
    if (error !== undefined) throw error
    return dataOf(document, dialect)
}

/** The plain data of a parsed document, with its `<<` keys merged as `resolvedIn` merges them. Null for an empty document. */
export function dataOf(document: Document.Parsed, dialect: Dialect): unknown {
    const contents = document.contents
    if (contents === null) return null
    return resolvedIn(contents, contents, dialect).toJS(document, { maxAliasCount: -1 })
}

/** True for a `<<` key: the symbol `<<` that a dialect of YAML 1.1 reads, or a plain `<<`. A quoted `"<<"` stays an ordinary key. */
export function isMergePair(pair: Pair): boolean {
    if (!isScalar(pair.key)) return false
    const key = pair.key.value
    if (typeof key === "symbol") return key.description === "<<"
    return key === "<<" && pair.key.type === "PLAIN"
}

/**
 * `node` with each alias replaced by the node that its anchor marks and each `<<` key merged, as the parser of `dialect` reads them against the document `root`.
 * go-yaml v2 sets each key in the order of the text, a merged one as well: `p: 0` before `<<: *base` takes the `p` of `base`.
 * A `p` after the `<<` key wins.
 * go-yaml v3 lets every key that the map writes win over a merged one, wherever it stands.
 * `yaml12` merges as go-yaml v3 does, since the readers of Flux took that rule before their parser got checked.
 * In `<<: [*a, *b]`, the earlier map wins in every dialect.
 * A merged map replaces a map under the same key whole.
 * A merged key carries no range, since the text writes it under another path: `collectSites` gives it no site.
 * A changed node comes as a fresh copy, since a cached node must stay as it is.
 * An alias inside the node that its own anchor marks stays an alias.
 */
export function resolvedIn<T extends Node>(node: T, root: Node, dialect: Dialect): T {
    return resolved(node, root, dialect, new Set()) as T
}

function resolved(node: Node, root: Node, dialect: Dialect, open: Set<Node>): Node {
    if (isAlias(node)) {
        const target = anchored(root, node.source, node.range?.[0] ?? 0)
        if (target === undefined || open.has(target)) return node
        return resolved(target, root, dialect, open)
    }
    if (!isMap(node) && !isSeq(node)) return node
    open.add(node)
    const copy = isMap(node)
        ? resolvedMap(node, root, dialect, open)
        : resolvedSeq(node, root, dialect, open)
    open.delete(node)
    return copy
}

function resolvedMap(map: YAMLMap, root: Node, dialect: Dialect, open: Set<Node>): YAMLMap {
    const pairs: Pair[] = []
    const indexOf = new Map<unknown, number>()
    const set = (pair: Pair, wins: boolean) => {
        const index = indexOf.get(keyOf(pair))
        if (index === undefined) {
            indexOf.set(keyOf(pair), pairs.length)
            pairs.push(pair)
        } else if (wins) pairs[index] = pair
    }
    const inOrder = dialect === "goYamlV2"
    const merge = (pair: Pair) => {
        const value = pair.value as Node | null
        const sources = isSeq(value) ? (value.items as Node[]) : value === null ? [] : [value]
        for (const source of inOrder ? [...sources].reverse() : sources) {
            const map = resolved(source, root, dialect, open)
            if (isMap(map)) for (const each of map.items) set(mergedPair(each), inOrder)
        }
    }
    for (const pair of map.items) {
        if (isMergePair(pair)) {
            if (inOrder) merge(pair)
            continue
        }
        const value = pair.value as Node | null
        const copy = value === null ? value : resolved(value, root, dialect, open)
        set(copy === value ? pair : new Pair(pair.key, copy), inOrder)
    }
    if (!inOrder) for (const pair of map.items) if (isMergePair(pair)) merge(pair)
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

/** A copy of a pair that a `<<` key merges, with a key that holds no range. */
function mergedPair(pair: Pair): Pair {
    if (!isScalar(pair.key)) return pair
    const key = pair.key.clone()
    key.range = undefined
    return new Pair(key, pair.value)
}

function resolvedSeq(seq: YAMLSeq, root: Node, dialect: Dialect, open: Set<Node>): YAMLSeq {
    const items = seq.items.map((item) => resolved(item as Node, root, dialect, open))
    if (items.every((item, index) => item === seq.items[index])) return seq
    const result = new YAMLSeq()
    result.items = items
    result.range = seq.range
    return result
}

function keyOf(pair: Pair): unknown {
    return isScalar(pair.key) ? pair.key.value : pair.key
}

/** The node that the last anchor `name` before `offset` marks, as YAML resolves an alias. */
function anchored(root: Node, name: string, offset: number): Node | undefined {
    let found: Node | undefined
    visit(root, (_key, node) => {
        const marked = node as Node & { anchor?: string }
        if (marked.anchor === name && (marked.range?.[0] ?? 0) < offset) found = marked
    })
    return found
}

export function parseDocument(text: string, dialect: Dialect, options: ReadOptions = {}) {
    return parseOne(text, { ...DIALECTS[dialect], ...options })
}

export function parseAllDocuments(text: string, dialect: Dialect, options: ReadOptions = {}) {
    return parseAll(text, { ...DIALECTS[dialect], ...options })
}

/** Turns a character offset of a text into a zero-based line and column. */
export type At = (offset: number) => Position

/** The documents of one text, each document with a YAML error as well, and the line and column of an offset in the text. */
export interface ParsedText {
    documents: Document.Parsed[]
    at: At
}

/**
 * The parses that `parsedText` keeps, by dialect and text, oldest first.
 * Discovery runs after each pause in typing and reads each file again, while most texts stay the same.
 */
const parsedTexts = new Map<string, ParsedText>()

/** How many parsed texts `parsedText` keeps before it drops the oldest. */
const PARSED_TEXTS_MAX_COUNT = 1000

/**
 * Parses every document of `text` once per text and dialect.
 * The result comes from a cache shared by every caller, which must not change its nodes: `resolvedIn` and `clone` give a copy to change.
 * An error message leaves out the lines around the error, which `at` places.
 */
export function parsedText(text: string, dialect: Dialect): ParsedText {
    const key = `${dialect}\u0000${text}`
    const cached = parsedTexts.get(key)
    if (cached !== undefined) {
        parsedTexts.delete(key)
        parsedTexts.set(key, cached)
        return cached
    }
    const lineCounter = new LineCounter()
    const options = { ...DIALECTS[dialect], lineCounter, prettyErrors: false }
    const parsed = { documents: Array.from(parseAll(text, options)), at: atIn(lineCounter) }
    parsedTexts.set(key, parsed)
    if (parsedTexts.size > PARSED_TEXTS_MAX_COUNT)
        parsedTexts.delete(parsedTexts.keys().next().value!)
    return parsed
}

/** Forgets every parsed text, for `Reload Releases`. A cached parse never goes stale, since its key holds its text. */
export function clearParsedTexts(): void {
    parsedTexts.clear()
}

/** The line and column of an offset in `text`, for a text that no parse covers whole. */
export function positionsOf(text: string): At {
    const lineCounter = new LineCounter()
    lineCounter.addNewLine(0)
    for (const line of text.matchAll(/\n/g)) lineCounter.addNewLine(line.index + 1)
    return atIn(lineCounter)
}

function atIn(lineCounter: LineCounter): At {
    return (offset) => {
        const { line, col } = lineCounter.linePos(offset)
        return { line: line - 1, column: col - 1 }
    }
}

/** Writes `value` so that the parser of `dialect` reads it back as the same value: it quotes a string such as `on` where that parser reads a boolean. */
export function stringify(
    value: unknown,
    dialect: Dialect,
    options: ToStringOptions & Pick<SchemaOptions, "sortMapEntries"> = {}
): string {
    return stringifyValue(value, { ...DIALECTS[dialect], ...options })
}

/** A document of `value` to annotate before `toString`, written as `stringify` writes it. */
export function newDocument(value: unknown, dialect: Dialect): Document {
    return new Document(value, DIALECTS[dialect])
}

const GO_YAML_V3_TRUE_WORDS = ["y", "Y", "yes", "Yes", "YES", "on", "On", "ON"]
const GO_YAML_V3_FALSE_WORDS = ["n", "N", "no", "No", "NO", "off", "Off", "OFF"]

/**
 * The boolean that go-yaml v3 decodes a parsed `value` into where the Go field holds a `bool`, as `installed` of a Helmfile release does.
 * Such a field takes the YAML 1.1 words, such as `on`, `yes` and `n`, plain or quoted, beside `true` and `false`.
 * Undefined for any other value, which go-yaml v3 refuses.
 */
export function goYamlV3Bool(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value
    if (typeof value !== "string") return undefined
    if (GO_YAML_V3_TRUE_WORDS.includes(value)) return true
    if (GO_YAML_V3_FALSE_WORDS.includes(value)) return false
    return undefined
}
