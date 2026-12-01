import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { LayerSource, ReleaseSpec } from "./argo"
import type { Dependency, LoadedChart } from "./chart"
import { mergeMaps, parametersData } from "./strvals"
import { coalesce, isPlainMap, type Layer, type Trace, valueAt } from "./coalesce"
import { type SchemaError, schemaErrors, type SchemaField, schemaField, schemaKeys } from "./schema"
import { parseValues, pathKey, splitPathKey, startsWith, type ValuePath } from "./yamlPaths"

/** A release with its layers merged. */
export interface Release {
    spec: ReleaseSpec
    chart: LoadedChart
    trace: Trace
    /** The index in `trace.layers` of the first layer above the chart defaults. */
    firstUserLayer: number
    /** What kept a layer from loading, such as a values file that does not exist. */
    problems: string[]
    /** The keys of the dependencies that a `condition` or the `tags` turn off. */
    disabled: Set<string>
    /** The chart defaults merged, as the values of a release that sets nothing. */
    defaults: Record<string, unknown>
    /** Every path that a template of the chart or a dependency reads through `.Values`, by `pathKey`. */
    readPaths: Set<string>
    /** The final values that a `values.schema.json` of the chart or of a rendered dependency rejects. */
    schemaErrors: SchemaError[]
}

/** Reads a file, from the editor where it holds unsaved changes. */
export type ReadText = (fsPath: string) => string

/** The text of each file read from disk, kept while its modification time and size stay the same. */
const diskTexts = new Map<string, { mtimeMs: number; size: number; text: string }>()

/** Reads a file from disk. A file unchanged since the last read costs a `stat` alone. */
export const readFromDisk: ReadText = (fsPath) => {
    const { mtimeMs, size } = statSync(fsPath)
    const cached = diskTexts.get(fsPath)
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size)
        return cached.text
    const text = readFileSync(fsPath, "utf8")
    diskTexts.set(fsPath, { mtimeMs, size, text })
    return text
}

/** Drops every text that `readFromDisk` kept, for Reload Releases. */
export function forgetDiskTexts(): void {
    diskTexts.clear()
}

export function buildRelease(
    spec: ReleaseSpec,
    chart: LoadedChart,
    readText: ReadText = readFromDisk
): Release {
    const problems: string[] = []
    // Helm parses each --set into the values that the user layers below merge to. Chart defaults stay out of them.
    let below: Record<string, unknown> = {}
    const userLayers = spec.layers.flatMap((source) => {
        const layer = loadLayer(source, problems, readText, below)
        if (layer === undefined) return []
        if (isPlainMap(layer.data)) below = mergeMaps(below, layer.data)
        return [layer]
    })
    let trace = coalesce([...chart.layers, ...userLayers])
    const disabled = disabledDependencies(chart, trace.final)
    const defaults = chart.layers.filter(
        (_, index) =>
            !chart.dependencies.some(
                (dependency) => dependency.layerIndex === index && disabled.has(dependency.key)
            )
    )
    if (disabled.size > 0) trace = coalesce([...defaults, ...userLayers])
    const schemas = chart.schemas.filter((schema) => !disabled.has(schema.prefix.join(".")))
    return {
        spec,
        chart,
        trace,
        firstUserLayer: defaults.length,
        disabled,
        problems,
        defaults: coalesce(defaults).final,
        readPaths: templateReads(chart),
        schemaErrors: schemaErrors(schemas, trace.final, problems)
    }
}

/** Whether a path leads to a folder, which Helm refuses as a file with `is a directory`. */
function isFolder(fsPath: string): boolean {
    return statSync(fsPath, { throwIfNoEntry: false })?.isDirectory() === true
}

