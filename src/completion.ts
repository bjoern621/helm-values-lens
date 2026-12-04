import { isPlainMap, valueAt } from "./coalesce"
import { preview, releaseTitle, templatePrefix, templateReadPath } from "./hints"
import { codeSpan, markdownText, type PathDetails, pathMarkdown, schemaMarkdown } from "./markdown"
import { valuesRegion } from "./quickFixes"
import { type KnownKey, knownKeys, type Release } from "./release"
import { schemaField } from "./schema"
import { stringify } from "./yaml"
import { dottedPath, type Position, type ValuePath } from "./yamlPaths"
import { sameFile } from "./paths"
import { countOf } from "./text"

/** What a completed key takes after its colon: a nested map, a list or a scalar on the same line. */
export type ValueShape = "map" | "list" | "scalar"

/** One suggestion for a key or a value at the cursor of a values text. */
export interface Completion {
    /** A key or a value of a values text, or a key after a `.Values` read of a template. */
    kind: "key" | "value" | "read"
    label: string
    /** The YAML text that the suggestion inserts, quoted where the plain label would read as another type. */
    text: string
    /** The key that the suggestion completes, or that the value goes under. */
    path: ValuePath
    shape: ValueShape
    /** A short line beside the label, such as the default of the key. */
    detail: string | undefined
    /** Markdown with theme icons, from the chart that knows the key. */
    documentation: string
    /** Where the text that the suggestion replaces starts on the cursor's line. */
    replaceFrom: number
    /** The indent of the cursor's line in the document, for the lines that a map or a list adds. */
    indent: string
}

/** Where the cursor sits in a values text: in a key of the map at `parent`, or in the value of `parent`. */
interface CursorContext {
    kind: "key" | "value"
    path: ValuePath
    /** The keys already set beside the cursor's key. */
    siblings: Set<string>
    /** The column in the region text where the typed key or value starts. */
    start: number
    /** The indent of the cursor's key in the region text. */
    indent: number
}

/**
 * Suggests the keys that the chart defaults, reads or describes in a schema, and the values that a schema or a default names.
 * Each release whose layers come from `fsPath` adds its own keys. A key known to several releases appears once.
 */
export function completionsAt(
    documentText: string,
    fsPath: string,
    position: Position,
    releases: readonly Release[]
): Completion[] {
    const found = new Map<string, Completion & { titles: string[] }>()
    const contributing = new Set<string>()
    for (const release of releases)
        for (const layer of release.trace.layers.slice(release.firstUserLayer)) {
            if (!sameFile(layer.fsPath, fsPath)) continue
            const region = valuesRegion(documentText, layer)
            if (region === undefined) continue
            const context = cursorContext(documentText, region.text, region.offset, position)
            if (context === undefined) continue
            contributing.add(release.spec.id)
            const replaceFrom = context.start + region.offset.columnDelta
            for (const completion of releaseCompletions(release, context)) {
                const id = `${completion.kind}\u0000${completion.label}`
                const known = found.get(id)
                if (known !== undefined) {
                    known.titles.push(releaseTitle(release.spec))
                    continue
                }
                found.set(id, {
                    ...completion,
                    replaceFrom,
                    indent: " ".repeat(region.offset.columnDelta + context.indent),
                    titles: [releaseTitle(release.spec)]
                })
            }
            break
        }
    return [...found.values()].map(({ titles, ...completion }) => ({
        ...completion,
        documentation:
            completion.documentation +
            (contributing.size > 1 ? `\n\n$(layers) ${markdownText(titles.join(", "))}` : "")
    }))
}

/** A `.Values` read that the cursor types in a template: the keys before the last dot, and where the key after it starts. */
export interface TypedRead {
    path: ValuePath
    /** The column where the key after the last dot starts. */
    start: number
}

/** `.Values` or `$.Values`, then whole keys, then the key that the cursor types. A variable such as `$root.Values` stays out. */
const READ_TYPED = /(?<![\w$)\]])\$?\.Values((?:\.[A-Za-z_]\w*)*)\.(\w*)$/

