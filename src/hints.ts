import { basename, dirname, join, sep } from "node:path"
import type { ReleaseSpec } from "./argo"
import { isPlainMap, type Layer, sameValue, settingOf, settingsAt, valueAt } from "./coalesce"
import { chartDefault, isUnknownKey, type Release, VALUES_READ } from "./release"
import { countOf } from "./text"
import { revisionName } from "./revision"
import {
    type KeySite,
    pathKey,
    type Position,
    shifted,
    splitPathKey,
    type ValuePath
} from "./yamlPaths"
import { isInside, pathFrom, sameFile } from "./paths"

export type HintKind = "overridden" | "deleted" | "replaced" | "default" | "unknown" | "final"

/** Whether a hint or a hover describes a key that a layer sets or a `.Values` read of a template. */
export type TargetSpot = "key" | "read"

/** A note that the editor shows at one place in a file. */
export interface Hint {
    /** Where the key or the `.Values` read that the hint describes begins. */
    start: Position
    position: Position
    kind: HintKind
    on: TargetSpot
    label: string
    release: Release
    path: ValuePath
}

/** Where one layer sets one path, in the coordinates of the file that holds it. */
export interface SettingSite {
    release: Release
    layerIndex: number
    path: ValuePath
    key: Position
    valueEnd: Position | undefined
}

/** A key or a `.Values` read under the cursor, with the span of its line that names it: the key alone, or the whole `.Values` path. */
export interface Target {
    release: Release
    path: ValuePath
    on: TargetSpot
    start: Position
    end: Position
}

/** Lists every key that some layer of `releases` sets in the file at `fsPath`. */
export function settingSites(fsPath: string, releases: readonly Release[]): SettingSite[] {
    const sites: SettingSite[] = []
    for (const release of releases) {
        release.trace.layers.forEach((layer, layerIndex) => {
            if (!sameFile(layer.fsPath, fsPath)) return
            if (layer.kind === "inline" && layer.offset === undefined) return
            for (const [key, site] of layer.sites)
                sites.push(placed(release, layerIndex, key, site, layer))
        })
    }
    return sites
}

/**
 * Where the winning user layer sets `path`, or the nearest map around it where no user layer sets the path itself.
 * Undefined where the chart defaults alone set it, or where the layer sits in no file.
 */
export function winningUserSite(release: Release, path: ValuePath): SettingSite | undefined {
    for (let length = path.length; length > 0; length--) {
        const key = pathKey(path.slice(0, length))
        const setting = settingsAt(release.trace, path.slice(0, length)).at(-1)
        if (setting === undefined || setting.layerIndex < release.firstUserLayer) continue
        const layer = release.trace.layers[setting.layerIndex]!
        const site = layer.sites.get(key)
        if (layer.fsPath === undefined || site === undefined) continue
        if (layer.kind === "inline" && layer.offset === undefined) continue
        return placed(release, setting.layerIndex, key, site, layer)
    }
    return undefined
}

function placed(
    release: Release,
    layerIndex: number,
    key: string,
    site: KeySite,
    layer: Layer
): SettingSite {
    return {
        release,
        layerIndex,
        path: splitPathKey(key),
        key: shifted(site.key, layer.offset),
        valueEnd: site.valueEnd === undefined ? undefined : shifted(site.valueEnd, layer.offset)
    }
}

/**
 * Builds the hints for the values that `releases` read from the file at `fsPath`.
 * A setting that a later layer overrides, replaces or deletes names that layer and the final value.
 * A user setting equal to the chart default says so.
 * A key without a default in the chart and without a template that reads it gets flagged.
 * Several releases reading one file each prefix their hints with their title, which tells releases of one name apart.
 * A file that feeds several layers of one release, such as the chart's `values.yaml` listed again under `valueFiles`, gets the hints of its last layer.
 * In a template that renders an Application, a key whose value a template action writes shows the final value of that Application.
 * `text` holds the file as the editor shows it.
 */
