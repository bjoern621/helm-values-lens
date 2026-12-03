import { isPlainMap } from "../coalesce"

/**
 * Renders the part of Go's text/template that helmfile state files use in their fields:
 * field chains (`.Values.image.tag`), literals, pipelines and a few functions of Sprig and helmfile.
 * Each other action stays unread, with the reason that `Unrenderable` carries.
 */

/** Why an action yields no text. Without a reason, the reader cannot run the action. */
export class Unrenderable extends Error {
    constructor(readonly reason?: string) {
        super(reason ?? "the reader cannot run the action")
    }
}

export interface TemplateData {
    /** The fields that `.` holds, such as `Values` and `Environment`. */
    fields: Record<string, unknown>
    /** Why a field of `.` holds nothing, by its name: `.Release` outside a release. */
    absent?: Record<string, string>
    /** Why a missing key may hold a value after all, since the values come from a source that the trace leaves out. */
    incomplete?: string
}

/** An action that the reader leaves unread, as `renderTemplate` hands it to `unread`. */
export interface UnreadAction {
    expression: string
    /** Why the action stays unread. Undefined where the reader cannot run it. */
    reason: string | undefined
}

export interface Rendering {
    text: string
    unread: UnreadAction[]
    /** The offset in the template that a character of `text` came from. A rendered value maps to its action. */
    sourceOffset: (offset: number) => number
}

interface Segment {
    out: number
    source: number
    /** Whether the segment copies the template one to one. A rendered action maps every character to its start. */
    copied: boolean
}

/**
 * Renders each action of `text` with `data`.
 * An action that stays unread gets replaced by the text that `unread` returns.
 * It keeps the whitespace around it, since that text has to stand where the action stood.
 * Without `data`, every action stays unread.
 */
export function renderTemplate(
    text: string,
    data: TemplateData | undefined,
    unread: (action: UnreadAction) => string
): Rendering {
    const segments: Segment[] = []
    const unreadActions: UnreadAction[] = []
    let out = ""
    let index = 0
    const copy = (from: number, to: number) => {
        if (to <= from) return
        segments.push({ out: out.length, source: from, copied: true })
        out += text.slice(from, to)
    }
    for (const action of actionsOf(text)) {
        let printed: string
        try {
            if (action.comment) printed = ""
            else if (data === undefined) throw new Unrenderable()
            else printed = evaluateAction(action.body, data)
        } catch (error) {
            if (!(error instanceof Unrenderable)) throw error
            copy(index, action.start)
            const each = { expression: action.text, reason: error.reason }
            unreadActions.push(each)
            segments.push({ out: out.length, source: action.start, copied: false })
            out += unread(each)
            index = action.end
            continue
        }
        let before = action.start
        if (action.trimLeft) while (before > index && /\s/.test(text[before - 1]!)) before--
        copy(index, before)
        segments.push({ out: out.length, source: action.start, copied: false })
        out += printed
        index = action.end
        if (action.trimRight) while (index < text.length && /\s/.test(text[index]!)) index++
    }
    copy(index, text.length)
    return {
        text: out,
        unread: unreadActions,
        sourceOffset: (offset) => {
            let low = 0
            let high = segments.length - 1
            let found: Segment | undefined
            while (low <= high) {
                const middle = (low + high) >> 1
                if (segments[middle]!.out <= offset) {
                    found = segments[middle]
                    low = middle + 1
                } else high = middle - 1
            }
            if (found === undefined) return offset
            return found.copied ? found.source + offset - found.out : found.source
        }
    }
}

interface Action {
    start: number
    end: number
    /** The action as written, braces included. */
    text: string
    body: string
    comment: boolean
    trimLeft: boolean
    trimRight: boolean
}

