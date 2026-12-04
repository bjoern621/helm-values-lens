import { join } from "node:path"
import type { LoadedChart } from "./chart"

/** One document of the output of `helm template`. */
export interface RenderedDocument {
    text: string
    /** The text of the `# Source:` line, such as `platform/templates/web.yaml`. */
    source: string | undefined
    /** The path below the chart that the `# Source:` line names, such as `templates/web.yaml` or `charts/api/templates/web.yaml`. */
    templatePath: string | undefined
}

/** Splits the output of `helm template` into its documents and leaves out the empty ones. */
export function renderedDocuments(manifests: string): RenderedDocument[] {
    return manifests
        .split(/^---\s*$/m)
        .filter((text) => text.trim() !== "")
        .map((text) => {
            const source = /^# Source: (.+)$/m.exec(text)?.[1]
            return { text, source, templatePath: /^[^/]+\/(.+)$/.exec(source ?? "")?.[1] }
        })
}

/**
 * Finds the template file that a `# Source:` line names, by its path below the chart, such as `charts/argo/templates/web.yaml`.
 * Helm names a dependency by its alias or its name.
 * A dependency of a dependency gets a path such as `charts/argo/charts/web/templates/web.yaml`.
 * The folder of a dependency may sit in the cache, unpacked from `charts/*.tgz`, or in `charts/` under another name.
 */
export function sourceFile(chart: LoadedChart, source: string): string {
    let owner: { dir: string; rest: string } = { dir: chart.dir, rest: source }
    for (const dependency of chart.dependencies) {
        const prefix = dependency.path.map((key) => `charts/${key}/`).join("")
        if (source.startsWith(prefix) && source.length - prefix.length < owner.rest.length)
            owner = { dir: dependency.dir, rest: source.slice(prefix.length) }
    }
    return join(owner.dir, owner.rest)
}
