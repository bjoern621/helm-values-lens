import { CHART_FILE } from "./chartFile"
import { join } from "node:path"
import type { Layer, Setting } from "./coalesce"
import { explain, isPlainMap, sameValue, settingOf } from "./coalesce"
import {
    chartTitle,
    fileLink,
    layerName,
    preview,
    releaseTitle,
    siteLink,
    type TargetSpot,
    type WorkspacePath
} from "./hints"
import { isUnknownKey, type Release } from "./release"
import { type SchemaField, schemaField } from "./schema"
import type { Rendered } from "./render"
import type { ActionValue } from "./templateValues"
import { countOf } from "./text"
import { stringify } from "./yaml"
import { dottedPath, type ValuePath } from "./yamlPaths"
import { sameFile } from "./paths"

/**
 * Writes `text` so that Markdown shows it as written: no link, no HTML, no emphasis and no theme icon.
 * A schema description, a file name or a release name comes from a chart or a repository that the user may not control.
 * A bare URL, `www.` name or mail address stays text too, since VS Code links each of them on its own.
 */
export function markdownText(text: string): string {
    return text
        .replace(/[\\`*_[\]<>~$&@]/g, "\\$&")
        .replace(/^(\s*)([#+=-]|\d+\.)/gm, "$1\\$2")
        .replace(/\b(https?|ftp):/gi, "$1\\:")
        .replace(/\bwww\./gi, "www\\.")
}

/** Says what the render of `release` wrote for a template action, such as `**platform (staging)** renders \`web-api\` here`. */
export function actionMarkdown(release: Release, action: ActionValue): string {
    const title = `**${markdownText(releaseTitle(release.spec))}**`
    return action.variable === undefined
        ? `${title} renders ${codeSpan(action.value)} here`
        : `${title} sets ${codeSpan(action.variable)} to ${codeSpan(action.value)}, the value of its first use`
}

/** Wraps `text` in a code span whose fence of backticks outlasts each run of backticks inside it. */
export function codeSpan(text: string): string {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length))
    const fence = "`".repeat(longest + 1)
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : ""
    return `${fence}${pad}${text}${pad}${fence}`
}

/** Wraps `text` in a fenced code block whose fence of backticks outlasts each run of backticks inside it. */
export function codeBlock(text: string, language: string): string {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length))
    const fence = "`".repeat(Math.max(3, longest + 1))
    return `${fence}${language}\n${text}\n${fence}`
}

/** How many lines of a final map or list the hover shows before it counts the rest. */
const HOVER_YAML_LINES = 30

/**
 * Shows a final map or list as YAML, cut after `HOVER_YAML_LINES` lines with a comment that counts the rest.
 * Undefined for a scalar and for an empty map or list, which the header shows whole.
 */
function finalYaml(final: unknown): string | undefined {
    const empty = Array.isArray(final)
        ? final.length === 0
        : !isPlainMap(final) || Object.keys(final).length === 0
    if (empty) return undefined
    const lines = stringify(final, "goYamlV2", { lineWidth: 0 }).trimEnd().split("\n")
    const rest = lines.length - HOVER_YAML_LINES
    const shown =
        rest > 0 ? [...lines.slice(0, HOVER_YAML_LINES), `# ${countOf(rest, "more line")}`] : lines
    return codeBlock(shown.join("\n"), "yaml")
}

export interface PathDetails {
    /** Lists every layer from the chart's own defaults up, the ones that leave the path alone included. */
    allLayers: boolean
    /** Names a values file from its workspace folder. */
    workspacePath?: WorkspacePath
    /** A `.Values` read of a template names the release that renders the template. Undefined for a key. */
    on?: TargetSpot
}

/**
 * Describes one path of one release as Markdown with theme icons.
 * The hover of a key, of a `.Values` read and the tooltip of an inlay hint all show this text.
 */
export function pathMarkdown(
    release: Release,
    path: ValuePath,
    fromFile: string,
    details: PathDetails
): string {
    const sections = [
        chainMarkdown(release, path, fromFile, details.allLayers, details.workspacePath, details.on)
    ]
    if (isUnknownKey(release, path))
        sections.push(
            `$(circle-slash) The chart ${markdownText(release.chart.name)} does not read ${codeSpan(dottedPath(path))}.`
        )
    const field = schemaField(release.chart.schemas, path)
    if (field !== undefined) sections.push(...schemaMarkdown(field))
    return sections.join("\n\n")
}

/** What a `values.schema.json` says about one key: its description, then its type and the values that it allows. */
export function schemaMarkdown(field: SchemaField): string[] {
    const allowed = field.enum?.map((value) => codeSpan(JSON.stringify(value))).join(", ")
    const facts = [
        field.type === undefined ? undefined : codeSpan(field.type),
        allowed === undefined ? undefined : `one of ${allowed}`
    ].filter((fact) => fact !== undefined)
    return [
        ...(field.description === undefined ? [] : [markdownText(field.description)]),
        ...(facts.length === 0 ? [] : [`$(symbol-ruler) Schema: ${facts.join(" · ")}`])
    ]
}

/**
 * Renders the chain of one path as Markdown, lowest layer first, with the final value on top.
 * With `allLayers`, the chart's own defaults and every layer above them appear, the ones that leave the path alone marked so.
 * The defaults of a dependency appear only where they set the path.
 */
