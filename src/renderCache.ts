import { readFileSync, realpathSync, statSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pruneUnread, readJson, touch, writeIntoPlace } from "./diskCache"
import { sha256 } from "./hash"
import { stringify } from "./yaml"
import { releaseTitle } from "./hints"
import { type Log, SILENT, durationSince } from "./log"
import { removeTreeSync } from "./move"
import { mtimeOf, TreeStamps } from "./paths"
import { programPath } from "./process"
import type { Release } from "./release"
import { helmCall, type Rendered, renderRelease, resourcesOf } from "./render"
import { countOf, messageOf } from "./text"
import { type Timings, timed } from "./timings"

/** What the cache held for a release: its render, a render of other inputs or nothing. */
export type Lookup =
    | { rendered: Rendered; outcome: "taken" }
    | { rendered: undefined; outcome: `with changed ${string}` | "missing" }

/**
 * Raise it with a change to what an entry holds or to how it gets read, such as a new field of `Entry` or another step between helm and `manifests`.
 * Every render kept under another value then counts as changed.
 * A change to the arguments of helm needs no raise, since the fingerprint holds them.
 * Neither does a field that an older entry lacks and that a read fills in.
 */
export const RENDER_CACHE_SCHEMA = 1

/**
 * A render that no window read or wrote for this long gets deleted.
 * Every workspace shares the folder. None knows which releases the others hold.
 */
export const RENDER_UNREAD_LIFETIME_MS = 30 * 24 * 60 * 60_000

/**
 * Names each part of the fingerprint in its order, for the log line of a render whose inputs changed.
 * Two parts may share a name. The hash of an entry covers the parts in this order, so a new part goes at the end.
 */
const FINGERPRINT_PARTS = [
    "cache format",
    "helm binary",
    "helm arguments",
    "helm arguments",
    "values",
    "chart files",
    "dependency builds"
]

/** The hash of every input of `helm template` for a release, and a hash per named input. */
export interface Fingerprint {
    hash: string
    inputs: Record<string, string>
}

/** Stands in for the folder that `renderRelease` writes inline values to, which changes with every render. */
const SCRATCH_PLACEHOLDER = "<scratch>"

interface Entry {
    fingerprint: string
    manifests: string
    /** The resources of `Rendered`, kept since naming them takes a YAML parse of every document. An entry of 1.20.0 or before lacks them. */
    resources?: [string, string][]
    /** A hash per input of the fingerprint, to name the inputs that changed. An entry of 1.21.1 or before lacks them. */
    inputs?: Record<string, string>
}

/**
 * Keeps the output of `helm template` on disk, one file per release, shared by every workspace.
 * A render read back counts only while every input of `helm template` matches the one it came from.
 * A restart and a save then call helm for the releases whose inputs changed.
 */
export class RenderCache {
    /** Maps the id of each release that this window read or wrote a render for to the file of that render. */
    private readonly files = new Map<string, string>()

    /** @param dir the folder of the cache, which the cache owns */
    constructor(
        private readonly dir: string,
        private readonly schema: number = RENDER_CACHE_SCHEMA
    ) {}

    /**
     * Hands back the render kept for the release, or undefined once an input changed since.
     * `stamps` holds the chart folders stamped in this pass over the releases.
     */
    async get(
        release: Release,
        helmPath: string,
        stamps = new TreeStamps()
    ): Promise<Rendered | undefined> {
        return (await this.lookUp(release, helmPath, stamps)).rendered
    }

    /** Like `get`, telling a render of other inputs apart from none. */
    async lookUp(release: Release, helmPath: string, stamps = new TreeStamps()): Promise<Lookup> {
        const file = this.fileOf(release)
        const entry = readJson<Entry>(file)
        if (entry === undefined) return { rendered: undefined, outcome: "missing" }
        const current = await fingerprint(release, helmPath, this.schema, stamps)
        if (entry.fingerprint !== current.hash)
            return {
                rendered: undefined,
                outcome: `with changed ${changedInputs(entry.inputs, current.inputs)}`
            }
        this.use(release)
        if (entry.resources !== undefined && entry.inputs !== undefined) {
            touch(file)
            const resources = new Map(entry.resources)
            return { rendered: { manifests: entry.manifests, resources }, outcome: "taken" }
        }
        const resources =
            entry.resources === undefined ? resourcesOf(entry.manifests) : new Map(entry.resources)
        await writeEntry(file, {
            ...entry,
            inputs: current.inputs,
            resources: [...resources]
        }).catch(() => touch(file))
        return { rendered: { manifests: entry.manifests, resources }, outcome: "taken" }
    }

    /**
     * Keeps the render of a release on disk.
     * A write that fails goes to `log`, and the next start renders the release again.
     */
    async put(
        release: Release,
        helmPath: string,
        rendered: Rendered,
        log: Log = SILENT
    ): Promise<void> {
        const current = await fingerprint(release, helmPath, this.schema, new TreeStamps())
        const entry: Entry = {
            fingerprint: current.hash,
            inputs: current.inputs,
            manifests: rendered.manifests,
            resources: [...rendered.resources]
        }
        try {
            await writeEntry(this.fileOf(release), entry)
        } catch (error) {
            log.warn(
                `${releaseTitle(release.spec)}: could not keep the render on disk: ${messageOf(error)}`
            )
            return
        }
        this.use(release)
    }

