import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from "node:fs"
import { cp, mkdir, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { parse } from "./yaml"
import { HelmNotFoundError } from "./helmBinary"
import { isFolder } from "./paths"
import { ProgramError, ProgramTimeoutError, runHelm } from "./process"
import { setArgument } from "./strvals"
import { messageOf } from "./text"
import type { Release } from "./release"

/** How long `helm template` may take before the render counts as failed. */
const RENDER_TIMEOUT_MS = 60_000

export interface Rendered {
    manifests: string
    /** The kind and name of each rendered resource with the text of its document. */
    resources: Map<string, string>
}

/**
 * Builds the arguments that hand Helm the layers of a release in the order that Argo CD passes them.
 * Inline values and `valuesObject` go to files in `scratch`, written as JSON.
 * Helm reads YAML 1.1, which would turn a plain `off`, `on`, `yes` or `no` into a boolean.
 * Parameters go as `--set` and `--set-string`.
 */
export function helmArgs(release: Release, scratch: string): string[] {
    const call = helmCall(release, scratch)
    for (const [file, text] of call.files) writeFileSync(file, text)
    if (call.linked !== undefined) {
        mkdirSync(join(call.linked.to, "charts"), { recursive: true })
        for (const { path, target } of chartLinks(call.linked)) {
            try {
                symlinkSync(target, path)
            } catch {
                cpSync(target, path, { recursive: true, dereference: true })
            }
        }
    }
    return call.args
}

export interface HelmCall {
    args: string[]
    /** Maps each file in `scratch` that `args` name to its text. */
    files: Map<string, string>
    /** The chart folder in `scratch` that `args` name, for a chart whose dependencies got built in the cache. */
    linked?: LinkedChart
}

/**
 * A chart folder at `to` that holds a link to each entry of the chart folder `from`, with a link to each archive or folder of `built` added to its `charts/` folder.
 * Helm follows the links, so that a render reads the files of the chart where they lie, whatever their number.
 */
export interface LinkedChart {
    from: string
    to: string
    built: string[]
}

/** A link of a `LinkedChart`: the path in `to` and the file or folder that it leads to. */
interface ChartLink {
    path: string
    target: string
}

/**
 * Lists the links that make up `linked`.
 * The `.git` folder of a chart at the root of a checkout stays out.
 * A built dependency wins over an entry of the same name in the chart's own `charts/` folder.
 */
function chartLinks(linked: LinkedChart): ChartLink[] {
    const from = resolve(linked.from)
    const links = new Map<string, string>()
    for (const name of readdirSync(from))
        if (name !== ".git" && name !== "charts") links.set(join(linked.to, name), join(from, name))
    const charts = join(from, "charts")
    if (isFolder(charts))
        for (const name of readdirSync(charts))
            links.set(join(linked.to, "charts", name), join(charts, name))
    for (const entry of linked.built)
        links.set(join(linked.to, "charts", basename(entry)), resolve(entry))
    return [...links].map(([path, target]) => ({ path, target }))
}

/**
 * Like the links in `helmArgs`, without holding the extension host.
 * An entry that `link` refuses gets copied, such as on Windows without the right to create symbolic links.
 */
export async function linkChart(
    linked: LinkedChart,
    link: (target: string, path: string) => Promise<void> = symlink
): Promise<void> {
    await mkdir(join(linked.to, "charts"), { recursive: true })
    for (const { path, target } of chartLinks(linked)) {
        try {
            await link(target, path)
        } catch {
            await cp(target, path, { recursive: true, dereference: true })
        }
    }
}

/** Drops the line that helm logs for each link that it follows, which a render of a `LinkedChart` produces for every entry. */
function withoutLinkNotes(stderr: string): string {
    return stderr
        .split("\n")
        .filter((line) => !line.includes("found symbolic link in path"))
        .join("\n")
}

/**
 * Like `helmArgs`, without writing the files in `scratch`.
 * A chart with dependencies that `helm dependency build` added in the cache renders from a `LinkedChart` in `scratch`.
 */
export function helmCall(release: Release, scratch: string): HelmCall {
    const built = release.chart.built ?? []
    const linked =
        built.length === 0
            ? undefined
            : { from: release.chart.dir, to: join(scratch, "chart"), built }
    const args: string[] = [release.spec.releaseName, linked?.to ?? release.chart.dir]
    const files = new Map<string, string>()
    if (release.spec.namespace !== undefined) args.push("--namespace", release.spec.namespace)
    release.trace.layers.slice(release.firstUserLayer).forEach((layer, index) => {
        if (layer.kind === "file" && layer.fsPath !== undefined) {
            args.push("--values", layer.fsPath)
        } else if (layer.kind === "inline" || layer.kind === "object") {
            const file = join(scratch, `${index}.yaml`)
            files.set(file, JSON.stringify(layer.data ?? {}))
            args.push("--values", file)
        }
    })
    for (const source of release.spec.layers) {
        if (source.kind !== "parameters") continue
        for (const parameter of source.parameters) {
            if (parameter.file !== undefined) {
                args.push(
                    "--set-file",
                    setArgument(parameter.name, parameter.file, parameter.syntax)
                )
                continue
            }
            args.push(
                parameter.forceString === true ? "--set-string" : "--set",
                setArgument(parameter.name, parameter.value, parameter.syntax)
            )
        }
    }
    return { args, files, linked }
}

/**
 * Renders a release with `helm template`. Throws with the message of helm once the render fails.
 * A render that runs past `timeoutMs` throws with the time that it waited.
 */
export async function renderRelease(
    release: Release,
    helmPath: string,
    signal?: AbortSignal,
    timeoutMs = RENDER_TIMEOUT_MS
): Promise<Rendered> {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-"))
    const call = helmCall(release, scratch)
    try {
        for (const [file, text] of call.files) writeFileSync(file, text)
        if (call.linked !== undefined) await linkChart(call.linked)
        const { stdout } = await runHelm(helmPath, ["template", ...call.args], {
            timeoutMs,
            signal
        })
        return { manifests: stdout, resources: resourcesOf(stdout) }
    } catch (error) {
        if (error instanceof HelmNotFoundError) throw error
        const stderr = error instanceof ProgramError ? error.stderr : ""
        const message =
            error instanceof ProgramTimeoutError
                ? error.message
                : withoutLinkNotes(stderr).trim() || messageOf(error)
        throw new Error(
            call.linked === undefined
                ? message
                : message.replaceAll(call.linked.to, call.linked.from)
        )
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}

export function resourcesOf(manifests: string): Map<string, string> {
    const resources = new Map<string, string>()
    for (const body of manifests.split(/^---\s*$/m)) {
        if (body.trim() === "") continue
        let name: string | undefined
        try {
            const data = parse(body, "goYamlV2") as {
                kind?: string
                metadata?: { name?: string }
            } | null
            if (data?.kind !== undefined) name = `${data.kind}/${data.metadata?.name ?? "?"}`
        } catch {
            name = /^# Source: (.+)$/m.exec(body)?.[1]
        }
        if (name !== undefined) resources.set(name, body.trim())
    }
    return resources
}

/** The resources that a render changed against the render before it. */
export interface ResourceChanges {
    added: string[]
    removed: string[]
    changed: string[]
}

/** Names the resources that a new render added, removed or changed against the last one. */
export function changedResources(before: Rendered, after: Rendered): ResourceChanges {
    const added = [...after.resources.keys()].filter((key) => !before.resources.has(key))
    const removed = [...before.resources.keys()].filter((key) => !after.resources.has(key))
    const changed = [...after.resources.keys()].filter(
        (key) => before.resources.has(key) && before.resources.get(key) !== after.resources.get(key)
    )
    return { added, removed, changed }
}
