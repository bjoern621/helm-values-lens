import { posix } from "node:path"
import { isInside } from "../paths"

// This module stays free of `vscode` to keep its choices testable with vitest.

/** The files whose creation or deletion can add or remove a release. */
export const WATCHED_FILES = "**/{*.yaml,*.yml,*.gotmpl,*.tpl,Kustomization}"

/** The files of a chart that change its defaults, its dependencies or its schema, such as after `helm dependency update`. */
export const CHART_FILES =
    "**/{charts/*.tgz,Chart.lock,requirements.lock,requirements.yaml,values.schema.json}"

/** The view of a release that shows its final values, which change with each values file. */
export const FINAL_VALUES_VIEW = "final-values.yaml"

/** The address of an open document. */
export interface DocumentAddress {
    scheme: string
    path: string
}

/** The open views of final values, which need fresh content after each change to the releases. The manifests change on a render alone. */
export function finalValuesViews<T extends DocumentAddress>(
    documents: readonly T[],
    scheme: string
): T[] {
    return documents.filter(
        (document) =>
            document.scheme === scheme && posix.basename(document.path) === FINAL_VALUES_VIEW
    )
}

/** The chart folders that hold `fsPath`, such as a chart and the parent that packs it under `charts/`. */
export function chartsHolding(
    fsPath: string,
    dirs: Iterable<string>,
    platform: string = process.platform
): string[] {
    return [...dirs].filter((dir) => isInside(fsPath, dir, platform))
}
