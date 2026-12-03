import * as vscode from "vscode"
import {
    type Completion,
    completionsAt,
    readCompletionsAt,
    type TypedRead,
    typedRead,
    typedValuesField,
    valuesFieldCompletion
} from "../completion"
import { DOCUMENT_SELECTOR, readSettings } from "./config"
import { workspacePath } from "./valueViews"
import type { LensState } from "./state"

/**
 * Suggests keys and values in values files and in the values blocks of Applications, from the charts of the releases that read them.
 * Suggests the keys after a `.Values` read in a template, from every values file of the releases that render it.
 * The releases picked in the status bar come first. The others fill in where those cover nothing.
 */
export function registerCompletion(state: LensState): vscode.Disposable {
    return vscode.languages.registerCompletionItemProvider(
        DOCUMENT_SELECTOR,
        {
            provideCompletionItems: (document, position, _token, context) => {
                if (!readSettings().completion) return []
                const fsPath = document.uri.fsPath
                const before = document.lineAt(position.line).text.slice(0, position.character)
                const read = typedRead(before)
                if (read !== undefined) return readCompletionItems(state, fsPath, read, position)
                const field = typedValuesField(before)
                if (field !== undefined) return valuesFieldItems(state, fsPath, field, position)
                if (context.triggerCharacter === ".") return []
                if (context.triggerCharacter === " " && !afterColon(document, position)) return []
                const text = document.getText()
                const at = { line: position.line, column: position.character }
                const { shown, others } = state.fileReleases(fsPath)
                const completions = completionsAt(text, fsPath, at, shown)
                const found =
                    completions.length > 0 ? completions : completionsAt(text, fsPath, at, others)
                return found.map((completion) => completionItem(completion, position))
            }
        },
        " ",
        "."
    )
}

/** Suggests the keys after a `.Values` read in a template. The releases picked in the status bar come first, as in a values file. */
function readCompletionItems(
    state: LensState,
    fsPath: string,
    read: TypedRead,
    position: vscode.Position
): vscode.CompletionItem[] {
    const details = { allLayers: readSettings().showAllLayers, workspacePath }
    const { shown, others } = state.fileReleases(fsPath)
    const completions = readCompletionsAt(fsPath, read, shown, details)
    const found =
        completions.length > 0 ? completions : readCompletionsAt(fsPath, read, others, details)
    return found.map((completion) => completionItem(completion, position))
}

/** Suggests `Values` after `.` in a template, from every release that renders it. */
function valuesFieldItems(
    state: LensState,
    fsPath: string,
    start: number,
    position: vscode.Position
): vscode.CompletionItem[] {
    const { shown, others } = state.fileReleases(fsPath)
    return valuesFieldCompletion(fsPath, start, [...shown, ...others]).map((completion) =>
        completionItem(completion, position)
    )
}

function completionItem(completion: Completion, position: vscode.Position): vscode.CompletionItem {
    const { label, kind, shape, indent } = completion
    const item = new vscode.CompletionItem(
        { label, description: completion.detail },
        kind === "value" ? vscode.CompletionItemKind.Value : vscode.CompletionItemKind.Property
    )
    item.documentation = new vscode.MarkdownString(completion.documentation, true)
    item.keepWhitespace = true
    item.range = new vscode.Range(
        position.line,
        completion.replaceFrom,
        position.line,
        position.character
    )
    if (kind === "read" || kind === "value") {
        item.insertText = completion.text
        return item
    }
    const child = `${indent}  `
    item.insertText = new vscode.SnippetString().appendText(completion.text)
    if (shape === "map") item.insertText.appendText(`:\n${child}`).appendTabstop(0)
    else if (shape === "list") item.insertText.appendText(`:\n${child}- `).appendTabstop(0)
    else {
        item.insertText.appendText(": ").appendTabstop(0)
        item.command = { title: "Suggest values", command: "editor.action.triggerSuggest" }
    }
    return item
}

/** Whether the cursor follows the colon and the blank of a key, where its values complete. */
function afterColon(document: vscode.TextDocument, position: vscode.Position): boolean {
    return document.lineAt(position.line).text.slice(0, position.character).endsWith(": ")
}