/** A key that a template can name after a dot. Any other key needs `index`, such as `index .Values "my-key"`. */
const READ_KEY = /^[A-Za-z_]\w*$/

/** Reads the `.Values` path that the text before the cursor ends on, or undefined where it ends on none. */
export function typedRead(before: string): TypedRead | undefined {
    const match = READ_TYPED.exec(before)
    if (match === null) return undefined
    return {
        path: match[1] === "" ? [] : match[1]!.slice(1).split("."),
        start: before.length - match[2]!.length
    }
}

/** A field of the root context, `.` or `$.`, that the cursor starts to type inside a template action. */
const ROOT_FIELD_TYPED = /(?<![\w$)\]])\$?\.(\w*)$/

/**
 * The column where the cursor starts to type `Values` after `.` or `$.` inside a `{{` action of the line, or undefined where it types something else.
 * An action that spans lines gets no suggestion before its own line holds the `{{`.
 */
export function typedValuesField(before: string): number | undefined {
    if (before.lastIndexOf("{{") <= before.lastIndexOf("}}")) return undefined
    const match = ROOT_FIELD_TYPED.exec(before)
    if (match === null || !"Values".startsWith(match[1]!)) return undefined
    return before.length - match[1]!.length
}

/** Suggests `Values` after `.` in a template that some release renders, with the number of top-level keys of its values. */
export function valuesFieldCompletion(
    fsPath: string,
    start: number,
    releases: readonly Release[]
): Completion[] {
    const rendering = releases.filter((release) => templatePrefix(fsPath, release) !== undefined)
    if (rendering.length === 0) return []
    const counts = new Set(
        rendering.map((release) =>
            preview(valueAt(release.trace.final, templatePrefix(fsPath, release)!))
        )
    )
    return [
        {
            kind: "read",
            label: "Values",
            text: "Values",
            path: [],
            shape: "map",
            detail: counts.size === 1 ? [...counts][0] : countOf(counts.size, "value"),
            documentation: `The values of ${rendering.map((release) => `**${markdownText(releaseTitle(release.spec))}**`).join(", ")}`,
            replaceFrom: start,
            indent: ""
        }
    ]
}

/**
 * Suggests the keys after a `.Values` read that the cursor types in the template `fsPath`.
 * Each release that renders the template adds the keys that its chart defaults, reads or describes in a schema, and the keys that any of its values files set.
 * A key known to several releases appears once, its documentation naming the final value of each.
 * A read that reaches a list or a scalar gets no keys.
 */
export function readCompletionsAt(
    fsPath: string,
    read: TypedRead,
    releases: readonly Release[],
    details: PathDetails
): Completion[] {
    const found = new Map<string, { completion: Completion; values: unknown[]; docs: string[] }>()
    for (const release of releases) {
        const prefix = templatePrefix(fsPath, release)
        if (prefix === undefined) continue
        for (const name of readKeys(release, prefix, read.path)) {
            if (!READ_KEY.test(name)) continue
            const path = templateReadPath(release, prefix, [...read.path, name])
            const value = valueAt(release.trace.final, path)
            const doc = pathMarkdown(release, path, fsPath, { ...details, on: "read" })
            const known = found.get(name)
            if (known !== undefined) {
                known.values.push(value)
                known.docs.push(doc)
                continue
            }
            found.set(name, {
                completion: {
                    kind: "read",
                    label: name,
                    text: name,
                    path,
                    shape: shapeOf(value),
                    detail: undefined,
                    documentation: "",
                    replaceFrom: read.start,
                    indent: ""
                },
                values: [value],
                docs: [doc]
            })
        }
    }
    return [...found.values()].map(({ completion, values, docs }) => {
        const previews = new Set(values.map((value) => preview(value, 40)))
        return {
            ...completion,
            detail: previews.size === 1 ? [...previews][0] : countOf(previews.size, "value"),
            documentation: [...new Set(docs)].join("\n\n---\n\n")
        }
    })
}

