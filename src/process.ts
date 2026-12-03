import { execFile, execFileSync } from "node:child_process"
import { statSync } from "node:fs"
import { delimiter, isAbsolute, join, sep } from "node:path"
import { promisify } from "node:util"
import { HelmNotFoundError } from "./helmBinary"
import { messageOf } from "./text"

const run = promisify(execFile)

/** The most output that a program may write to stdout or to stderr, such as `helm template` of a large chart or `git for-each-ref` on a mirror with many tags. */
export const PROCESS_MAX_OUTPUT_BYTES = 64 * 1024 * 1024

export interface RunOptions {
    /** How long the program may run before it gets killed. Must be above 0. */
    timeoutMs: number
    maxOutputBytes?: number
    /** Replaces the environment of VS Code, as the `env` of `execFile` does. */
    env?: NodeJS.ProcessEnv
    /** Kills the program on abort. The run then rejects with the `AbortError` of Node. */
    signal?: AbortSignal
}

export interface ProgramOutput {
    stdout: string
    stderr: string
}

/** The program did not start: `program` names no program on this machine. */
export class ProgramMissingError extends Error {
    constructor(readonly program: string) {
        super(`${program} did not start. Install it and put it on the PATH of VS Code.`)
    }
}

/** A program that started and failed, with what it wrote before it ended. */
export class ProgramError extends Error {
    constructor(
        message: string,
        readonly stdout: string,
        readonly stderr: string
    ) {
        super(message)
    }
}

/** The program ended with another exit code than 0, wrote more than its limit or did not start for another reason than a missing file. */
export class ProgramFailedError extends ProgramError {}

/** The program ran for `timeoutMs` and got killed. The message names the wait, such as "no answer within 60 s". */
export class ProgramTimeoutError extends ProgramError {
    constructor(
        readonly timeoutMs: number,
        stdout: string,
        stderr: string
    ) {
        super(`no answer within ${timeoutMs / 1000} s`, stdout, stderr)
    }
}

/**
 * Runs `program` with `args` and hands back what it wrote.
 * Rejects with `ProgramMissingError`, `ProgramTimeoutError` or `ProgramFailedError`, and on abort with the `AbortError` of Node.
 * Can be called concurrently.
 */
export async function runProgram(
    program: string,
    args: readonly string[],
    options: RunOptions
): Promise<ProgramOutput> {
    assertTimeout(options.timeoutMs)
    try {
        return await run(program, args, {
            timeout: options.timeoutMs,
            maxBuffer: options.maxOutputBytes ?? PROCESS_MAX_OUTPUT_BYTES,
            env: options.env,
            signal: options.signal,
            windowsHide: true
        })
    } catch (error) {
        if ((error as Error).name === "AbortError") throw error
        const { code, killed, stdout = "", stderr = "" } = error as NodeFailure
        if (code === "ENOENT") throw new ProgramMissingError(program)
        // Node kills the program on its timeout alone, since nothing else here calls `kill`.
        if (killed === true) throw new ProgramTimeoutError(options.timeoutMs, stdout, stderr)
        throw new ProgramFailedError(messageOf(error), stdout, stderr)
    }
}

/**
 * Runs `program` as `runProgram` does, holding the extension host until it ends.
 * Hands back what it wrote to stdout.
 */
export function runProgramSync(
    program: string,
    args: readonly string[],
    options: Omit<RunOptions, "signal">
): string {
    assertTimeout(options.timeoutMs)
    try {
        return execFileSync(program, args, {
            timeout: options.timeoutMs,
            maxBuffer: options.maxOutputBytes ?? PROCESS_MAX_OUTPUT_BYTES,
            env: options.env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true
        })
    } catch (error) {
        const { code, stdout = "", stderr = "" } = error as NodeFailure
        if (code === "ENOENT") throw new ProgramMissingError(program)
        if (code === "ETIMEDOUT")
            throw new ProgramTimeoutError(options.timeoutMs, String(stdout), String(stderr))
        throw new ProgramFailedError(messageOf(error), String(stdout), String(stderr))
    }
}

/** Runs helm as `runProgram` does. A `helmPath` that names no program rejects with `HelmNotFoundError`. */
export async function runHelm(
    helmPath: string,
    args: readonly string[],
    options: RunOptions
): Promise<ProgramOutput> {
    try {
        return await runProgram(helmPath, args, options)
    } catch (error) {
        if (error instanceof ProgramMissingError) throw new HelmNotFoundError(helmPath)
        throw error
    }
}

/** Finds the file that `runProgram` starts for `program`, searching `PATH` for a bare name as Node does. */
export function programPath(program: string): string | undefined {
    if (isAbsolute(program) || program.includes("/") || program.includes(sep)) return program
    const extensions =
        process.platform === "win32"
            ? ["", ...(process.env.PATHEXT ?? ".EXE").split(delimiter)]
            : [""]
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (dir === "") continue
        for (const extension of extensions) {
            const path = join(dir, program + extension)
            if (statSync(path, { throwIfNoEntry: false })?.isFile() === true) return path
        }
    }
    return undefined
}

/** The fields that Node puts on the error of a program that failed. */
interface NodeFailure {
    code?: unknown
    killed?: boolean
    stdout?: string
    stderr?: string
}

function assertTimeout(timeoutMs: number): void {
    if (!(timeoutMs > 0))
        throw new Error(`timeoutMs must be above 0, since a program without one may hang forever`)
}
