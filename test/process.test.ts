import { describe, expect, it } from "vitest"
import { HelmNotFoundError } from "../src/helmBinary"
import {
    ProgramFailedError,
    ProgramMissingError,
    ProgramTimeoutError,
    runHelm,
    runProgram,
    runProgramSync
} from "../src/process"

const NODE = process.execPath
const NO_PROGRAM = "/nonexistent/program"

/** The arguments that make Node run `script`. */
function script(text: string): string[] {
    return ["-e", text]
}

/** Whether a process with the id `pid` still runs. */
function running(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

describe("runProgram", () => {
    it("hands back what the program wrote to stdout and to stderr", async () => {
        const output = await runProgram(
            NODE,
            script("process.stdout.write('out'); process.stderr.write('err')"),
            { timeoutMs: 10_000 }
        )
        expect(output).toEqual({ stdout: "out", stderr: "err" })
    })

    it("keeps the output of a program that exits with another code than 0", async () => {
        const error = await runProgram(
            NODE,
            script("process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"),
            { timeoutMs: 10_000 }
        ).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(ProgramFailedError)
        expect(error).toMatchObject({ stdout: "out", stderr: "err" })
    })

    it("kills a program that runs past its timeout and names the wait", async () => {
        const error = await runProgram(
            NODE,
            script("process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)"),
            { timeoutMs: 1000 }
        ).catch((error: unknown) => error)
        expect(error).toBeInstanceOf(ProgramTimeoutError)
        expect((error as ProgramTimeoutError).message).toBe("no answer within 1 s")
        const pid = (error as ProgramTimeoutError).stdout
        expect(pid).toMatch(/^\d+$/)
        expect(running(Number(pid))).toBe(false)
    })

    it("tells a program that does not exist", async () => {
        const error = await runProgram(NO_PROGRAM, [], { timeoutMs: 10_000 }).catch(
            (error: unknown) => error
        )
        expect(error).toBeInstanceOf(ProgramMissingError)
        expect((error as ProgramMissingError).program).toBe(NO_PROGRAM)
    })

    it("refuses a run without a timeout", async () => {
        await expect(runProgram(NODE, script(""), { timeoutMs: 0 })).rejects.toThrow(
            "timeoutMs must be above 0"
        )
    })

    it("runs the program with the environment that it gets in place of the one of VS Code", async () => {
        const { stdout } = await runProgram(
            NODE,
            script("process.stdout.write(JSON.stringify([process.env.HOME, process.env.WEB]))"),
            { timeoutMs: 10_000, env: { WEB: "web" } }
        )
        expect(JSON.parse(stdout)).toEqual([null, "web"])
    })

    it("fails a program that writes more than its limit", async () => {
        await expect(
            runProgram(NODE, script("process.stdout.write('x'.repeat(1000))"), {
                timeoutMs: 10_000,
                maxOutputBytes: 100
            })
        ).rejects.toBeInstanceOf(ProgramFailedError)
    })
})

describe("runHelm", () => {
    it("tells a helm path that names no program", async () => {
        const error = await runHelm(NO_PROGRAM, ["version"], { timeoutMs: 10_000 }).catch(
            (error: unknown) => error
        )
        expect(error).toBeInstanceOf(HelmNotFoundError)
        expect((error as HelmNotFoundError).helmPath).toBe(NO_PROGRAM)
    })
})

describe("runProgramSync", () => {
    it("hands back what the program wrote to stdout", () => {
        expect(
            runProgramSync(NODE, script("process.stdout.write('out')"), { timeoutMs: 10_000 })
        ).toBe("out")
    })

    it("fails in the same kinds as runProgram", () => {
        const failure = (program: string, args: string[], timeoutMs: number) => {
            try {
                runProgramSync(program, args, { timeoutMs })
            } catch (error) {
                return error
            }
            return undefined
        }
        expect(failure(NO_PROGRAM, [], 10_000)).toBeInstanceOf(ProgramMissingError)
        const timedOut = failure(NODE, script("setInterval(() => {}, 1000)"), 300)
        expect(timedOut).toBeInstanceOf(ProgramTimeoutError)
        expect((timedOut as Error).message).toBe("no answer within 0.3 s")
        const failed = failure(NODE, script("process.stderr.write('err'); process.exit(3)"), 10_000)
        expect(failed).toBeInstanceOf(ProgramFailedError)
        expect((failed as ProgramFailedError).stderr).toBe("err")
    })
})
