import { createHash } from "node:crypto"
import {
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync
} from "node:fs"
import { readdir, rm, stat } from "node:fs/promises"
import { delimiter, isAbsolute, join, sep } from "node:path"
import { stringify } from "yaml"
import { releaseTitle } from "./hints"
import { type Log, SILENT, durationSince } from "./log"
import { moveIntoPlace, partialPath } from "./move"
import type { Release } from "./release"
import { helmCall, type Rendered, renderRelease, resourcesOf } from "./render"
import { countOf } from "./text"

/**
 * Raise it with a change to what an entry holds or to how it gets read, such as a new field of `Entry` or another step between helm and `manifests`.
 * Every render kept under another value then counts as changed.
 * A change to the arguments of helm needs no raise, since the fingerprint holds them.
 */
export const RENDER_CACHE_SCHEMA = 1

/**
 * A render that no window read or wrote for this long gets deleted.
 * Every workspace shares the folder. None knows which releases the others hold.
 */
export const RENDER_UNREAD_LIFETIME_MS = 30 * 24 * 60 * 60_000

/** Stands in for the folder that `renderRelease` writes inline values to, which changes with every render. */
const SCRATCH_PLACEHOLDER = "<scratch>"

interface Entry {
    fingerprint: string
    manifests: string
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

    /** Hands back the render kept for the release, or undefined once an input changed since. */
    get(release: Release, helmPath: string): Rendered | undefined {
        let entry: Entry
        try {
            entry = JSON.parse(readFileSync(this.fileOf(release), "utf8")) as Entry
        } catch {
            return undefined
        }
        if (entry.fingerprint !== fingerprint(release, helmPath, this.schema)) return undefined
        touch(this.fileOf(release))
        this.use(release)
        return { manifests: entry.manifests, resources: resourcesOf(entry.manifests) }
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
        const entry: Entry = {
            fingerprint: fingerprint(release, helmPath, this.schema),
            manifests: rendered.manifests
        }
        try {
            mkdirSync(this.dir, { recursive: true })
            const partial = partialPath(this.fileOf(release))
            writeFileSync(partial, JSON.stringify(entry))
            await moveIntoPlace(partial, this.fileOf(release))
        } catch (error) {
            log.warn(
                `${releaseTitle(release.spec)}: could not keep the render on disk: ${(error as Error).message}`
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
        rmSync(file, { force: true })
    }

    /**
     * Deletes each render unread for `RENDER_UNREAD_LIFETIME_MS`, such as one whose Application got removed.
     * A file that another window deletes or replaces meanwhile gets skipped.
     */
    async prune(now = Date.now()): Promise<void> {
        let names: string[]
        try {
            names = await readdir(this.dir)
        } catch {
            return
        }
        for (const name of names) {
            const path = join(this.dir, name)
            try {
                if ((await stat(path)).mtimeMs < now - RENDER_UNREAD_LIFETIME_MS)
                    await rm(path, { force: true })
            } catch {
                continue
            }
        }
    }

    private fileOf(release: Release): string {
        return join(this.dir, fileName(release))
    }
}

/**
 * Renders a release, reading the render from `cache` where its inputs stayed the same.
 * `onRender` gets the call of helm, where the cache holds no render.
 */
export async function cachedRender(
    release: Release,
    helmPath: string,
    cache: RenderCache | undefined,
    log: Log = SILENT,
    onRender?: (render: Promise<Rendered>) => void
): Promise<Rendered> {
    const title = releaseTitle(release.spec)
    const kept = cache?.get(release, helmPath)
    if (kept !== undefined) {
        log.debug(`${title}: took the render from disk`)
        return kept
    }
    const started = Date.now()
    const render = renderRelease(release, helmPath)
    onRender?.(render)
    const rendered = await render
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
    return `${sha256(JSON.stringify(key)).slice(0, 32)}.json`
}

/** Marks a render as read for `prune`, which goes by the modification time. Another window may have deleted it meanwhile. */
function touch(file: string): void {
    const now = new Date()
    try {
        utimesSync(file, now, now)
    } catch {
        return
    }
}

/**
 * Sums up what `helm template` reads for the release: the helm binary, its arguments, each values layer and the files of the chart.
 * A values file counts by its text on disk, which helm reads, even while an editor holds unsaved changes.
 * A chart file counts by its size and modification time, which spares reading every template.
 */
export function fingerprint(release: Release, helmPath: string, schema: number): string {
    const layers = release.trace.layers.slice(release.firstUserLayer).map((layer) => {
        if (layer.kind !== "file") return stringify(layer.data ?? {})
        if (layer.fsPath === undefined) return ""
        try {
            return sha256(readFileSync(layer.fsPath, "utf8"))
        } catch {
            return "missing"
        }
    })
    const call = helmCall(release, SCRATCH_PLACEHOLDER)
    return sha256(
        JSON.stringify([
            schema,
            helmStamp(helmPath),
            call.args,
            [...call.files],
            layers,
            treeStamp(release.chart.dir)
        ])
    )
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

/** Finds the file that `execFile` runs for `program`, searching `PATH` for a bare name as `execFile` does. */
function programPath(program: string): string | undefined {
    if (isAbsolute(program) || program.includes("/") || program.includes(sep)) return program
    const extensions =
        process.platform === "win32"
            ? ["", ...(process.env.PATHEXT ?? ".EXE").split(delimiter)]
            : [""]
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (dir === "") continue
        for (const extension of extensions) {
            const path = join(dir, program + extension)
            if (statSync(path, { throwIfNoEntry: false })?.isFile() === true) return path
        }
    }
    return undefined
}

/** Lists each file under `dir` with its size and modification time, following links into folders once. */
function treeStamp(dir: string): string[] {
    const stamps: string[] = []
    const visited = new Set<string>()
    const walk = (folder: string, prefix: string) => {
        let real: string
        try {
            real = realpathSync(folder)
        } catch {
            return
        }
        if (visited.has(real)) return
        visited.add(real)
        for (const name of readdirSync(folder).sort()) {
            const path = join(folder, name)
            let stat
            try {
                stat = statSync(path)
            } catch {
                continue
            }
            if (stat.isDirectory()) walk(path, `${prefix}${name}/`)
            else stamps.push(`${prefix}${name}:${stat.size}:${stat.mtimeMs}`)
        }
    }
    walk(dir, "")
    return stamps
}

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex")
}
