import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync
} from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { freshPartial, writeIntoPlace } from "../src/diskCache"
import { PARTIAL_LIFETIME_MS, partialPath } from "../src/move"

const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-disk-cache-"))
const dir = join(scratch, "charts")
const target = join(dir, "web")

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

beforeEach(() => rmSync(dir, { recursive: true, force: true }))

/** Writes the folder of a chart named `name` at `folder`. */
async function chartAt(folder: string, name: string): Promise<void> {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, "Chart.yaml"), `name: ${name}\n`)
}

const hasChart = (folder: string) => existsSync(join(folder, "Chart.yaml"))

describe("partialPath", () => {
    it("hands each write of one target its own path", () => {
        expect(partialPath(target)).not.toBe(partialPath(target))
    })
})

describe("freshPartial", () => {
    it("creates the folder of the target and removes the partials that a closed window left behind", async () => {
        mkdirSync(dir, { recursive: true })
        const left = join(dir, "web.4242-1.partial")
        mkdirSync(left)
        const old = new Date(Date.now() - PARTIAL_LIFETIME_MS - 60_000)
        utimesSync(left, old, old)
        const partial = await freshPartial(target)
        expect(existsSync(partial)).toBe(false)
        expect(readdirSync(dir)).toEqual([])
    })
})

describe("writeIntoPlace", () => {
    it("moves what the fill wrote to the target and leaves no partial", async () => {
        await writeIntoPlace(target, (partial) => chartAt(partial, "web"))
        expect(readFileSync(join(target, "Chart.yaml"), "utf8")).toBe("name: web\n")
        expect(readdirSync(dir)).toEqual(["web"])
    })

    it("removes the half write of a fill that fails, and leaves the target out", async () => {
        const failing = writeIntoPlace(target, async (partial) => {
            await chartAt(partial, "web")
            throw new Error("tar: unexpected end of file")
        })
        await expect(failing).rejects.toThrow("unexpected end of file")
        expect(readdirSync(dir)).toEqual([])
    })

    it("replaces the target without a test of completeness", async () => {
        await chartAt(target, "old")
        await writeIntoPlace(target, (partial) => chartAt(partial, "web"))
        expect(readFileSync(join(target, "Chart.yaml"), "utf8")).toBe("name: web\n")
    })

    it("keeps a complete target, which another window may read, and drops its own write", async () => {
        await chartAt(target, "other")
        await writeIntoPlace(target, (partial) => chartAt(partial, "web"), hasChart)
        expect(readFileSync(join(target, "Chart.yaml"), "utf8")).toBe("name: other\n")
        expect(readdirSync(dir)).toEqual(["web"])
    })

    it("counts the write as done where another window puts a complete target in place meanwhile", async () => {
        await writeIntoPlace(
            target,
            async (partial) => {
                await chartAt(partial, "web")
                await chartAt(target, "other")
            },
            hasChart
        )
        expect(readFileSync(join(target, "Chart.yaml"), "utf8")).toBe("name: other\n")
        expect(readdirSync(dir)).toEqual(["web"])
    })

    it("replaces a target that the test of completeness refuses, such as a half folder of an older version", async () => {
        mkdirSync(target, { recursive: true })
        writeFileSync(join(target, "values.yaml"), "")
        await writeIntoPlace(target, (partial) => chartAt(partial, "web"), hasChart)
        expect(readdirSync(target)).toEqual(["Chart.yaml"])
    })
})