/** The actions of a template, found as Go's lexer finds them: a `}}` inside a string literal stays part of the action. */
function actionsOf(text: string): Action[] {
    const actions: Action[] = []
    let index = 0
    for (;;) {
        const start = text.indexOf("{{", index)
        if (start === -1) return actions
        let bodyStart = start + 2
        const trimLeft = text[bodyStart] === "-" && /\s/.test(text[bodyStart + 1] ?? "")
        if (trimLeft) bodyStart += 2
        const close = closingBraces(text, bodyStart)
        if (close === undefined) return actions
        let bodyEnd = close
        const trimRight = text[close - 1] === "-" && /\s/.test(text[close - 2] ?? "")
        if (trimRight) bodyEnd = close - 2
        const body = text.slice(bodyStart, Math.max(bodyStart, bodyEnd)).trim()
        actions.push({
            start,
            end: close + 2,
            text: text.slice(start, close + 2),
            body,
            comment: /^\/\*[\s\S]*\*\/$/.test(body),
            trimLeft,
            trimRight
        })
        index = close + 2
    }
}

function closingBraces(text: string, start: number): number | undefined {
    if (text.startsWith("/*", start)) {
        const end = text.indexOf("*/", start + 2)
        if (end === -1) return undefined
        const close = text.indexOf("}}", end + 2)
        return close === -1 ? undefined : close
    }
    let quote: string | undefined
    for (let index = start; index < text.length; index++) {
        const char = text[index]!
        if (quote !== undefined) {
            if (char === "\\" && quote !== "`") index++
            else if (char === quote) quote = undefined
        } else if (char === '"' || char === "`" || char === "'") quote = char
        else if (text.startsWith("}}", index)) return index
    }
    return undefined
}

type Token =
    | { kind: "field"; path: string[] }
    | { kind: "literal"; value: unknown }
    | { kind: "name"; name: string }
    | { kind: "pipe" }
    | { kind: "open" }
    | { kind: "close" }

/** Keywords and operators of a control structure or a variable, which the reader leaves to helmfile. */
const UNSUPPORTED = /^(if|else|end|range|with|define|template|block|break|continue)\b|^[$:=,]/
/** The functions whose result depends on the machine that runs helmfile. */
const MACHINE_FUNCTIONS = new Set(["env", "requiredEnv", "exec", "envExec"])