/**
 * The keys of the map that a read of `typed` reaches in a template under `prefix`, or none where the read reaches a list or a scalar.
 * Under a dependency, `global` holds the globals of its parents beside its own.
 */
function readKeys(release: Release, prefix: readonly string[], typed: ValuePath): Set<string> {
    const final = release.trace.final
    const paths = [[...prefix, ...typed]]
    if (prefix.length > 0 && typed[0] === "global") paths.push([...typed])
    const keys = new Set<string>()
    for (const path of paths) {
        const value = valueAt(final, path)
        if (value !== undefined && !isPlainMap(value)) continue
        if (isPlainMap(value)) for (const name of Object.keys(value)) keys.add(name)
        for (const name of knownKeys(release, path).keys()) keys.add(name)
    }
    if (prefix.length > 0 && typed.length === 0 && isPlainMap(valueAt(final, ["global"])))
        keys.add("global")
    return keys
}

function shapeOf(value: unknown): ValueShape {
    return isPlainMap(value) ? "map" : Array.isArray(value) ? "list" : "scalar"
}

function releaseCompletions(release: Release, context: CursorContext): ReleaseCompletion[] {
    if (context.kind === "key")
        return [...knownKeys(release, context.path).values()]
            .filter((key) => !context.siblings.has(key.name))
            .map((key) => keyCompletion(release, context.path, key))
    const parent = context.path.slice(0, -1)
    const name = context.path.at(-1)!
    const key = knownKeys(release, parent).get(name) ?? {
        name,
        default: undefined,
        read: false,
        schema: schemaField(release.chart.schemas, context.path)
    }
    return valueCompletions(release, parent, key)
}

type ReleaseCompletion = Omit<Completion, "replaceFrom" | "indent">

function keyCompletion(release: Release, parent: ValuePath, key: KnownKey): ReleaseCompletion {
    const type = key.schema?.type
    const shape: ValueShape =
        isPlainMap(key.default) || type === "object"
            ? "map"
            : Array.isArray(key.default) || type === "array"
              ? "list"
              : "scalar"
    return {
        kind: "key",
        label: key.name,
        text: /^[\w.\/-]+$/.test(key.name) ? key.name : JSON.stringify(key.name),
        path: [...parent, key.name],
        shape,
        detail: key.default === undefined ? type : preview(key.default, 40),
        documentation: keyMarkdown(release, parent, key)
    }
}

/** The values that the schema of the key allows, `true` and `false` for a boolean, and the chart default. */
function valueCompletions(release: Release, parent: ValuePath, key: KnownKey): ReleaseCompletion[] {
    const values: { value: unknown; detail: string }[] = []
    for (const value of key.schema?.enum ?? [])
        values.push({ value, detail: "allowed by the schema" })
    if (key.schema?.type === "boolean" || typeof key.default === "boolean")
        for (const value of [true, false]) values.push({ value, detail: "boolean" })
    const fallback = key.default
    if (fallback !== undefined && fallback !== null && typeof fallback !== "object")
        values.push({ value: fallback, detail: "chart default" })
    const documentation = keyMarkdown(release, parent, key)
    const seen = new Set<string>()
    return values.flatMap(({ value, detail }) => {
        const label = typeof value === "string" ? value : JSON.stringify(value)
        if (seen.has(label)) return []
        seen.add(label)
        const text = stringify(value, "goYamlV2", { lineWidth: 0 }).trimEnd()
        const path = [...parent, key.name]
        return [{ kind: "value", label, text, path, shape: "scalar", detail, documentation }]
    })
}

