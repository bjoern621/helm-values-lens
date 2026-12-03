import * as vscode from "vscode"
import { releaseTitle } from "../hints"
import { agreeing, countOf } from "../text"
import type { LensState } from "./state"
import { busyText, progressTooltip } from "./steps"
import type { WorkingFile } from "./workingFile"

/**
 * Names the release that the hints of the active file follow, and how far reading or rendering the releases got.
 * While a chart downloads or a release renders, it names that step.
 * A click picks another release.
 */
export class StatusBar implements vscode.Disposable {
    private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
    private readonly disposables: vscode.Disposable[]

    constructor(
        private readonly state: LensState,
        private readonly workingFile: WorkingFile
    ) {
        this.item.command = "helmValuesLens.selectRelease"
        this.disposables = [
            this.item,
            state.onDidChange(() => this.update()),
            state.onDidChangeProgress(() => this.update()),
            workingFile.onDidChange(() => this.update())
        ]
    }

    dispose(): void {
        for (const disposable of this.disposables) disposable.dispose()
    }

    private update(): void {
        const file = this.workingFile.fsPath
        const candidates = file === undefined ? [] : this.state.choices(file)
        const progress = this.state.progress
        const busy = busyText(progress, this.state.steps.label())
        if (candidates.length === 0 && busy === undefined) {
            this.item.hide()
            return
        }
        const parts: string[] = []
        const tooltip: string[] = []
        if (busy !== undefined) {
            parts.push(`$(sync~spin) ${busy}`)
            if (progress !== undefined) tooltip.push(progressTooltip(progress))
            const steps = this.state.steps.tooltip()
            if (steps.length > 0) tooltip.push(steps.join("\n"))
        }
        if (candidates.length > 0) {
            const focus = this.state.focused(candidates)
            const count = candidates.length > 1 ? ` (${candidates.length})` : ""
            const name =
                focus === undefined
                    ? `All ${countOf(candidates.length, "release")}`
                    : `${releaseTitle(focus.spec)}${count}`
            parts.push(busy === undefined ? `$(layers) ${name}` : name)
            tooltip.push(
                candidates.length > 1
                    ? `${countOf(candidates.length, "release")} ${agreeing(candidates.length, "reads", "read")} this file. The hints follow the one named here. Click to pick another.`
                    : "The release whose values the hints show"
            )
        }
        this.item.text = parts.join(" · ")
        this.item.tooltip = tooltip.join("\n\n")
        this.item.show()
    }
}
