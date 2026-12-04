import * as vscode from "vscode"
import {
    type Hint,
    preview,
    releaseTitle,
    settingSites,
    type Target,
    type TargetSpot,
    targetsAt,
    templateHints,
    templatePrefix,
    valueHints
} from "../hints"
import { actionMarkdown, pathMarkdown, releaseMarkdown } from "../markdown"
import type { Rendered } from "../render"
import { type ActionValue, releaseActionValues } from "../templateValues"
import type { Release } from "../release"
import { agreeing, countOf } from "../text"
import type { Position, ValuePath } from "../yamlPaths"
import { DOCUMENT_SELECTOR, readSettings } from "./config"
import { workspacePath } from "./folders"
import type { FileReleases, LensState } from "./state"
import { sameFile } from "../paths"

/**
 * Shows the values of the releases in the editor: an inlay hint after each key and `.Values` read, and a hover over each.
 * In a template, each other action that the render of a picked release wrote shows its value as well.
 * The hover of a key and the tooltip of its hint show the same text.
 * A place that no shown release covers, such as the block of another Application in the same file, shows the releases that cover it.
 */
export function registerValueViews(state: LensState): vscode.Disposable[] {
    return [
        vscode.languages.registerInlayHintsProvider(DOCUMENT_SELECTOR, {
            onDidChangeInlayHints: (listener, thisArgs, disposables) =>
                vscode.Disposable.from(
                    state.onDidChange(listener, thisArgs, disposables),
                    state.onDidRender(() => listener.call(thisArgs), undefined, disposables)
                ),
            provideInlayHints: (document) => inlayHints(state, document)
        }),
        vscode.languages.registerHoverProvider(DOCUMENT_SELECTOR, {
            provideHover: (document, position) => hover(state, document, position)
        })
    ]
}

function inlayHints(state: LensState, document: vscode.TextDocument): vscode.InlayHint[] {
    if (!readSettings().inlayHints) return []
    const fsPath = document.uri.fsPath
    const text = document.getText()
    const { shown, others } = state.fileReleases(fsPath)
    const shownReads = templateHints(fsPath, text, shown)
    const covered = new Set(
        [
            ...settingSites(fsPath, shown).map((site) => site.key),
            ...shownReads.map((hint) => hint.start)
        ].map(place)
    )
    const otherHints = [
        ...templateHints(fsPath, text, others),
        ...valueHints(fsPath, others, workspacePath, text)
    ]
    const hints = [
        ...shownReads,
        ...valueHints(fsPath, shown, workspacePath, text),
        ...otherHints.filter((hint) => !covered.has(place(hint.start)))
    ].filter((hint) => hint.kind !== "unknown")
    // The hint of a key in a values block shows what an action on its line printed. A read of `.Values` describes no other action.
    const hinted = new Set(
        hints.filter((hint) => hint.on === "key").map((hint) => hint.position.line)
    )
    const actions = document.isDirty ? [] : actionHints(state, fsPath, text, shown)
    const prefixed = new Set(actions.map((action) => action.release)).size > 1
    return [
        ...hints.map((hint) => inlayHint(document, hint)),
        ...actions
            .filter((action) => !hinted.has(action.value.line))
            .map((action) => actionInlay(document, action, prefixed))
    ]
}

interface ActionHint {
    release: Release
    value: ActionValue
}

/** The values of template actions, per render and template file, kept with the text that they came from. */
const actionCache = new WeakMap<Rendered, Map<string, { text: string; values: ActionValue[] }>>()

/**
 * Finds what the render of each release in `shown` wrote for the template actions of the file.
 * A file with edits that are not saved gets none, since its lines may no longer match the render.
 */
function actionHints(
    state: LensState,
    fsPath: string,
    text: string,
    shown: readonly Release[]
): ActionHint[] {
    return shown.flatMap((release) => {
        if (templatePrefix(fsPath, release) === undefined) return []
        const rendered = state.rendered(release.spec.id)
        if (rendered === undefined) return []
        let files = actionCache.get(rendered)
        if (files === undefined) {
            files = new Map()
            actionCache.set(rendered, files)
        }
        let kept = files.get(fsPath)
        if (kept === undefined || kept.text !== text) {
            kept = { text, values: releaseActionValues(release, rendered.manifests, fsPath, text) }
            files.set(fsPath, kept)
        }
        return kept.values.map((value) => ({ release, value }))
    })
}

function actionInlay(
    document: vscode.TextDocument,
    { release, value }: ActionHint,
    prefixed: boolean
): vscode.InlayHint {
    const name = prefixed ? `${releaseTitle(release.spec)}: ` : ""
    const shown = preview(value.value)
    const label = name + (value.variable === undefined ? shown : `${value.variable} = ${shown}`)
    return inlayAt(document, value, label, hoverMarkdown(actionMarkdown(release, value)))
}

function inlayHint(document: vscode.TextDocument, hint: Hint): vscode.InlayHint {
    return inlayAt(
        document,
        hint.position,
        hint.label,
        describe(hint.release, hint.path, hint.on, document.uri.fsPath)
    )
}