/** Describes a key in the documentation beside a suggestion: its schema, its default and whether a template reads it. */
function keyMarkdown(release: Release, parent: ValuePath, key: KnownKey): string {
    const lines = [
        `**${markdownText(release.chart.name)}** ${codeSpan(dottedPath([...parent, key.name]))}`
    ]
    if (key.schema !== undefined) lines.push(...schemaMarkdown(key.schema))
    if (key.default !== undefined)
        lines.push(`$(package) Default: ${codeSpan(preview(key.default, 80))}`)
    if (key.read) lines.push("$(file-code) Read by a template")
    return lines.join("\n\n")
}

const KEY_TYPED = /^(\s*)([\w.\/-]*)$/
const VALUE_TYPED = /^(\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:'"][^:#]*?):[ \t]+([^\s#]*)$/
const MAP_KEY = /^(\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:'"-][^:#]*?):\s*(?:#.*)?$/

/**
 * Reads the key path of the cursor from the indents above it.
 * The cursor may sit on a blank line after the region, where a user starts a new key.
 * Undefined inside a list, a block scalar or a flow collection, where no key completes.
 */
function cursorContext(
    documentText: string,
    regionText: string,
    offset: { lineDelta: number; columnDelta: number },
    position: Position
): CursorContext | undefined {
    const lines = regionText.split("\n")
    const line = position.line - offset.lineDelta
    const documentLine = lineAt(documentText, position.line)
    if (line < 0 || documentLine.length < offset.columnDelta) return undefined
    if (documentLine.slice(0, offset.columnDelta).trim() !== "") return undefined
    if (line >= lines.length - 1) {
        const between = documentText
            .split("\n")
            .slice(offset.lineDelta + lines.length - 1, position.line)
        if (between.some((text) => text.trim() !== "")) return undefined
    }
    const before = documentLine.slice(offset.columnDelta, position.column)
    const key = KEY_TYPED.exec(before)
    const value = key === null ? VALUE_TYPED.exec(before) : null
    if (key === null && value === null) return undefined
    const indent = (key ?? value)![1]!.length
    const parent = ancestors(lines.slice(0, Math.min(line, lines.length)), indent)
    if (parent === undefined) return undefined
    if (value !== null)
        return {
            kind: "value",
            path: [...parent, unquoted(value[2]!)],
            siblings: new Set(),
            start: before.length - value[3]!.length,
            indent
        }
    return {
        kind: "key",
        path: parent,
        siblings: siblings(lines, line, indent),
        start: indent,
        indent
    }
}

/** The keys of the maps that hold a line of the given indent, outermost first. */
function ancestors(above: readonly string[], indent: number): ValuePath | undefined {
    const path: string[] = []
    let inner = indent
    for (let index = above.length - 1; index >= 0 && inner > 0; index--) {
        const text = above[index]!
        if (text.trim() === "" || text.trimStart().startsWith("#")) continue
        const own = indentOf(text)
        if (own >= inner) continue
        const key = MAP_KEY.exec(text)
        if (key === null) return undefined
        path.unshift(unquoted(key[2]!))
        inner = own
    }
    return inner === 0 || path.length === 0 ? path : undefined
}

/** The keys at the same indent as the cursor's line within the map that holds it. */
function siblings(lines: readonly string[], line: number, indent: number): Set<string> {
    const keys = new Set<string>()
    const collect = (step: number) => {
        for (let index = line + step; index >= 0 && index < lines.length; index += step) {
            const text = lines[index]!
            if (text.trim() === "" || text.trimStart().startsWith("#")) continue
            const own = indentOf(text)
            if (own < indent) return
            const key =
                own === indent
                    ? /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:'"-][^:#]*?):/.exec(text)
                    : null
            if (key !== null) keys.add(unquoted(key[1]!))
        }
    }
    collect(-1)
    collect(1)
    return keys
}

function unquoted(key: string): string {
    if (key.startsWith('"')) return JSON.parse(key) as string
    if (key.startsWith("'")) return key.slice(1, -1).replaceAll("''", "'")
    return key
}

function indentOf(text: string): number {
    return text.length - text.trimStart().length
}

function lineAt(documentText: string, line: number): string {
    return documentText.split("\n")[line] ?? ""
}
