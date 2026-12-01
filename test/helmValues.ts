import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "yaml"
import type { Release } from "../src/release"
import { isPlainMap, valueAt } from "../src/coalesce"
import { helmArgs } from "../src/render"
import type { ValuePath } from "../src/yamlPaths"

export const hasHelm = (() => {
    try {
        execFileSync("helm", ["version"], { stdio: "ignore" })
        return true
    } catch {
        return false
    }
})()

/** Merges the layers with Helm itself and reads back its COMPUTED VALUES. */
function computedValues(args: string[]): unknown {
    const output = execFileSync("helm", ["install", ...args, "--dry-run=client", "--debug"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
    })
    const start = output.indexOf("COMPUTED VALUES:\n")
    const end = output.indexOf("\nHOOKS:\n", start)
    return parse(output.slice(start + "COMPUTED VALUES:\n".length, end === -1 ? undefined : end))
}

/**
 * Drops what Helm adds on its own: the `global` that it copies into each dependency and the empty `global` at the top.
 * The trace follows the values that some layer wrote.
 */
function withoutCopiedGlobals(values: unknown, paths: readonly ValuePath[]): unknown {
    const copy = structuredClone(values) as Record<string, Record<string, unknown>>
    for (const path of paths) {
        const scope = valueAt(copy, path)
        if (isPlainMap(scope)) delete scope.global
    }
    if (JSON.stringify(copy.global) === "{}") delete (copy as Record<string, unknown>).global
    return copy
}

/** The final values of the trace and the COMPUTED VALUES of Helm for the same layers, for `toEqual`. */
export function oursAndHelms(release: Release): { ours: unknown; helm: unknown } {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-test-"))
    try {
        const paths = release.chart.dependencies.map((dependency) => dependency.path)
        return {
            ours: withoutCopiedGlobals(release.trace.final, paths),
            helm: withoutCopiedGlobals(computedValues(helmArgs(release, scratch)), paths)
        }
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}
