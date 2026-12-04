import {
    type KeySite,
    type Offset,
    pathKey,
    splitPathKey,
    type ValuePath
} from "./yamlPaths"

export type LayerKind = "chart" | "subchart" | "file" | "inline" | "object" | "parameters"

/** One source of values, in the order that Helm applies them. */
export interface Layer {
    kind: LayerKind
    /** What the editor shows for the layer, such as `values.yaml` or `helm.values`. */
    label: string
    /** The file that holds the layer. Undefined for parameters built from no file. */
    fsPath: string | undefined
    /** Moves a site of an inline layer to its place in `fsPath`. */
    offset: Offset | undefined
    data: unknown
    sites: Map<string, KeySite>
}

/**
 * What became of a setting in the final values.
 * `merged` marks a map that merges with the maps of other layers at its path, each of which adds keys to the final map.
 */
export type SettingStatus = "wins" | "merged" | "overridden" | "replaced" | "deleted"

/** What one layer sets at one path. */
export interface Setting {
    layerIndex: number
    value: unknown
    status: SettingStatus
    /** The layer whose setting took this one's place. Undefined for a setting that wins. */
    byLayerIndex: number | undefined
}

export interface Trace {
    layers: readonly Layer[]
    final: Record<string, unknown>
    /** The settings of every path in layer order, by `pathKey`. A map counts as a setting of its own path. */
    settings: Map<string, Setting[]>
    /** Paths where a layer put a map in place of a scalar or the reverse, which Helm warns about. */
    typeChanges: string[]
}

/**
 * Merges the layers as `CoalesceValues` of Helm does and records which layer set each path.
 * Helm keeps it in `pkg/chart/common/util` from helm 4 on, in `pkg/chartutil` before.
 * A map merges into the map below it key by key.
 * A scalar or a list replaces whatever sat at its path, a whole map included.
 * A null deletes the key, the defaults below it included. A null in the chart defaults leaves the key unset.
 */
export function coalesce(layers: readonly Layer[]): Trace {
    const final: Record<string, unknown> = {}
    const origin = originTree()
    const settings = new Map<string, Setting[]>()
    const typeChanges: string[] = []

    const apply = (
        layerIndex: number,
        target: Record<string, unknown>,
        data: unknown,
        path: string[]
    ) => {
        if (!isPlainMap(data)) return
        for (const [key, value] of Object.entries(data)) {
            const childPath = [...path, key]
            const childKey = pathKey(childPath)
            record(settings, childKey, layerIndex, value)
            const before = ownValue(target, key)
            if (isPlainMap(value)) {
                const scalarBefore = before !== undefined && before !== null && !isPlainMap(before)
                if (scalarBefore) typeChanges.push(childKey)
                // A null below this map keeps no say in the path once the map fills it.
                if (scalarBefore || originAt(origin, childPath) !== undefined)
                    replaceSubtree(origin, childPath, undefined)
                const child = isPlainMap(before) ? before : {}
                setOwn(target, key, child)
                apply(layerIndex, child, value, childPath)
                continue
            }
            if (isPlainMap(before) && value !== null) typeChanges.push(childKey)
            replaceSubtree(origin, childPath, layerIndex)
            if (value === null) {
                delete target[key]
                continue
            }
            setOwn(target, key, value)
        }
    }

    layers.forEach((layer, index) => apply(index, final, layer.data, []))
    settle(settings, origin, final)
    return { layers, final, settings, typeChanges }
}

function record(settings: Map<string, Setting[]>, key: string, layerIndex: number, value: unknown) {
    let list = settings.get(key)
    if (list === undefined) {
        list = []
        settings.set(key, list)
    }
    list.push({ layerIndex, value, status: "wins", byLayerIndex: undefined })
}

/**
 * The layer that set each scalar, list or null now in the final values.
 * A tree of paths drops the origins below a key without a scan of every path.
 */
interface OriginNode {
    layer: number | undefined
    children: Map<string, OriginNode>
}

function originTree(): OriginNode {
    return { layer: undefined, children: new Map() }
}

/** The layer that set `path` itself, if any. */
function originAt(origin: OriginNode, path: ValuePath): number | undefined {
    let node: OriginNode | undefined = origin
    for (const segment of path) {
        node = node.children.get(segment)
        if (node === undefined) return undefined
    }
    return node.layer
}

/** Drops the origins inside `path` and gives `path` itself the layer that sets it, if any. */
function replaceSubtree(origin: OriginNode, path: ValuePath, layerIndex: number | undefined) {
    let node = origin
    for (const segment of path) {
        let child = node.children.get(segment)
        if (child === undefined) {
            child = originTree()
            node.children.set(segment, child)
        }
        node = child
    }
    node.children.clear()
    node.layer = layerIndex
}

/**
 * Marks each setting with the layer that decides its path in the end.
 * A map that reaches the final map merges with the other maps that do. One such map alone decides its path.
 */
