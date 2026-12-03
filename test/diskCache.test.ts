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
import {
    backedOff,
    FolderRecords,
    freshPartial,
    PULL_RETRY_DELAY_MS,
    pruneUnread,
    safeName,
    shared,
    touch,
    writeIntoPlace
} from "../src/diskCache"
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

describe("pruneUnread", () => {
    const lifetime = 60_000
    const now = Date.now()
    const longAgo = new Date(now - 2 * lifetime)

    /** Writes the entries `names` into `dir`, a name ending in `/` as a folder, each last read long ago. */
    function oldEntries(...names: string[]): void {
        mkdirSync(dir, { recursive: true })
        for (const name of names) {
            const path = join(dir, name)
            if (name.endsWith("/")) mkdirSync(join(path, "templates"), { recursive: true })
            else writeFileSync(path, "")
            utimesSync(path, longAgo, longAgo)
        }
    }

    it("deletes each file and folder unread for the lifetime", async () => {
        oldEntries("0123.json", "web/")
        await pruneUnread(dir, lifetime, now)
        expect(readdirSync(dir)).toEqual([])
    })

    it("keeps an entry that touch marked as read", async () => {
        oldEntries("0123.json", "web/")
        touch(join(dir, "web"), now)
        await pruneUnread(dir, lifetime, now)
        expect(readdirSync(dir)).toEqual(["web"])
    })

    it("keeps a partial and each entry that among refuses", async () => {
        oldEntries("deps_web/", "deps_web.4242-1.partial/", "failed-pulls.json")
        await pruneUnread(dir, lifetime, now, (name) => name.startsWith("deps_"))
        expect(readdirSync(dir).sort()).toEqual(["deps_web.4242-1.partial", "failed-pulls.json"])
    })

    it("leaves a missing folder alone", async () => {
        await expect(pruneUnread(join(dir, "missing"), lifetime, now)).resolves.toBeUndefined()
    })
})

describe("shared", () => {
    it("hands callers that ask for one key at once the same run, and runs again once it settled", async () => {
        const inFlight = new Map<string, Promise<number>>()
        let runs = 0
        const work = async () => ++runs
        const [first, second] = await Promise.all([
            shared(inFlight, "web", work),
            shared(inFlight, "web", work)
        ])
        expect([first, second, inFlight.size]).toEqual([1, 1, 0])
        expect(await shared(inFlight, "web", work)).toBe(2)
    })

    it("lets the next call run again after a run that failed", async () => {
        const inFlight = new Map<string, Promise<string>>()
        await expect(
            shared(inFlight, "web", async () => {
                throw new Error("helm pull failed")
            })
        ).rejects.toThrow("helm pull failed")
        expect(await shared(inFlight, "web", async () => "pulled")).toBe("pulled")
    })
})

describe("backedOff", () => {
    const at = Date.now()

    it("holds a failure for PULL_RETRY_DELAY_MS after its try", () => {
        const failure = { at, message: "timeout" }
        expect(backedOff(failure, at + PULL_RETRY_DELAY_MS - 1)).toBe(true)
        expect(backedOff(failure, at + PULL_RETRY_DELAY_MS)).toBe(false)
    })

    it("holds a failure with retryAt until that time", () => {
        expect(backedOff({ at, message: "locked", retryAt: at + 60_000 }, at + 60_000)).toBe(false)
    })

    it("lets a try run without a failure", () => {
        expect(backedOff(undefined, at)).toBe(false)
    })
})

describe("safeName", () => {
    it("drops the scheme and replaces each run of other characters", () => {
        expect(safeName("https://charts.example.com/stable")).toBe("charts.example.com_stable")
    })

    it("cuts a long name and keeps two long names that share a start apart", () => {
        const start = `oci://registry.example.com/${"a".repeat(300)}`
        const first = safeName(`${start}/web`)
        expect(first.length).toBeLessThanOrEqual(200)
        expect(first).not.toBe(safeName(`${start}/api`))
    })
})

describe("FolderRecords", () => {
    const file = join(dir, "failed-pulls.json")
    const web = join(dir, "web_1.0.0")
    const api = join(dir, "api_2.0.0")
    const other = join(scratch, "other", "web_1.0.0")

    beforeEach(() => rmSync(join(scratch, "other"), { recursive: true, force: true }))

    it("reads the records that another window saved, and saves each change of a folder", () => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, JSON.stringify({ [web]: "saved" }))
        const records = new FolderRecords<string>("failed-pulls.json")
        expect(records.get(web)).toBe("saved")
        records.set(api, "new")
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ [web]: "saved", [api]: "new" })
    })

    it("keeps a record in memory over one that the file gets after the first read", () => {
        const records = new FolderRecords<string>("failed-pulls.json")
        records.set(web, "mine")
        writeFileSync(file, JSON.stringify({ [web]: "theirs" }))
        expect(records.get(web)).toBe("mine")
    })

    it("writes the records of each folder into the file of that folder alone", () => {
        const records = new FolderRecords<string>("failed-pulls.json")
        records.set(web, "here")
        records.set(other, "there")
        expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual([web])
    })

    it("clears one folder and its file, and keeps the records of another folder", () => {
        const records = new FolderRecords<string>("failed-pulls.json")
        records.set(web, "here")
        records.set(other, "there")
        records.clear(dir)
        expect([records.get(web), records.get(other), existsSync(file)]).toEqual([
            undefined,
            "there",
            false
        ])
    })

    it("replaces each record of one folder and saves them", () => {
        const records = new FolderRecords<{ at: number }>("resolved-versions.json")
        records.set(web, { at: 5 })
        records.set(other, { at: 5 })
        records.replaceEach(dir, () => ({ at: 0 }))
        expect([records.get(web), records.get(other)]).toEqual([{ at: 0 }, { at: 5 }])
        const again = new FolderRecords<{ at: number }>("resolved-versions.json")
        expect(again.get(web)).toEqual({ at: 0 })
    })
})
