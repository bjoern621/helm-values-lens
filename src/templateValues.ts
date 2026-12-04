import { renderedDocuments, sourceFile } from "./manifests"
import { sameFile } from "./paths"
import { type Release, VALUES_READ } from "./release"

/** What a template action wrote into the output of `helm template`, found by matching its line against the rendered lines. */
export interface ActionValue {
    line: number
    /** The column right after the `}}` of the action. */
    column: number
    /** The variable that an assignment such as `{{ $name := include "web.name" . }}` sets, which takes the value of its first use. */
    variable?: string
    value: string
}

/** The values of a release that a template reads as `.Release.Name` and `.Release.Namespace`. */
export interface ReleaseFacts {
    name: string
    /** Undefined where helm takes the namespace of the kube context. */
    namespace: string | undefined
}

interface Action {
    line: number
    /** The line of the `}}` of the action. */
    lastLine: number
    start: number
    end: number
    body: string
    trimsBefore: boolean
    trimsAfter: boolean
}

/** Functions whose output spans several lines, of which a line pattern matches the first alone. */
const MULTI_LINE_OUTPUT = /\b(n?indent|toYaml|toToml)\b|\.Files\./

type ActionKind = "output" | "control" | "opens" | "closes" | "define" | "assignment" | "comment"

/**
 * Finds the value that each template action of `text` wrote, from the rendered `documents` of that template.
 * A line becomes a pattern with one group per action and its text around them.
 * A value counts where every rendered line that the pattern matches gives the same value, so that a line in a `range` with differing items, in an `if` that rendered nothing or in a `define` gets no value.
 * A rendered line equal to a line of plain text in the template counts for that text alone.
 * A line with a trim marker such as `{{-` gets no value, since helm joins it with the lines around it.
 * A line that reads `.Values` gets none either, since the read shows the value.
 * `text` must hold the template as helm rendered it.
 */
export function actionValues(
    text: string,
    documents: readonly string[],
    facts: ReleaseFacts
): ActionValue[] {
    const lines = text.split("\n")
    const actions = actionsOf(text)
    const byLine = new Map<number, Action[]>()
    for (const action of actions)
        byLine.set(action.line, [...(byLine.get(action.line) ?? []), action])
    const defined = linesInDefine(actions, lines.length)
    const inAction = new Set(actions.flatMap((action) => range(action.line + 1, action.lastLine)))
    const plain = new Set(
        lines.filter(
            (line, index) => !byLine.has(index) && !defined.has(index) && !inAction.has(index)
        )
    )
    const rendered = documents
        .flatMap((document) => document.split("\n"))
        .filter((line) => !line.startsWith("# Source: ") && !plain.has(line))
    const values: ActionValue[] = []
    const uses = new Map<string, string | undefined>()
    lines.forEach((line, index) => {
        const onLine = byLine.get(index)
        if (onLine === undefined || defined.has(index)) return
        if (index > 0 && /-\s*\}\}\s*$/.test(lines[index - 1]!)) return
        if (
            onLine.some(
                (action) =>
                    action.lastLine !== index ||
                    action.trimsBefore ||
                    action.trimsAfter ||
                    MULTI_LINE_OUTPUT.test(action.body)
            )
        )
            return
        const kinds = onLine.map((action) => kindOf(action.body))
        if (
            !kinds.includes("output") ||
            kinds.some((kind) => kind !== "output" && kind !== "comment")
        )
            return
        const found = matchLine(line, onLine, kinds, rendered, facts)
        if (found === undefined) return
        onLine.forEach((action, at) => {
            const value = found[at]
            if (value === undefined) return
            // The read of `.Values` has its hint from `templateHints`. It still takes part in the match of the line.
            if (new RegExp(VALUES_READ.source).test(action.body)) return
            values.push({ line: index, column: action.end, value })
            const variable = /^\$\w+$/.exec(action.body)?.[0]
            if (variable !== undefined && !uses.has(variable)) uses.set(variable, value)
        })
    })
    for (const action of actions) {
        if (defined.has(action.line) || kindOf(action.body) !== "assignment") continue
        const variable = /^\$\w+/.exec(action.body)![0]
        const value = uses.get(variable)
        if (value !== undefined && assignmentsOf(actions, variable) === 1)
            values.push({ line: action.line, column: action.end, variable, value })
    }
    return values
}

/**
 * Matches the pattern of one template line against the rendered lines.
 * Hands back the value of each output action, or undefined where no rendered line matches or two give different values.
 * Several actions on a line count where the shortest and the longest reading agree.
 */