function settle(
    settings: Map<string, Setting[]>,
    origin: OriginNode,
    final: Record<string, unknown>
) {
    for (const [key, list] of settings) {
        const path = splitPathKey(key)
        const present = valueAt(final, path) !== undefined
        const finalIsMap = isPlainMap(valueAt(final, path))
        // A map that a later map replaced a scalar with has no origin. The last setting decides it.
        const decider = decidingLayer(origin, path) ?? list.at(-1)!.layerIndex
        const lastReplacing = list.map((setting) => isPlainMap(setting.value)).lastIndexOf(false)
        const merging = finalIsMap
            ? list.filter((setting, index) => index > lastReplacing && isPlainMap(setting.value))
            : []
        for (const [index, setting] of list.entries()) {
            if (merging.includes(setting)) {
                if (merging.length > 1) setting.status = "merged"
                continue
            }
            if (isPlainMap(setting.value) && finalIsMap) {
                // A scalar, a list or a null above this map dropped its keys before a later map took the path.
                setting.status = "replaced"
                setting.byLayerIndex = list
                    .slice(index)
                    .find((later) => !isPlainMap(later.value))!.layerIndex
                continue
            }
            if (decider === setting.layerIndex) continue
            if (!present) setting.status = "deleted"
            else setting.status = originAt(origin, path) !== undefined ? "overridden" : "replaced"
            setting.byLayerIndex = decider
        }
    }
}

/** The layer that set `path` itself or the nearest of its ancestors that holds a scalar, a list or a null. */
function decidingLayer(origin: OriginNode, path: ValuePath): number | undefined {
    let found: number | undefined
    let node: OriginNode | undefined = origin
    for (const segment of path) {
        node = node.children.get(segment)
        if (node === undefined) break
        found = node.layer ?? found
    }
    return found
}

/** The value under `path`. Undefined where a key is missing, a member that every object inherits such as `toString` included. */
export function valueAt(data: unknown, path: ValuePath): unknown {
    let current = data
    for (const segment of path) {
        if (!isPlainMap(current)) return undefined
        current = ownValue(current, segment)
    }
    return current
}

export function isPlainMap(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The value under `key` of `map`. Undefined for a member that every object inherits, such as `toString` or `__proto__`. */
export function ownValue<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
    return Object.hasOwn(map, key) ? map[key] : undefined
}

/** Writes `value` under `key` of `map` as a key of its own, since an assignment to `__proto__` would replace the prototype of `map`. */
export function setOwn<T>(map: Record<string, T>, key: string, value: NoInfer<T>): void {
    Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true })
}

/** Writes each key of `source` into `target` through `setOwn`. */
export function assignOwn<T>(target: Record<string, T>, source: Readonly<Record<string, T>>): void {
    for (const [key, value] of Object.entries(source)) setOwn(target, key, value)
}

/**
 * Merges the values of `over` into `base`.
 * A map merges key by key. Any other value replaces, a null and a list included.
 * Helm merges its `--values` files this way: `MergeMaps` of `pkg/chart/v2/loader` in helm 4, `mergeMaps` of `pkg/cli/values` in helm 3.
 * Argo CD merges the parameters of a matrix and a merge generator under `goTemplate` with `mergo.Merge` and `mergo.WithOverride`, which merge the same way.
 * Helmfile merges the entries of one `values:` list (`mapMerge` in `pkg/state/envvals_loader.go`) and the top-level `values:` of each part (`LoadEnvValues`) the same way.
 */
export function mergeMaps(
    base: Record<string, unknown>,
    over: Record<string, unknown>
): Record<string, unknown> {
    const merged = { ...base }
    for (const [key, value] of Object.entries(over)) {
        const below = ownValue(merged, key)
        setOwn(
            merged,
            key,
            isPlainMap(value) && isPlainMap(below) ? mergeMaps(below, value) : value
        )
    }
    return merged
}

/**
 * Whether two values hold the same data, as Helm would render them.
 * Two maps match whatever the order of their keys, since `toYaml` sorts the keys of a map.
 * Two lists match item by item, in order.
 */
export function sameValue(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
        return a.every((item, index) => sameValue(item, b[index]))
    }
    if (isPlainMap(a) || isPlainMap(b)) {
        if (!isPlainMap(a) || !isPlainMap(b)) return false
        const keys = Object.keys(a)
        if (keys.length !== Object.keys(b).length) return false
        return keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
    }
    return a === b
}

/** What each layer that sets `path` sets there, lowest layer first. Empty where no layer sets the path itself. */
export function settingsAt(trace: Trace, path: ValuePath): readonly Setting[] {
    return trace.settings.get(pathKey(path)) ?? []
}

/** What the layer at `layerIndex` sets at `path`, or undefined where it leaves the path alone. */
export function settingOf(trace: Trace, layerIndex: number, path: ValuePath): Setting | undefined {
    return settingsAt(trace, path).find((setting) => setting.layerIndex === layerIndex)
}

/** The chain of one path, lowest layer first, with the value that the chart renders with. */
export interface Explanation {
    path: ValuePath
    final: unknown
    settings: readonly Setting[]
}

export function explain(trace: Trace, path: ValuePath): Explanation {
    return { path, final: valueAt(trace.final, path), settings: settingsAt(trace, path) }
}