function tokenize(source: string): Token[] {
    const tokens: Token[] = []
    let index = 0
    while (index < source.length) {
        const rest = source.slice(index)
        const space = /^\s+/.exec(rest)
        if (space !== null) {
            index += space[0].length
            continue
        }
        if (UNSUPPORTED.test(rest)) throw new Unrenderable()
        let match: RegExpExecArray | null
        if (rest[0] === "|" || rest[0] === "(" || rest[0] === ")") {
            tokens.push({ kind: rest[0] === "|" ? "pipe" : rest[0] === "(" ? "open" : "close" })
            index++
        } else if ((match = /^"(?:[^"\\\n]|\\.)*"/.exec(rest)) !== null) {
            const value = goString(match[0])
            if (value === undefined) throw new Unrenderable()
            tokens.push({ kind: "literal", value })
            index += match[0].length
        } else if ((match = /^`[^`]*`/.exec(rest)) !== null) {
            tokens.push({ kind: "literal", value: match[0].slice(1, -1) })
            index += match[0].length
        } else if (
            (match = /^[+-]?(?:0[xX][\da-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?![\w.])/.exec(
                rest
            )) !== null
        ) {
            tokens.push({ kind: "literal", value: Number(match[0]) })
            index += match[0].length
        } else if ((match = /^(?:\.[A-Za-z_]\w*)+|^\.(?![\w.])/.exec(rest)) !== null) {
            // A field of a parenthesized value, such as `(get "a" .).b`.
            if (source[index - 1] === ")") throw new Unrenderable()
            const path = match[0] === "." ? [] : match[0].slice(1).split(".")
            tokens.push({ kind: "field", path })
            index += match[0].length
        } else if ((match = /^[A-Za-z_]\w*/.exec(rest)) !== null) {
            const name = match[0]
            if (name === "true" || name === "false")
                tokens.push({ kind: "literal", value: name === "true" })
            else if (name === "nil") tokens.push({ kind: "literal", value: null })
            else tokens.push({ kind: "name", name })
            index += name.length
        } else throw new Unrenderable()
    }
    return tokens
}

/** The text of a Go string literal, quotes included, with its escapes read. Undefined for an octal escape, which the reader leaves unread, and for a literal that Go refuses. */
export function goString(literal: string): string | undefined {
    const json = literal.replace(/\\(x[\da-fA-F]{2}|[\s\S])/g, (all, escape: string) => {
        if (escape === "a") return "\\u0007"
        if (escape === "v") return "\\u000b"
        if (escape === "'") return "'"
        if (escape.startsWith("x")) return `\\u00${escape.slice(1)}`
        return all
    })
    try {
        return JSON.parse(json) as string
    } catch {
        return undefined
    }
}

export function evaluateAction(source: string, data: TemplateData): string {
    const tokens = tokenize(source)
    const position = { index: 0 }
    const value = pipeline(tokens, position, data)
    if (position.index < tokens.length) throw new Unrenderable()
    return printed(value)
}

/** Evaluates the commands of a pipeline from `position` on, up to a closing parenthesis or the end. */
function pipeline(tokens: Token[], position: { index: number }, data: TemplateData): unknown {
    let value: unknown
    let piped = false
    for (;;) {
        const command: Token[] = []
        // Go evaluates every argument before it calls the function.
        const operands: unknown[] = []
        while (position.index < tokens.length) {
            const token = tokens[position.index]!
            if (token.kind === "pipe" || token.kind === "close") break
            const start = position.index++
            const head = command[0]
            const readsMachine = head?.kind === "name" && MACHINE_FUNCTIONS.has(head.name)
            try {
                if (token.kind === "open") {
                    operands.push(pipeline(tokens, position, data))
                    if (tokens[position.index]?.kind !== "close") throw new Unrenderable()
                    position.index++
                } else if (command.length === 0 && token.kind === "name") operands.push(undefined)
                else operands.push(operand(token, data))
            } catch (error) {
                // The problem names the command or variable, whatever the reader makes of the other arguments.
                if (!readsMachine || !(error instanceof Unrenderable) || error.reason !== undefined)
                    throw error
                position.index = afterArgument(tokens, start)
                operands.push(undefined)
            }
            command.push(token)
        }
        const head = command[0]
        if (head === undefined) throw new Unrenderable()
        const args = [...operands.slice(1), ...(piped ? [value] : [])]
        if (head.kind === "name") value = callFunction(head.name, args, data)
        else if (args.length > 0) throw new Unrenderable()
        else value = operands[0]
        if (tokens[position.index]?.kind !== "pipe") return value
        position.index++
        piped = true
    }
}

/** The index after the argument at `start`, past the parenthesis that closes it. */
function afterArgument(tokens: Token[], start: number): number {
    if (tokens[start]?.kind !== "open") return start + 1
    let depth = 0
    for (let index = start; index < tokens.length; index++) {
        const kind = tokens[index]!.kind
        if (kind === "open") depth++
        else if (kind === "close" && --depth === 0) return index + 1
    }
    throw new Unrenderable()
}

function operand(token: Token, data: TemplateData): unknown {
    if (token.kind === "literal") return token.value
    if (token.kind === "name") return callFunction(token.name, [], data)
    if (token.kind !== "field") throw new Unrenderable()
    const [field, ...keys] = token.path
    if (field === undefined) return data.fields
    if (!Object.hasOwn(data.fields, field)) {
        const reason = data.absent?.[field]
        throw new Unrenderable(reason ?? `which fails, since helmfile knows no field .${field}`)
    }
    let value = data.fields[field]
    let path = `.${field}`
    for (const key of keys) {
        if (!isPlainMap(value))
            throw new Unrenderable(`which fails, since ${path} holds ${typeName(value)}`)
        if (!Object.hasOwn(value, key)) throw missingKey(`${path}.${key}`, data)
        value = value[key]
        path += `.${key}`
    }
    return value
}

function missingKey(path: string, data: TemplateData): Unrenderable {
    if (data.incomplete !== undefined)
        return new Unrenderable(`which reads ${path}, while ${data.incomplete}`)
    return new Unrenderable(`which fails, since nothing sets ${path}`)
}

function callFunction(name: string, args: unknown[], data: TemplateData): unknown {
    switch (name) {
        case "default": {
            if (args.length === 0) throw new Unrenderable()
            const [fallback, value] = args
            return args.length === 1 || isEmpty(value) ? fallback : value
        }
        case "quote":
            return args
                .filter((value) => value !== null && value !== undefined)
                .map((value) => goQuote(printed(value)))
                .join(" ")
        case "squote":
            return args
                .filter((value) => value !== null && value !== undefined)
                .map((value) => `'${printed(value)}'`)
                .join(" ")
        case "get":
        case "getOrNil":
            return get(name, args, data)
        case "required": {
            const [message, value] = args
            if (value === null || value === undefined || value === "")
                throw new Unrenderable(`which fails with "${printed(message)}"`)
            return value
        }
        case "toJson":
            return goJson(args[0])
        case "env":
        case "requiredEnv":
            return environmentVariable(args[0])
        case "exec":
        case "envExec":
            throw new Unrenderable(
                `which runs the command ${printed(name === "exec" ? args[0] : args[1])}`
            )
        default:
            throw new Unrenderable()
    }
}

function environmentVariable(name: unknown): never {
    throw new Unrenderable(`which reads the environment variable ${printed(name)}`)
}

/** Helmfile's `get "a.b" [default] map`: a missing key yields the default, or fails without one. */
function get(name: string, args: unknown[], data: TemplateData): unknown {
    if (args.length < 2 || args.length > 3) throw new Unrenderable()
    const path = args[0]
    if (typeof path !== "string") throw new Unrenderable()
    const fallback = args.length === 3 ? { value: args[1] } : undefined
    let value = args[args.length - 1]
    if (path === "") return value
    for (const key of path.split(".")) {
        if (isPlainMap(value) && Object.hasOwn(value, key)) {
            value = value[key]
            continue
        }
        if (fallback !== undefined) return fallback.value
        if (name === "getOrNil") return null
        if (data.incomplete !== undefined)
            throw new Unrenderable(`which reads ${path}, while ${data.incomplete}`)
        throw new Unrenderable(`which fails, since nothing sets ${path}`)
    }
    return value
}

/** Sprig's `empty`: nil, false, zero, an empty string, list or map. */
export function isEmpty(value: unknown): boolean {
    if (value === undefined || value === null || value === "" || value === 0 || value === false)
        return true
    if (Array.isArray(value)) return value.length === 0
    if (isPlainMap(value)) return Object.keys(value).length === 0
    return false
}

function typeName(value: unknown): string {
    if (value === null || value === undefined) return "nothing"
    if (Array.isArray(value)) return "a list"
    return `the ${typeof value} ${printed(value)}`
}

/** Writes a value as Go's `%v` does, which text/template uses to print it. */
export function printed(value: unknown): string {
    if (value === undefined || value === null) return "<no value>"
    if (typeof value === "string") return value
    if (typeof value === "number") return goNumber(value)
    if (typeof value === "boolean") return String(value)
    if (Array.isArray(value)) return `[${value.map(printed).join(" ")}]`
    if (isPlainMap(value))
        return `map[${Object.keys(value)
            .sort()
            .map((key) => `${key}:${printed(value[key])}`)
            .join(" ")}]`
    return String(value)
}

/** Writes a number as Go's `%v` writes an int or a float64, with an exponent of two digits at least. */
function goNumber(value: number): string {
    if (Number.isInteger(value)) return value.toFixed(0)
    const text = String(value)
    return text.replace(/e([+-])(\d)$/, (_, sign: string, digit: string) => `e${sign}0${digit}`)
}

/** Writes a string as Go's `%q` does, for the characters that YAML texts hold. */
function goQuote(text: string): string {
    return JSON.stringify(text).replace(/\u2028|\u2029/g, (char) =>
        char === "\u2028" ? "\\u2028" : "\\u2029"
    )
}

/** Writes JSON as Go's `encoding/json` does: map keys sorted, `<`, `>`, `&` and the line and paragraph separators escaped. */
export function goJson(value: unknown): string {
    const sorted = (each: unknown): unknown => {
        if (Array.isArray(each)) return each.map(sorted)
        if (isPlainMap(each))
            return Object.fromEntries(
                Object.keys(each)
                    .sort()
                    .map((key) => [key, sorted(each[key])])
            )
        return each === undefined ? null : each
    }
    return JSON.stringify(sorted(value)).replace(
        /[<>&\u2028\u2029]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
    )
}
