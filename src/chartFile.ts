import { readFileSync } from "node:fs"
import { join } from "node:path"
import { messageOf } from "./text"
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

/**
 * Reads the Chart.yaml in `dir` as helm reads it, with its `<<` keys merged.
 * Throws where the file cannot be read.
 * Where its YAML does not parse, it throws an error that names the file.
 * With `partial`, it returns the fields that parse in its place, so that a chart keeps its name while the user types in its Chart.yaml.
 */
export function readChartFile(dir: string, { partial = false } = {}): ChartFile {
    const fsPath = join(dir, "Chart.yaml")
    const text = readFileSync(fsPath, "utf8")
    if (partial) return (dataOf(parseDocument(text, "goYamlV2"), "goYamlV2") ?? {}) as ChartFile
    try {
        return (parse(text, "goYamlV2") ?? {}) as ChartFile
    } catch (error) {
        throw new Error(`${fsPath} does not parse: ${messageOf(error)}`)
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