export function chainMarkdown(
    release: Release,
    path: ValuePath,
    fromFile: string,
    allLayers = false,
    workspacePath?: WorkspacePath,
    on: TargetSpot = "key"
): string {
    const { final } = explain(release.trace, path)
    // A template that a chart renders for a child release reads the values of the outer release, which the header names apart from the child.
    const verb = on === "read" ? " renders this template with" : ""
    const lines = [
        `**${markdownText(releaseTitle(release.spec))}**${verb} ${codeSpan(dottedPath(path))} = ${codeSpan(preview(final, 80))}`,
        ""
    ]
    const chartDefaults = release.firstUserLayer - 1
    release.trace.layers.forEach((layer, layerIndex) => {
        const setting = settingOf(release.trace, layerIndex, path)
        const name = layerName(layer, workspacePath, fromFile)
        if (setting === undefined) {
            if (!allLayers || layerIndex < chartDefaults) return
            const link = layerLink(
                name,
                fileLinkOf(layer),
                isOpenLayer(release, layerIndex, fromFile),
                readsChartDefaults(release, layerIndex)
            )
            lines.push(`$(circle-small) *not set* · ${link}`)
            return
        }
        const link = layerLink(
            name,
            siteLink(release, layerIndex, path),
            isOpenLayer(release, layerIndex, fromFile),
            readsChartDefaults(release, layerIndex)
        )
        lines.push(
            `${settingMark(setting, final)} · ${link}: ${codeSpan(preview(setting.value, 60))}`
        )
    })
    const yaml = finalYaml(final)
    if (yaml !== undefined) lines.push(yaml)
    return lines.join("\n\n")
}

/**
 * Links the name of a layer. The layer of the open file shows in bold without a link, marked "this file".
 * A layer that reads the file of the chart defaults says so.
 */
function layerLink(
    name: string,
    href: string | undefined,
    open: boolean,
    chartDefaults = false
): string {
    const text = markdownText(name)
    const notes = [
        ...(open ? ["this file"] : []),
        ...(chartDefaults ? ["also the chart defaults"] : [])
    ]
    const shown = open ? `**${text}**` : href === undefined ? text : `[${text}](${href})`
    return notes.length === 0 ? shown : `${shown} (${notes.join(", ")})`
}

/** Whether the user layer at `layerIndex` reads the file that the chart defaults come from, as a `valueFiles` entry naming the chart's `values.yaml` does. */
export function readsChartDefaults(release: Release, layerIndex: number): boolean {
    const layers = release.trace.layers
    const fsPath = layers[layerIndex]!.fsPath
    return (
        layerIndex >= release.firstUserLayer &&
        fsPath !== undefined &&
        sameFile(layers[release.firstUserLayer - 1]?.fsPath, fsPath)
    )
}

/**
 * Whether the layer at `layerIndex` comes from the open file.
 * A chart default layer of the open file counts only where no user layer reads the file again, as one that lists the chart's `values.yaml` under `valueFiles` does.
 */
function isOpenLayer(release: Release, layerIndex: number, fromFile: string): boolean {
    const layers = release.trace.layers
    if (!sameFile(layers[layerIndex]!.fsPath, fromFile)) return false
    return (
        layerIndex >= release.firstUserLayer ||
        !layers.slice(release.firstUserLayer).some((layer) => sameFile(layer.fsPath, fromFile))
    )
}

function fileLinkOf(layer: Layer): string | undefined {
    return layer.fsPath === undefined ? undefined : fileLink(layer.fsPath)
}

/** A codicon and a word for what became of a setting, for a Markdown string with theme icons on. */
function settingMark(setting: Setting, final: unknown): string {
    switch (setting.status) {
        case "wins":
            return "$(verified-filled) *final*"
        case "merged":
            return "$(merge) *merged*"
        case "overridden":
            return sameValue(final, setting.value)
                ? "$(pass) *same as final*"
                : "$(circle-large-outline) *overridden*"
        case "replaced":
            return "$(replace) *replaced*"
        case "deleted":
            return "$(trash) *deleted*"
    }
}

/** What a render left of a release: its resources, the error of helm, or nothing yet. */
export type RenderState =
    { kind: "rendered"; rendered: Rendered } | { kind: "failed"; error: string } | { kind: "none" }

/**
 * Describes a release as Markdown for the hover of the line that names it.
 * The text names the chart, each values layer from the lowest up with a link and the resources of the last render.
 * The problems of the release stay out, since VS Code shows their diagnostics on the same line above the hover.
 */
export function releaseMarkdown(
    release: Release,
    fromFile: string,
    render: RenderState,
    workspacePath?: WorkspacePath
): string {
    const { chart } = release
    const lines = [
        `**${markdownText(releaseTitle(release.spec))}** · ${release.spec.origin}`,
        `$(package) Chart [${markdownText(chartTitle(release))}](${fileLink(join(chart.dir, CHART_FILE))})`
    ]
    release.trace.layers.forEach((layer, layerIndex) => {
        if (layerIndex < release.firstUserLayer - 1) return
        const link = layerLink(
            layerName(layer, workspacePath, fromFile),
            fileLinkOf(layer),
            isOpenLayer(release, layerIndex, fromFile),
            readsChartDefaults(release, layerIndex)
        )
        const kind = layerIndex < release.firstUserLayer ? "chart defaults" : "values"
        lines.push(`$(layers) ${kind} · ${link}`)
    })
    if (render.kind === "rendered")
        lines.push(`$(file-code) Rendered ${countOf(render.rendered.resources.size, "resource")}`)
    return lines.join("\n\n")
}
