import { execFile } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
    return call.args
}

export interface HelmCall {
    args: string[]
    /** Maps each file in `scratch` that `args` name to its text. */
    files: Map<string, string>
}

/** Like `helmArgs`, without writing the files in `scratch`. */
export function helmCall(release: Release, scratch: string): HelmCall {
    const args: string[] = [release.spec.releaseName, release.chart.dir]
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
    return { args, files }
}

/** Renders a release with `helm template`. Throws with the message of helm once the render fails. */
export async function renderRelease(
    release: Release,
    helmPath: string,
    signal?: AbortSignal
): Promise<Rendered> {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-"))
    try {
        const { stdout } = await run(helmPath, ["template", ...helmArgs(release, scratch)], {
            maxBuffer: 64 * 1024 * 1024,
            timeout: 60_000,
            signal
        })
        return { manifests: stdout, resources: resourcesOf(stdout) }
    } catch (error) {
        if (isMissingProgram(error)) throw new HelmNotFoundError(helmPath)
        const stderr = (error as { stderr?: string }).stderr
        throw new Error(stderr?.trim() || String(error))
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
