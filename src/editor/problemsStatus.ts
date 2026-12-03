import * as vscode from "vscode"
import { releaseTitle } from "../hints"
import { countOf, helmError } from "../text"
import { SETTINGS_SECTION } from "./config"
import type { LensState } from "./state"

/** How many problems of one kind the tooltip lists before it counts the rest. */
export const TOOLTIP_PROBLEMS_PER_KIND = 5

const SHOW_COMMAND = "helmValuesLens.showProblems"

interface ProblemKind {
    heading: (n: number) => string
    lines: string[]
}

/**
 * Counts what kept the releases of the workspace from loading or rendering, and the problems that the releases and their files show.
 * The tooltip lists them by kind, whichever file the editor holds.
 * A click opens the Problems panel, or the output where the problem markers are off.
 */
export class ProblemsStatus implements vscode.Disposable {
    private readonly item = vscode.window.createStatusBarItem(
        "helmValuesLens.problems",
        vscode.StatusBarAlignment.Left,
        49
    )
    private readonly disposables: vscode.Disposable[]

    constructor(
        private readonly state: LensState,
        output: vscode.LogOutputChannel
    ) {
        this.item.name = "Helm Values Lens problems"
        this.item.command = SHOW_COMMAND
        this.disposables = [
            this.item,
            vscode.commands.registerCommand(SHOW_COMMAND, () => {
                if (markersShown())
                    void vscode.commands.executeCommand("workbench.actions.view.problems")
                else output.show(true)
            }),
            state.onDidChange(() => this.update()),
            state.onDidRender(() => this.update())
        ]
    }

    dispose(): void {
        for (const disposable of this.disposables) disposable.dispose()
    }

    private update(): void {
        const kinds = problemKinds(this.state).filter((kind) => kind.lines.length > 0)
        const total = kinds.reduce((sum, kind) => sum + kind.lines.length, 0)
        if (total === 0) {
            this.item.hide()
            return
        }
        const where = markersShown()
            ? "Click to open the Problems panel."
            : "Click to open the output of Helm Values Lens."
        this.item.text = `$(warning) ${total}`
        this.item.tooltip = [
            `${countOf(total, "problem")} with the releases of the workspace`,
            ...kinds.map((kind) =>
                [kind.heading(kind.lines.length), ...capped(kind.lines)].join("\n")
            ),
            where
        ].join("\n\n")
        this.item.show()
    }
}

function problemKinds(state: LensState): ProblemKind[] {
    return [
        {
            heading: (n) => `${countOf(n, "release")} could not load the chart`,
            lines: state.failures.map(({ spec, reason }) => `${releaseTitle(spec)}: ${reason}`)
        },
        {
            heading: (n) => `helm template could not render ${countOf(n, "release")}`,
            lines: state.releases.flatMap((release) => {
                const error = state.renderError(release.spec.id)
                return error === undefined
                    ? []
                    : [`${releaseTitle(release.spec)}: ${helmError(error).headline}`]
            })
        },
        {
            heading: (n) => `${countOf(n, "problem")} of releases`,
            lines: state.releases.flatMap((release) =>
                release.problems.map((problem) => `${releaseTitle(release.spec)}: ${problem}`)
            )
        },
        {
            heading: (n) => `${countOf(n, "warning")} in release files`,
            lines: state.notes.map(
                ({ fsPath, start, message }) =>
                    `${message} (${vscode.workspace.asRelativePath(fsPath)}:${start.line + 1})`
            )
        }
    ]
}

/** Whether the Problems panel holds the problems, which the setting `diagnostics.enabled` decides. */
function markersShown(): boolean {
    return vscode.workspace.getConfiguration(SETTINGS_SECTION).get("diagnostics.enabled", true)
}

function capped(lines: readonly string[]): string[] {
    const rest = lines.length - TOOLTIP_PROBLEMS_PER_KIND
    if (rest <= 0) return [...lines]
    return [...lines.slice(0, TOOLTIP_PROBLEMS_PER_KIND), `and ${rest} more`]
}