function matchLine(
    line: string,
    actions: readonly Action[],
    kinds: readonly ActionKind[],
    rendered: readonly string[],
    facts: ReleaseFacts
): (string | undefined)[] | undefined {
    const pattern = (group: string) => {
        let source = "^"
        let from = 0
        const groups: number[] = []
        actions.forEach((action, at) => {
            source += escaped(line.slice(from, action.start))
            from = action.end
            if (kinds[at] === "comment") return
            const fact = factOf(action.body, facts)
            if (fact !== undefined) source += escaped(fact)
            else {
                source += group
                groups.push(at)
            }
        })
        return { regex: new RegExp(source + escaped(line.slice(from)) + "$"), groups }
    }
    const lazy = pattern("(.*?)")
    const greedy = pattern("(.*)")
    let found: string[] | undefined
    for (const text of rendered) {
        const short = lazy.regex.exec(text)
        if (short === null) continue
        const long = greedy.regex.exec(text)!
        const values = short.slice(1)
        if (values.some((value, at) => value !== long[at + 1])) return undefined
        if (found !== undefined && values.some((value, at) => value !== found![at]))
            return undefined
        found = values
    }
    if (found === undefined) return undefined
    const result: (string | undefined)[] = actions.map((action, at) =>
        kinds[at] === "comment" ? undefined : factOf(action.body, facts)
    )
    lazy.groups.forEach((at, group) => (result[at] = found![group]))
    return result
}

/** The value of an action that names a fact of the release alone, such as `{{ .Release.Name }}`. */
function factOf(body: string, facts: ReleaseFacts): string | undefined {
    if (/^\$?\.Release\.Name$/.test(body)) return facts.name
    if (/^\$?\.Release\.Namespace$/.test(body)) return facts.namespace
    return undefined
}

function escaped(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function actionsOf(text: string): Action[] {
    const starts = [0]
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1))
        starts.push(index + 1)
    const lineAt = (offset: number) => {
        let line = 0
        while (line + 1 < starts.length && starts[line + 1]! <= offset) line++
        return line
    }
    return [...text.matchAll(/\{\{(-?)([\s\S]*?)(-?)\}\}/g)].map((match) => {
        const line = lineAt(match.index)
        const end = match.index + match[0].length
        return {
            line,
            lastLine: lineAt(end - 1),
            start: match.index - starts[line]!,
            end: end - starts[line]!,
            body: match[2]!.trim(),
            trimsBefore: match[1] === "-",
            trimsAfter: match[3] === "-"
        }
    })
}

function kindOf(body: string): ActionKind {
    if (body.startsWith("/*")) return "comment"
    if (/^(define|block)\b/.test(body)) return "define"
    if (/^(if|range|with)\b/.test(body)) return "opens"
    if (body === "end") return "closes"
    if (/^(else|break|continue)\b/.test(body)) return "control"
    if (/^\$\w+\s*:?=(?!=)/.test(body)) return "assignment"
    return "output"
}

/** The lines inside a `define` or a `block`, whose text renders wherever an `include` or a `template` calls it. */
function linesInDefine(actions: readonly Action[], lineCount: number): Set<number> {
    const lines = new Set<number>()
    const open: ActionKind[] = []
    let start = 0
    for (const action of actions) {
        const kind = kindOf(action.body)
        if (kind === "opens" || kind === "define") {
            if (kind === "define" && !open.includes("define")) start = action.line
            open.push(kind)
        } else if (kind === "closes") {
            const closed = open.pop()
            if (closed === "define" && !open.includes("define"))
                for (const line of range(start, action.lastLine)) lines.add(line)
        }
    }
    if (open.includes("define")) for (const line of range(start, lineCount - 1)) lines.add(line)
    return lines
}

/** The numbers from `first` to `last`, both included. */
function range(first: number, last: number): number[] {
    return Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index)
}

/** How often the template sets `variable`, with `:=` or with `=`. */
function assignmentsOf(actions: readonly Action[], variable: string): number {
    const sets = new RegExp(`(^|[\\s,])${escaped(variable)}\\s*:?=(?!=)`)
    return actions.filter((action) => sets.test(action.body)).length
}

/** Finds the values that the template at `fsPath` wrote in the render of `release`, from the documents whose `# Source:` line names that template. */
export function releaseActionValues(
    release: Release,
    manifests: string,
    fsPath: string,
    text: string
): ActionValue[] {
    const documents = renderedDocuments(manifests)
        .filter(
            (document) =>
                document.templatePath !== undefined &&
                sameFile(sourceFile(release.chart, document.templatePath), fsPath)
        )
        .map((document) => document.text)
    if (documents.length === 0) return []
    return actionValues(text, documents, {
        name: release.spec.releaseName,
        namespace: release.spec.namespace
    })
}
