import { readFileSync } from "node:fs"
import { join } from "node:path"
import { isPlainMap } from "./coalesce"
import { isFile, isFolder } from "./paths"
import { FileError, messageOf } from "./text"
import { dataOf, isMap, isScalar, parse, parseDocument, parsedText } from "./yaml"

/** An entry under `dependencies` of a Chart.yaml. */
export interface DeclaredDependency {
    name: string
    alias?: string
    condition?: string
    tags?: string[]
    version?: unknown
    repository?: unknown
}

/** The fields of a Chart.yaml that the extension reads. */
export interface ChartFile {
    name?: string
    version?: string
    type?: string
    home?: unknown
    sources?: unknown
    dependencies?: DeclaredDependency[]
}

/** The file that makes a folder a chart. */
export const CHART_FILE = "Chart.yaml"

/** Whether the folder `dir` holds a chart. False where its `Chart.yaml` leads to a folder or does not exist. */
export function holdsChart(dir: string): boolean {
    return isFile(join(dir, CHART_FILE))
}

/** The files that pin the dependencies of a chart, in the order that helm loads them, so that the last one present wins. */
export const LOCK_FILES = ["Chart.lock", "requirements.lock"]

/** The files of a chart that list or pin its dependencies, which `helm dependency build` reads. */
export const DEPENDENCY_FILES = [CHART_FILE, "requirements.yaml", ...LOCK_FILES]

/**
 * Reads the Chart.yaml in `dir` as helm reads it, with its `<<` keys merged.
 * A requirements.yaml beside it sets each key it holds over the Chart.yaml, for any `apiVersion`, as `LoadFiles` of helm does.
 * Throws where the Chart.yaml cannot be read.
 * Where the YAML of either file does not parse, it throws an error that names the file.
 * With `partial`, it returns the fields that parse in its place, so that a chart keeps its name while the user types in its Chart.yaml.
 */
export function readChartFile(dir: string, { partial = false } = {}): ChartFile {
    const chart = chartFields(join(dir, CHART_FILE), partial)
    const requirements = join(dir, "requirements.yaml")
    return isFile(requirements) ? { ...chart, ...chartFields(requirements, partial) } : chart
}

function chartFields(fsPath: string, partial: boolean): ChartFile {
    if (!isFile(fsPath))
        throw new FileError(fsPath, isFolder(fsPath) ? "leads to a folder" : "does not exist")
    const text = readFileSync(fsPath, "utf8")
    const fields = partial
        ? dataOf(parseDocument(text, "goYamlV2"), "goYamlV2")
        : parsedFields(fsPath, text)
    if (fields === null || fields === undefined) return {}
    if (isPlainMap(fields)) return fields as ChartFile
    if (partial) return {}
    throw new FileError(fsPath, "does not parse: it holds no map")
}

function parsedFields(fsPath: string, text: string): unknown {
    try {
        return parse(text, "goYamlV2")
    } catch (error) {
        throw new FileError(fsPath, `does not parse: ${messageOf(error)}`)
    }
}

/** The zero-based line of the `name` key of a Chart.yaml, or 0 where the file has none or cannot be read. */
export function chartNameLine(chartFile: string): number {
    let text: string
    try {
        text = readFileSync(chartFile, "utf8")
    } catch {
        return 0
    }
    const { documents, at } = parsedText(text, "goYamlV2")
    const root = documents[0]?.contents
    if (!isMap(root)) return 0
    const name = root.items.find((pair) => isScalar(pair.key) && pair.key.value === "name")
    const range = isScalar(name?.key) ? name.key.range : undefined
    return range ? at(range[0]).line : 0
}