function loadLayer(
    source: LayerSource,
    problems: string[],
    readText: ReadText,
    below: Record<string, unknown>
): Layer | undefined {
    switch (source.kind) {
        case "file": {
            if (source.fsPath === undefined || !existsSync(source.fsPath)) {
                if (source.optional === true && source.fsPath !== undefined) return undefined
                problems.push(`${source.raw}: ${source.problem ?? "the file does not exist"}`)
                return undefined
            }
            if (isFolder(source.fsPath)) {
                problems.push(`${source.raw}: the path leads to a folder`)
                return undefined
            }
            const parsed = parseValues(readText(source.fsPath))
            for (const error of parsed.errors) problems.push(`${source.label}: ${error}`)
            return {
                kind: "file",
                label: source.label,
                fsPath: source.fsPath,
                offset: undefined,
                data: parsed.data ?? {},
                sites: parsed.sites
            }
        }
        case "inline": {
            const parsed = parseValues(source.text)
            for (const error of parsed.errors) problems.push(`${source.label}: ${error}`)
            return {
                kind: "inline",
                label: source.label,
                fsPath: source.fsPath,
                offset: source.offset,
                data: parsed.data ?? {},
                sites: parsed.sites
            }
        }
        case "object":
            return {
                kind: "object",
                label: source.label,
                fsPath: source.fsPath,
                offset: undefined,
                data: source.data,
                sites: source.sites
            }
        case "parameters": {
            const parameters = source.parameters.flatMap((parameter) => {
                if (parameter.file === undefined) return [parameter]
                if (!existsSync(parameter.file)) {
                    problems.push(`${source.label}: ${parameter.name}: the file does not exist`)
                    return []
                }
                if (isFolder(parameter.file)) {
                    problems.push(`${source.label}: ${parameter.name}: the path leads to a folder`)
                    return []
                }
                return [{ ...parameter, value: readText(parameter.file), forceString: true }]
            })
            const { data, refused } = parametersData(parameters, below)
            for (const { name, reason } of refused)
                problems.push(`${source.label}: Helm refuses ${name} (${reason})`)
            return {
                kind: "parameters",
                label: source.label,
                fsPath: source.fsPath,
                offset: undefined,
                data,
                sites: source.sites
            }
        }
    }
}

/**
 * The keys of the dependencies that do not render, from the values that the layers of every dependency merge to.
 * The dependencies of a dependency that does not render stay off as well.
 */
function disabledDependencies(chart: LoadedChart, values: unknown): Set<string> {
    const off = chart.dependencies.filter((dependency) => !isEnabled(chart, dependency, values))
    return new Set(
        chart.dependencies
            .filter((dependency) => off.some((each) => startsWith(dependency.path, each.path)))
            .map((dependency) => dependency.key)
    )
}

/**
 * Decides as Helm does whether a dependency renders.
 * The first `condition` path that holds a boolean decides.
 * Without one, a dependency renders when one of its tags is true or none of them is false.
 */
function isEnabled(chart: LoadedChart, dependency: Dependency, values: unknown): boolean {
    for (const condition of dependency.conditions) {
        const value = valueAt(values, condition.split("."))
        if (typeof value === "boolean") return value
    }
    const tags = dependency.tags.map((tag) => tagValue(chart, dependency, values, tag))
    return tags.includes(true) || !tags.includes(false)
}

/**
 * Reads a tag of a dependency from `tags` at the top of the values.
 * For a dependency of a dependency, Helm falls back to `tags` in the defaults of each chart above it, the outermost first.
 */
function tagValue(
    chart: LoadedChart,
    dependency: Dependency,
    values: unknown,
    tag: string
): unknown {
    const ancestors = chart.dependencies
        .filter(
            (each) =>
                each.path.length < dependency.path.length && startsWith(dependency.path, each.path)
        )
        .sort((a, b) => a.path.length - b.path.length)
    let value = valueAt(values, ["tags", tag])
    for (const ancestor of ancestors)
        value ??= valueAt(chart.layers[ancestor.layerIndex]!.data, [...ancestor.path, "tags", tag])
    return value
}

export const VALUES_READ = /\$?\.Values((?:\.[A-Za-z_][\w]*)+)/g

/** Collects the `.Values` paths that the templates of a chart and its dependencies read. */
function templateReads(chart: LoadedChart): Set<string> {
    const paths = new Set<string>()
    const scan = (dir: string, prefix: ValuePath) => {
        for (const file of templateFiles(join(dir, "templates"))) {
            const text = readFileSync(file, "utf8")
            for (const match of text.matchAll(VALUES_READ)) {
                const path = match[1]!.slice(1).split(".")
                paths.add(pathKey([...prefix, ...path]))
                if (path[0] === "global") paths.add(pathKey(path))
            }
        }
    }
    scan(chart.dir, [])
    for (const dependency of chart.dependencies) scan(dependency.dir, dependency.path)
    return paths
}

/** Lists the YAML, `.tpl`, `.txt` and JSON files under `dir`, in every folder below it. */
export function templateFiles(dir: string): string[] {
    if (!existsSync(dir)) return []
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) return templateFiles(path)
        return /\.(ya?ml|tpl|txt|json)$/.test(name) ? [path] : []
    })
}