    /**
     * Deletes the render that this window used for each release outside `ids`, such as one whose line moved in its file.
     * A file that a release of `ids` still uses stays, as does every file that this window never used.
     */
    dropReplaced(ids: Iterable<string>): void {
        const live = new Set(ids)
        for (const [id, file] of [...this.files]) {
            if (live.has(id)) continue
            this.files.delete(id)
            this.dropUnused(file)
        }
    }

    /** Notes the file of the release and deletes the one that it used before, such as one of another chart folder. */
    private use(release: Release): void {
        const file = this.fileOf(release)
        const before = this.files.get(release.spec.id)
        this.files.set(release.spec.id, file)
        if (before !== undefined && before !== file) this.dropUnused(before)
    }

    /** Deletes `file` once no release of this window uses it. */
    private dropUnused(file: string): void {
        for (const used of this.files.values()) if (used === file) return
        removeTreeSync(file)
    }

    /**
     * Deletes each render unread for `RENDER_UNREAD_LIFETIME_MS`, such as one whose Application got removed.
     * A file that another window deletes or replaces meanwhile gets skipped.
     */
    prune(now = Date.now()): Promise<void> {
        return pruneUnread(this.dir, RENDER_UNREAD_LIFETIME_MS, now)
    }

    private fileOf(release: Release): string {
        return join(this.dir, fileName(release))
    }
}

function writeEntry(file: string, entry: Entry): Promise<void> {
    return writeIntoPlace(file, (partial) => writeFile(partial, JSON.stringify(entry)))
}

/**
 * Renders a release, reading the render from `cache` where its inputs stayed the same.
 * `onRender` gets the call of helm, where the cache holds no render.
 * `stamps` holds the chart folders stamped in this pass over the releases.
 */
export async function cachedRender(
    release: Release,
    helmPath: string,
    cache: RenderCache | undefined,
    log: Log = SILENT,
    onRender?: (render: Promise<Rendered>) => void,
    timings?: Timings,
    stamps = new TreeStamps()
): Promise<Rendered> {
    const name = () => releaseTitle(release.spec)
    if (cache !== undefined) {
        const lookup = await timed(timings, "Render cache lookups", name, () =>
            cache.lookUp(release, helmPath, stamps)
        )
        timings?.tally("Renders on disk", lookup.outcome)
        if (lookup.rendered !== undefined) return lookup.rendered
    }
    const title = name()
    const started = Date.now()
    const render = renderRelease(release, helmPath)
    onRender?.(render)
    const rendered = await timed(timings, "helm template runs", name, () => render)
    log.debug(
        `${title}: rendered ${countOf(rendered.resources.size, "resource")} in ${durationSince(started)}`
    )
    await cache?.put(release, helmPath, rendered, log)
    return rendered
}

/**
 * Names the file of a release by its id, its chart and the files of its layers.
 * An id such as `setting:0:web` of `helmValuesLens.releases` repeats in other workspaces for another release.
 */
function fileName(release: Release): string {
    const key = [
        release.spec.id,
        release.chart.dir,
        ...release.spec.layers.map((layer) => layer.fsPath)
    ]
    return `${sha256(JSON.stringify(key), 32)}.json`
}

/**
 * Sums up what `helm template` reads for the release: the helm binary, its arguments, each values layer and the files of the chart.
 * A values file counts by its text on disk, which helm reads, even while an editor holds unsaved changes.
 * A chart file counts by its size and modification time, which spares reading every template.
 * A dependency that `helm dependency build` added in the cache counts by its path, which changes with each input of the build, and by its modification time, which changes where a version range builds again.
 */
export async function fingerprint(
    release: Release,
    helmPath: string,
    schema: number,
    stamps: TreeStamps
): Promise<Fingerprint> {
    const layers = release.trace.layers.slice(release.firstUserLayer).map((layer) => {
        if (layer.kind !== "file") return stringify(layer.data ?? {}, "yaml12")
        if (layer.fsPath === undefined) return ""
        try {
            return sha256(readFileSync(layer.fsPath, "utf8"))
        } catch {
            return "missing"
        }
    })
    const call = helmCall(release, SCRATCH_PLACEHOLDER)
    const parts = [
        schema,
        helmStamp(helmPath),
        call.args,
        [...call.files],
        layers,
        await stamps.of(release.chart.dir),
        (release.chart.built ?? []).map((entry) => `${entry}:${mtimeOf(entry)}`)
    ]
    const names = [...new Set(FINGERPRINT_PARTS)]
    const inputs = Object.fromEntries(
        names.map((name) => [
            name,
            sha256(JSON.stringify(parts.filter((_, index) => FINGERPRINT_PARTS[index] === name)))
        ])
    )
    return { hash: sha256(JSON.stringify(parts)), inputs }
}

/** Names the inputs that differ between a kept fingerprint and the current one, such as `chart files and values`. */
function changedInputs(kept: Record<string, string> | undefined, current: Record<string, string>) {
    const names = Object.keys(current).filter((name) => kept?.[name] !== current[name])
    return kept === undefined || names.length === 0 ? "inputs" : names.join(" and ")
}

/**
 * Names the helm binary by its real path, size and modification time, which change with an upgrade of helm.
 * A path that leads to no file counts as written.
 */
function helmStamp(helmPath: string): string {
    const found = programPath(helmPath)
    if (found === undefined) return helmPath
    try {
        const real = realpathSync(found)
        const { size, mtimeMs } = statSync(real)
        return `${real}:${size}:${mtimeMs}`
    } catch {
        return helmPath
    }
}