function inlayAt(
    document: vscode.TextDocument,
    position: Position,
    label: string,
    tooltip: vscode.MarkdownString
): vscode.InlayHint {
    const line = Math.min(position.line, document.lineCount - 1)
    const text = document.lineAt(line).text
    const column = Math.min(position.column, text.length)
    // Every hint sits right after its key or read with the same padding, so that the gap matches at the end of a line and inside a template expression.
    const inlay = new vscode.InlayHint(new vscode.Position(line, column), label)
    inlay.paddingLeft = true
    inlay.paddingRight = column < text.length && !/\s/.test(text.charAt(column))
    inlay.tooltip = tooltip
    return inlay
}

/** Shows what the cursor points at: a key or a `.Values` read, or the line that names a release. */
function hover(
    state: LensState,
    document: vscode.TextDocument,
    position: vscode.Position
): vscode.Hover | undefined {
    if (!readSettings().hover) return undefined
    const fsPath = document.uri.fsPath
    const releases = state.fileReleases(fsPath)
    const targets = targetsUnderCursor(state, document, position)
    if (targets.length > 0) return targetHover(fsPath, targets, releases)
    const lineText = document.lineAt(position.line).text
    return releaseHover(state, fsPath, lineText, position.line, releases)
}

/**
 * Finds the key or the `.Values` read under the cursor, for each release that reads the file.
 * The releases picked in the status bar go first. The others count where none of those covers the place.
 */
export function targetsUnderCursor(
    state: LensState,
    document: vscode.TextDocument,
    position: vscode.Position
): Target[] {
    const releases = state.fileReleases(document.uri.fsPath)
    const all = everyTargetUnderCursor(state, document, position)
    const shown = (target: Target) => releases.shown.includes(target.release)
    return covering(
        all.filter(shown),
        all.filter((target) => !shown(target))
    )
}

/** Finds the key or the `.Values` read under the cursor for every release that reads the file, whichever the status bar picks. */
export function everyTargetUnderCursor(
    state: LensState,
    document: vscode.TextDocument,
    position: vscode.Position
): Target[] {
    const fsPath = document.uri.fsPath
    const lineText = document.lineAt(position.line).text
    const at = { line: position.line, column: position.character }
    const releases = state.fileReleases(fsPath)
    return targetsAt(fsPath, lineText, at, [...releases.shown, ...releases.others])
}

function targetHover(
    fsPath: string,
    targets: readonly Target[],
    releases: FileReleases
): vscode.Hover {
    const sections = targets.map((target) =>
        markdownOf(target.release, target.path, target.on, fsPath)
    )
    const hidden = releases.otherChoices.length
    const shownOnly = targets.every((target) => releases.shown.includes(target.release))
    if (hidden > 0 && shownOnly)
        sections.push(
            `$(info) ${countOf(hidden, "other release")} ${agreeing(hidden, "reads", "read")} this file. Pick one in the status bar to show its values.`
        )
    const markdown = hoverMarkdown([...new Set(sections)].join("\n\n---\n\n"))
    const line = targets[0]!.start.line
    const range = new vscode.Range(
        line,
        Math.min(...targets.map((target) => target.start.column)),
        line,
        Math.max(...targets.map((target) => target.end.column))
    )
    return new vscode.Hover(markdown, range)
}

/**
 * Describes the releases that the line at `line` names, such as the `name` of an Argo CD Application.
 * The releases that the hints follow go first. The others show where none of those sits on the line.
 */
function releaseHover(
    state: LensState,
    fsPath: string,
    lineText: string,
    line: number,
    releases: FileReleases
): vscode.Hover | undefined {
    const namedIn = (list: readonly Release[]) =>
        list.filter(
            (release) => sameFile(release.spec.appFile, fsPath) && release.spec.appLine === line
        )
    const shownNamed = namedIn(releases.shown)
    const named = shownNamed.length > 0 ? shownNamed : namedIn(releases.others)
    if (named.length === 0) return undefined
    const sections = named.map((release) =>
        releaseMarkdown(release, fsPath, state.renderState(release.spec.id), workspacePath)
    )
    const markdown = hoverMarkdown(sections.join("\n\n---\n\n"))
    const start = lineText.length - lineText.trimStart().length
    return new vscode.Hover(
        markdown,
        new vscode.Range(line, start, line, lineText.trimEnd().length)
    )
}

function describe(
    release: Release,
    path: ValuePath,
    on: TargetSpot,
    fsPath: string
): vscode.MarkdownString {
    return hoverMarkdown(markdownOf(release, path, on, fsPath))
}

function hoverMarkdown(text: string): vscode.MarkdownString {
    return new vscode.MarkdownString(text, true)
}

function markdownOf(release: Release, path: ValuePath, on: TargetSpot, fsPath: string): string {
    return pathMarkdown(release, path, fsPath, {
        allLayers: readSettings().showAllLayers,
        workspacePath,
        on
    })
}

/** Takes the targets of the shown releases, then the targets of the others at places that the shown ones leave uncovered. */
function covering(shown: readonly Target[], others: readonly Target[]): Target[] {
    const covered = new Set(shown.map((target) => place(target.start)))
    return [...shown, ...others.filter((target) => !covered.has(place(target.start)))]
}

function place(position: Position): string {
    return `${position.line}:${position.column}`
}
