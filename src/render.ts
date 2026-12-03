import { execFile } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { cp, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { parse } from "yaml"
import { HelmNotFoundError, isMissingProgram } from "./helmBinary"
import { setArgument } from "./strvals"
import type { Release } from "./release"

const run = promisify(execFile)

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
    if (call.copy !== undefined) {
        cpSync(call.copy.from, call.copy.to, {
            recursive: true,
            dereference: true,
            filter: outsideGit
        })
        mkdirSync(join(call.copy.to, "charts"), { recursive: true })
        for (const entry of call.copy.built)
            cpSync(entry, join(call.copy.to, "charts", basename(entry)), { recursive: true })
    }
    return call.args
}

export interface HelmCall {
    args: string[]
    /** Maps each file in `scratch` that `args` name to its text. */
    files: Map<string, string>
    /** The copy of the chart in `scratch` that `args` name, for a chart whose dependencies got built in the cache. */
    copy?: ChartCopy
}

/** A copy of the chart folder `from` at `to`, with each archive or folder of `built` added to its `charts/` folder. */
interface ChartCopy {
    from: string
    to: string
    built: string[]
}

/** Leaves the `.git` folder of a chart at the root of a checkout out of its copy. */
function outsideGit(path: string): boolean {
    return basename(path) !== ".git"
}

/** Like the copy in `helmArgs`, without holding the extension host while it copies. */
async function copyChart(copy: ChartCopy): Promise<void> {
    await cp(copy.from, copy.to, { recursive: true, dereference: true, filter: outsideGit })
    await mkdir(join(copy.to, "charts"), { recursive: true })
    for (const entry of copy.built)
        await cp(entry, join(copy.to, "charts", basename(entry)), { recursive: true })
}

/**
 * Like `helmArgs`, without writing the files in `scratch`.
 * A chart with dependencies that `helm dependency build` added in the cache renders from a copy in `scratch`, which takes every change to the chart's own files.
 */
export function helmCall(release: Release, scratch: string): HelmCall {
    const built = release.chart.built ?? []
    const copy =
        built.length === 0
            ? undefined
            : { from: release.chart.dir, to: join(scratch, "chart"), built }
    const args: string[] = [release.spec.releaseName, copy?.to ?? release.chart.dir]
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
    return { args, files, copy }
}

/** Renders a release with `helm template`. Throws with the message of helm once the render fails. */
export async function renderRelease(
    release: Release,
    helmPath: string,
    signal?: AbortSignal
): Promise<Rendered> {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-"))
    const call = helmCall(release, scratch)
    try {
        for (const [file, text] of call.files) writeFileSync(file, text)
        if (call.copy !== undefined) await copyChart(call.copy)
        const { stdout } = await run(helmPath, ["template", ...call.args], {
            maxBuffer: 64 * 1024 * 1024,
            timeout: 60_000,
            signal
        })
        return { manifests: stdout, resources: resourcesOf(stdout) }
    } catch (error) {
        if (isMissingProgram(error)) throw new HelmNotFoundError(helmPath)
        const stderr = (error as { stderr?: string }).stderr
        const message = stderr?.trim() || String(error)
        throw new Error(
            call.copy === undefined ? message : message.replaceAll(call.copy.to, call.copy.from)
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
            const data = parse(body) as { kind?: string; metadata?: { name?: string } } | null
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