export function valueHints(
    fsPath: string,
    releases: readonly Release[],
    workspacePath: WorkspacePath = absolute,
    text?: string
): Hint[] {
    const lines = text?.split("\n")
    const sites = lastLayerSites(settingSites(fsPath, releases))
    const names = new Set(sites.map((site) => site.release.spec.id))
    const prefix = (release: Release) => (names.size > 1 ? `${releaseTitle(release.spec)}: ` : "")
    const hints: Hint[] = []
    for (const site of sites) {
        const { release, layerIndex, path } = site
        const setting = settingOf(release.trace, layerIndex, path)
        if (setting === undefined) continue
        const by =
            setting.byLayerIndex === undefined
                ? ""
                : layerName(release.trace.layers[setting.byLayerIndex]!, workspacePath, fsPath)
        const final = valueAt(release.trace.final, path)
        const at = site.valueEnd ?? { line: site.key.line, column: Number.MAX_SAFE_INTEGER }
        const add = (kind: HintKind, label: string) =>
            hints.push({
                start: site.key,
                position: at,
                kind,
                on: "key",
                label: prefix(release) + label,
                release,
                path
            })
        if (setting.status === "overridden")
            add(
                "overridden",
                sameValue(final, setting.value)
                    ? `also set by ${by}`
                    : `overridden: ${preview(final)} by ${by}`
            )
        else if (setting.status === "deleted") add("deleted", `deleted by ${by}`)
        else if (setting.status === "replaced") add("replaced", `replaced by ${by}`)
        else if (layerIndex >= release.firstUserLayer) {
            if (isUnknownKey(release, path)) {
                add("unknown", "unknown to the chart")
                continue
            }
            const isDefault =
                !isPlainMap(setting.value) &&
                !defaultFromFile(release, path, fsPath) &&
                equalsDefault(release, path, setting.value)
            if (release.spec.parent !== undefined && printedByAction(lines, site))
                add("final", isDefault ? `${preview(final)} (= chart default)` : preview(final))
            else if (isDefault) add("default", "= chart default")
        }
    }
    return hints
}

/**
 * Whether a template action prints the value of a scalar site, such as `pullPolicy: {{ include "web.pullPolicy" . }}`, whose text hides the rendered value.
 * An action that reads `.Values` has the hint of that read already.
 */
function printedByAction(lines: readonly string[] | undefined, site: SettingSite): boolean {
    if (lines === undefined || site.valueEnd === undefined) return false
    if (site.valueEnd.line !== site.key.line) return false
    const value = lines[site.key.line]?.slice(site.key.column, site.valueEnd.column) ?? ""
    return value.includes("{{") && !new RegExp(VALUES_READ.source).test(value)
}

/** Keeps one site per release and key: the one of the highest layer. */
function lastLayerSites(sites: readonly SettingSite[]): SettingSite[] {
    const last = new Map<string, SettingSite>()
    for (const site of sites) {
        const place = `${site.release.spec.id}\0${site.key.line}:${site.key.column}`
        const kept = last.get(place)
        if (kept === undefined || site.layerIndex > kept.layerIndex) last.set(place, site)
    }
    return [...last.values()]
}

/** Whether a chart layer read from `fsPath` sets `path`, which makes a user layer of the same file equal to the default by construction. */
function defaultFromFile(release: Release, path: ValuePath, fsPath: string): boolean {
    return settingsAt(release.trace, path).some(
        (setting) =>
            setting.layerIndex < release.firstUserLayer &&
            sameFile(release.trace.layers[setting.layerIndex]!.fsPath, fsPath)
    )
}

/**
 * Builds a hint with the final value after each `.Values` path that a template of a release reads.
 * `firstLine` names the line of the file that `text` starts at.
 */
export function templateHints(
    fsPath: string,
    text: string,
    releases: readonly Release[],
    firstLine = 0
): Hint[] {
    const hints: Hint[] = []
    const templated = releases.filter((release) => templatePrefix(fsPath, release) !== undefined)
    const lines = text.split("\n")
    for (const release of templated) {
        const prefix = templatePrefix(fsPath, release)!
        lines.forEach((line, index) => {
            const lineIndex = firstLine + index
            for (const match of line.matchAll(VALUES_READ)) {
                const path = templateReadPath(release, prefix, match[1]!.slice(1).split("."))
                const final = valueAt(release.trace.final, path)
                const name = templated.length > 1 ? `${releaseTitle(release.spec)}: ` : ""
                hints.push({
                    start: { line: lineIndex, column: match.index },
                    position: { line: lineIndex, column: match.index + match[0].length },
                    kind: "final",
                    on: "read",
                    label: `${name}${preview(final)}`,
                    release,
                    path
                })
            }
        })
    }
    return hints
}

/**
 * Finds what the cursor at `position` points at on `lineText`: a key that a layer sets, or a `.Values` read of a template.
 * The order of `releases` carries over to the targets.
 * A key covers its value as well, so that the cursor over the value finds it.
 * A `.Values` read inside the value of a key wins over the key, so that the cursor names one path.
 */
