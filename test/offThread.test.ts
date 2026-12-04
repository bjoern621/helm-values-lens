import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, describe, expect, it } from "vitest"
import { SILENT } from "../src/log"
import { OffThread } from "../src/offThread"

const scratch = mkdtempSync(join(tmpdir(), "off-thread-test-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** Writes a worker that answers a request with what `answer` returns for it. It holds the first two answers and sends them in reverse order. */
function workerFile(name: string, answer: string): string {
    const file = join(scratch, `${name}.cjs`)
    writeFileSync(
        file,
        `const { parentPort } = require("node:worker_threads")
const replies = []
parentPort.on("message", (request) => { const reply = (${answer})(request); if (reply) replies.push(reply); if (replies.length === 2) for (const each of replies.reverse()) parentPort.postMessage(each) })`
    )
    return file
}

describe("OffThread", () => {
    const pool = new OffThread()
    afterEach(() => pool.stop())

    it("runs a job on the calling thread where no worker started", async () => {
        expect(await pool.run("treeStamps", { dirs: ["web"] }, () => [["here"]])).toEqual([
            ["here"]
        ])
    })

    it("hands each job the answer to its own request, whatever order the answers come in", async () => {
        pool.start(workerFile("echo", "({ id, args }) => ({ id, result: [args.dirs] })"), SILENT)
        const web = pool.run("treeStamps", { dirs: ["web"] }, () => [])
        const api = pool.run("treeStamps", { dirs: ["api"] }, () => [])
        expect(await Promise.all([web, api])).toEqual([[["web"]], [["api"]]])
    })

    it("rejects a job with the error that the worker answered", async () => {
        pool.start(workerFile("fails", "({ id }) => ({ id, error: 'ENOTDIR: web' })"), SILENT)
        const outcomes = await Promise.allSettled([
            pool.run("treeStamps", { dirs: ["web"] }, () => []),
            pool.run("treeStamps", { dirs: ["api"] }, () => [])
        ])
        expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"])
        expect(String((outcomes[0] as PromiseRejectedResult).reason)).toContain("ENOTDIR: web")
    })

    it("runs the waiting jobs and every later one on the calling thread once the worker dies", async () => {
        const warnings: string[] = []
        pool.start(workerFile("dies", "() => process.exit(3)"), {
            ...SILENT,
            warn: (message) => warnings.push(message)
        })
        expect(await pool.run("treeStamps", { dirs: ["web"] }, () => [["here"]])).toEqual([
            ["here"]
        ])
        expect(await pool.run("treeStamps", { dirs: ["api"] }, () => [["later"]])).toEqual([
            ["later"]
        ])
        expect(warnings).toHaveLength(1)
    })

    it("runs a job on the calling thread where the worker file does not exist", async () => {
        pool.start(join(scratch, "missing.cjs"), SILENT)
        expect(await pool.run("treeStamps", { dirs: ["web"] }, () => [["here"]])).toEqual([
            ["here"]
        ])
    })
})
