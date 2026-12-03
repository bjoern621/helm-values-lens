import type { WorkspacePath } from "./hints"
import type { SourceNote } from "./sources/types"

/**
 * The message of a thrown value: `message` of an Error, the value as text otherwise.
 * It leaves out the name that `String` puts in front, such as `YAMLParseError: `.
 */
export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/** A URL without the user name or the token that it may carry, for a log line or a message. */
export function displayURL(url: string): string {
    return url.replace(/^([a-z+]+:\/\/)[^@/]+@/i, "$1")
}

/** The first line of an error or a text, for a message that fits one line. */
export function firstLine(error: unknown): string {
    return messageOf(error).split("\n")[0]!
}

/** The output of a failed helm command, split around the line that names the failure. */
export interface HelmError {
    /** The line after `Error: `, or the first line where no line starts so. */
    headline: string
    /** The lines after the headline, such as each value that a schema refused. */
    details: string[]
    /** The lines that helm logged before the headline, such as `level=INFO msg="warning: ..."`. */
    logged: string[]
}

/** Splits an error of helm into its headline and the lines around it, blank lines left out. */
export function helmError(error: unknown): HelmError {
    const lines = messageOf(error)
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== "")
    const at = Math.max(
        lines.findIndex((line) => line.startsWith("Error: ")),
        0
    )
    return {
        headline: (lines[at] ?? "").replace(/^Error: /, ""),
        details: lines.slice(at + 1),
        logged: lines.slice(0, at)
    }
}

/** An error of helm for the output channel: the headline, then every other line indented under it. */
export function loggedHelmError(error: unknown): string {
    const { headline, details, logged } = helmError(error)
    return indented(headline, [...details, ...logged])
}

/** An error about one file. A message on screen names the file through `errorLines`, from its workspace folder. */
export class FileError extends Error {
    constructor(
        readonly fsPath: string,
        readonly problem: string
    ) {
        super(`${fsPath} ${problem}`)
    }
}

/**
 * Splits an error into its first line and the lines after it, blank lines left out.
 * A `FileError` names its file through `workspacePath`.
 */
export function errorLines(
    error: unknown,
    workspacePath: WorkspacePath = (fsPath) => fsPath
): { headline: string; details: string[] } {
    const message =
        error instanceof FileError
            ? `${workspacePath(error.fsPath)} ${error.problem}`
            : messageOf(error)
    const [headline = "", ...details] = message
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== "")
    return { headline, details }
}

/** Names a line of a file on screen, such as `apps/web.yaml:12`. `line` counts from 0, as a YAML position does. */
export function fileLine(workspacePath: WorkspacePath, fsPath: string, line: number): string {
    return `${workspacePath(fsPath)}:${line + 1}`
}

/** A note of a reader as one line of the output channel or a tooltip, with the file and line that it concerns. */
export function noteLine(
    { fsPath, start, message }: SourceNote,
    workspacePath: WorkspacePath
): string {
    return `${message} (${fileLine(workspacePath, fsPath, start.line)})`
}

/** A headline for the output channel, with each of `details` indented on a line of its own under it. */
export function indented(headline: string, details: readonly string[]): string {
    return [headline, ...details.map((line) => `    ${line}`)].join("\n")
}

/**
 * Joins the lines of an error into one line for a message that has to fit one.
 * A line that ends on a colon runs on into the next, such as `yaml: unmarshal errors:` into `line 6: key "version" already set in map`. Every other line ends on `; `.
 */
export function inOneLine(lines: readonly string[]): string {
    return lines
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .reduce(
            (text, line) =>
                text === "" ? line : `${text}${text.endsWith(":") ? " " : "; "}${line}`,
            ""
        )
}

/** A count with its noun, the noun in the plural unless the count equals one. */
export function countOf(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? "" : "s"}`
}

/** The verb form that agrees with a count: `singular` for one, `plural` for every other count. */
export function agreeing(n: number, singular: string, plural: string): string {
    return n === 1 ? singular : plural
}

/** Joins the first `shown` names with commas and "and", naming how many more the list leaves out. */
export function listed(names: readonly string[], shown: number): string {
    const rest = names.length - shown
    if (rest > 0) return `${names.slice(0, shown).join(", ")} and ${rest} more`
    if (names.length <= 1) return names.join("")
    return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}