export function targetsAt(
    fsPath: string,
    lineText: string,
    position: Position,
    releases: readonly Release[]
): Target[] {
    const found: { target: Target; width: number }[] = []
    const add = (target: Target, coverEnd: Position) => {
        if (position.column >= target.start.column && position.column <= coverEnd.column)
            found.push({ target, width: coverEnd.column - target.start.column })
    }
    for (const release of releases) {
        for (const site of settingSites(fsPath, [release])) {
            if (site.key.line !== position.line) continue
            const valueEnd = Math.min(siteEnd(site).column, lineText.length)
            const end = {
                line: position.line,
                column: keyEnd(lineText, site.key.column) ?? valueEnd
            }
            add(
                { release, path: site.path, on: "key", start: site.key, end },
                { line: position.line, column: valueEnd }
            )
        }
        for (const hint of templateHints(fsPath, lineText, [release], position.line))
            add(
                { release, path: hint.path, on: "read", start: hint.start, end: hint.position },
                hint.position
            )
    }
    const narrowest = Math.min(...found.map((entry) => entry.width))
    return found.filter((entry) => entry.width === narrowest).map((entry) => entry.target)
}

/** Where the YAML key that starts at `column` ends, before its colon, or undefined where no colon follows it. */
function keyEnd(lineText: string, column: number): number | undefined {
    const key = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:][^:]*?)(?=\s*:(?:\s|$))/.exec(
        lineText.slice(column)
    )
    return key === null ? undefined : column + key[0].length
}

/** The key that the values of the chart holding `fsPath` sit under, or undefined for a file outside the templates of the release. */
export function templatePrefix(fsPath: string, release: Release): string[] | undefined {
    if (inTemplates(fsPath, release.chart.dir)) return []
    const dependency = release.chart.dependencies.find(
        (candidate) => !release.disabled.has(candidate.key) && inTemplates(fsPath, candidate.dir)
    )
    return dependency === undefined ? undefined : [...dependency.path]
}

/**
 * The path in the values of `release` that a `.Values` read names in a template under `prefix`.
 * A read of `global` takes the top-level `global` where that sets the path, since helm hands each dependency the globals of its parents.
 */
export function templateReadPath(
    release: Release,
    prefix: readonly string[],
    read: ValuePath
): ValuePath {
    const own = [...prefix, ...read]
    if (read[0] !== "global" || valueAt(release.trace.final, read) === undefined) return own
    return read
}

function inTemplates(fsPath: string, chartDir: string): boolean {
    return isInside(fsPath, join(chartDir, "templates"))
}

/** The end of a setting on its key line: the end of a scalar value, or the end of the line for a map or a list. */
export function siteEnd(site: SettingSite): Position {
    return site.valueEnd !== undefined && site.valueEnd.line === site.key.line
        ? site.valueEnd
        : { line: site.key.line, column: Number.MAX_SAFE_INTEGER }
}

/** A `file://` link to the line where the layer at `layerIndex` sets `path`, or undefined where it sets nothing. */
export function siteLink(
    release: Release,
    layerIndex: number,
    path: ValuePath
): string | undefined {
    const layer = release.trace.layers[layerIndex]!
    const site = layer.sites.get(pathKey(path))
    if (layer.fsPath === undefined || site === undefined) return undefined
    const key = shifted(site.key, layer.offset)
    return `${fileLink(layer.fsPath)}#L${key.line + 1}`
}

/**
 * Builds the `file:` URI of a path, the way `vscode.Uri.file` writes it, for a link in a hover.
 * `separator` names the separator of the platform: `\` turns `c:\a b#.yaml` into `file:///c:/a%20b%23.yaml`.
 */
export function fileLink(fsPath: string, separator: string = sep): string {
    const segments = (separator === "\\" ? fsPath.replaceAll("\\", "/") : fsPath).split("/")
    const path = segments
        .map((segment, index) =>
            index === 0 && /^[a-z]:$/i.test(segment) ? segment : encodeURIComponent(segment)
        )
        .join("/")
    return `file://${path.startsWith("/") ? "" : "/"}${path}`
}

function equalsDefault(release: Release, path: ValuePath, value: unknown): boolean {
    const fallback = chartDefault(release, path)
    return fallback !== undefined && sameValue(fallback, value)
}

/** Names a file by its path from the workspace folder that holds it, such as `vscode.workspace.asRelativePath` gives. */
export type WorkspacePath = (fsPath: string) => string

const absolute: WorkspacePath = (fsPath) => fsPath

/**
 * Names a layer on screen: a values file by its workspace path, a layer without a file (`helm.values`) by its label.
 * Given `fromFile`, a values file takes its path from the folder of that file where that path runs shorter.
 * A file beside `fromFile` then keeps its bare name, and a file far off reads without a row of `../`.
 */
export function layerName(
    layer: Layer,
    workspacePath: WorkspacePath = absolute,
    fromFile?: string
): string {
    if (layer.kind !== "file" || layer.fsPath === undefined) return layer.label
    const fromRoot = workspacePath(layer.fsPath)
    if (fromFile === undefined) return fromRoot
    const fromHere = pathFrom(dirname(fromFile), layer.fsPath)
    return fromHere.length < fromRoot.length ? fromHere : fromRoot
}