/**
 * True if `path` has no default in the chart, no template that reads it and no entry in a schema.
 * Such a key changes nothing in the release and most likely carries a typo or an outdated name.
 * A key under a default that holds an empty map or a scalar counts as known, since such a default takes keys of any name.
 * A read of the path or a key inside it counts as known.
 * A read of an ancestor that no template reads deeper counts as known too.
 * Such a template hands the whole map on, as `{{- with .Values.probe }}{{ toYaml . }}` does.
 */
export function isUnknownKey(release: Release, path: ValuePath): boolean {
    const { readPaths } = release
    for (let length = path.length - 1; length > 0; length--) {
        const ancestor = pathKey(path.slice(0, length))
        if (readPaths.has(ancestor) && !readsBelow(readPaths, ancestor)) return false
    }
    if (chartDefault(release, path) !== undefined) return false
    const key = pathKey(path)
    if (readPaths.has(key) || readsBelow(readPaths, key)) return false
    if (schemaField(release.chart.schemas, path) !== undefined) return false
    for (let length = path.length - 1; length >= 0; length--) {
        const ancestor = chartDefault(release, path.slice(0, length))
        if (ancestor === undefined) continue
        return isPlainMap(ancestor) && Object.keys(ancestor).length > 0
    }
    return false
}

/**
 * The value that the chart defaults of a release give `path`, or undefined where they leave it unset.
 * The values of the parent chart win over the defaults of a dependency, as in Helm.
 * A null default leaves the key unset but still names it, so it comes back as null.
 */
export function chartDefault(release: Release, path: ValuePath): unknown {
    const merged = valueAt(release.defaults, path)
    if (merged !== undefined) return merged
    const named = release.trace.layers
        .slice(0, release.firstUserLayer)
        .some((layer) => valueAt(layer.data, path) === null)
    return named ? null : undefined
}

/** What the chart knows about one key: its default, whether a template reads it and what its schema says. */
export interface KnownKey {
    name: string
    default: unknown
    read: boolean
    schema: SchemaField | undefined
}

/** The keys inside the map at `parent` that the chart defaults, reads or describes in a schema, by name. */
export function knownKeys(release: Release, parent: ValuePath): Map<string, KnownKey> {
    const keys = new Map<string, KnownKey>()
    const known = (name: string) => {
        let key = keys.get(name)
        if (key === undefined) {
            const path = [...parent, name]
            key = {
                name,
                default: chartDefault(release, path),
                read: false,
                schema: schemaField(release.chart.schemas, path)
            }
            keys.set(name, key)
        }
        return key
    }
    for (const layer of release.trace.layers.slice(0, release.firstUserLayer)) {
        const map = valueAt(layer.data, parent)
        if (isPlainMap(map)) for (const name of Object.keys(map)) known(name)
    }
    const parentKey = pathKey(parent)
    for (const read of release.readPaths) {
        const segments = splitPathKey(read)
        if (segments.length === parent.length + 1 && pathKey(segments.slice(0, -1)) === parentKey)
            known(segments.at(-1)!).read = true
    }
    for (const name of schemaKeys(release.chart.schemas, parent)) known(name)
    return keys
}

function readsBelow(readPaths: Set<string>, key: string): boolean {
    const prefix = key + "\u0000"
    for (const read of readPaths) if (read.startsWith(prefix)) return true
    return false
}

/** The user-set leaf paths that `isUnknownKey` flags, highest-level key first. */
export function unknownKeys(release: Release): ValuePath[] {
    const flagged: ValuePath[] = []
    for (const [key, settings] of release.trace.settings) {
        if (!settings.some((setting) => setting.layerIndex >= release.firstUserLayer)) continue
        const path = splitPathKey(key)
        if (flagged.some((parent) => parent.every((segment, index) => path[index] === segment)))
            continue
        if (isUnknownKey(release, path)) flagged.push(path)
    }
    return flagged
}

/**
 * Drops each release that another release of the list renders, such as an Argo CD Application that the chart of another Application holds.
 * The release that renders it stands for it in the release picker.
 */
export function outermost<T extends { spec: { id: string } }>(releases: readonly T[]): T[] {
    return releases.filter(
        (release) => !releases.some((other) => release.spec.id.startsWith(`${other.spec.id}>`))
    )
}