/** Names a release after the releases whose charts render it, each with the place that tells it apart from releases of the same name. */
export function releaseTitle(spec: { name: string; parent?: ReleaseSpec; place?: string }): string {
    const own = spec.place === undefined ? spec.name : `${spec.name} (${spec.place})`
    return spec.parent === undefined ? own : `${releaseTitle(spec.parent)} > ${own}`
}

/**
 * Names the chart of a release with its version, such as `web 1.2.0`.
 * A chart from a folder of a Git source adds the revision that the source names, such as `web 0.0.0 @ v1.2.*`, since a chart in Git often keeps one version for every revision.
 * A source that names no revision adds nothing, since the checkout that the chart comes from may sit on any revision.
 */
export function chartTitle(release: Release): string {
    const own = `${release.chart.name} ${release.chart.version}`
    const ref = release.spec.chart
    const revision =
        ref.kind === "directory" && ref.revision !== undefined
            ? revisionName(ref.revision)
            : undefined
    return revision === undefined ? own : `${own} @ ${revision}`
}

/** How many renders lie between a release and the release at the top of its chain. */
function depthOf(spec: ReleaseSpec): number {
    return spec.parent === undefined ? 0 : depthOf(spec.parent) + 1
}

/**
 * Gives each release whose title another release shares a place: the part of the path of its description that the others lack.
 * The `platform` releases of `clusters/staging/platform.yaml` and `clusters/production/platform.yaml` get the places `staging` and `production`.
 * The releases at the top of a chain get their places first, since the title of a rendered Application holds the title of its parent.
 */
export function placeReleases(specs: readonly ReleaseSpec[]): void {
    for (const spec of specs) spec.place = undefined
    const byDepth = [...specs].sort((a, b) => depthOf(a) - depthOf(b))
    let index = 0
    while (index < byDepth.length) {
        const depth = depthOf(byDepth[index]!)
        const groups = new Map<string, ReleaseSpec[]>()
        for (; index < byDepth.length && depthOf(byDepth[index]!) === depth; index++) {
            const spec = byDepth[index]!
            const title = releaseTitle(spec)
            groups.set(title, [...(groups.get(title) ?? []), spec])
        }
        for (const group of groups.values()) {
            if (group.length < 2) continue
            const places = distinctParts(
                group.map((spec) => ({ file: spec.appFile, line: spec.appLine }))
            )
            group.forEach((spec, at) => {
                spec.place = places[at]
            })
        }
    }
}

/**
 * Cuts the leading folders and the trailing path parts that every path shares.
 * Two releases in one file get the file name and line.
 */
function distinctParts(starts: readonly { file: string; line: number }[]): string[] {
    const segments = starts.map((start) => start.file.split(sep))
    const first = segments[0]!
    const shortest = Math.min(...segments.map((parts) => parts.length))
    const sharedAt = (index: (parts: string[]) => number) =>
        segments.every((parts) => parts[index(parts)] === first[index(first)])
    let head = 0
    while (head < shortest && sharedAt(() => head)) head++
    let tail = 0
    while (tail < shortest - head && sharedAt((parts) => parts.length - 1 - tail)) tail++
    const parts = segments.map((path) => path.slice(head, path.length - tail).join("/"))
    return parts.map((part, index) => {
        const start = starts[index]!
        if (part === "") return `${basename(start.file)}:${start.line + 1}`
        return parts.indexOf(part) === parts.lastIndexOf(part) ? part : `${part}:${start.line + 1}`
    })
}

/** Shows a value in one short line: a string bare, a map by its first keys, a list by its size. */
export function preview(value: unknown, width = 40): string {
    if (value === undefined) return "unset"
    if (Array.isArray(value))
        return value.length === 0 ? "[]" : `[${countOf(value.length, "item")}]`
    if (isPlainMap(value)) {
        const keys = Object.keys(value)
        return keys.length === 0 ? "{}" : `{${keyList(keys, width - 2)}}`
    }
    const text = typeof value === "string" ? (value === "" ? '""' : value) : JSON.stringify(value)
    const line = text.split("\n")[0]!
    return line.length > width || line !== text ? line.slice(0, width - 1) + "…" : line
}

/**
 * Names the first `keys` that fit in `room` characters and counts the ones it leaves out, such as `web, api, 3 more`.
 * A first key too long for the room leaves the count of keys alone.
 */
function keyList(keys: readonly string[], room: number): string {
    for (let shown = Math.min(keys.length, room); shown > 0; shown--) {
        const rest = keys.length - shown
        const names = keys.slice(0, shown).map((key) => (key === "" ? '""' : key))
        const text = [...names, ...(rest > 0 ? [`${rest} more`] : [])].join(", ")
        if (text.length <= room) return text
    }
    return countOf(keys.length, "key")
}
