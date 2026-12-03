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
import { cp, rename, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import {
    dropStalePartials,
    MOVE_FIRST_RETRY_DELAY_MS,
    MOVE_RETRY_DURATION_MS,
    moveIfFree,
    moveIntoPlace,
    type MoveSteps,
    PARTIAL_LIFETIME_MS,
    removeTree,
    removeTreeSync,
    TargetTakenError
} from "../src/move"

const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-move-"))
const from = join(scratch, "web.partial")
const to = join(scratch, "web")

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

beforeEach(() => {
    rmSync(from, { recursive: true, force: true })
    rmSync(to, { recursive: true, force: true })
    mkdirSync(from)
    writeFileSync(join(from, "Chart.yaml"), "name: web\n")
})

function codeError(code: string): Error {
    return Object.assign(new Error(`${code}: operation refused`), { code })
}

/** Steps on the disk whose renames fail with `code` for the first `refusals` tries, recording each wait in place of waiting. */
function refusingSteps(code: string, refusals: number) {
    const waits: number[] = []
    let refused = 0
    const steps: MoveSteps = {
        rename: async (a, b) => {
            if (refused++ < refusals) throw codeError(code)
            await rename(a, b)
        },
        copy: (a, b) => cp(a, b, { recursive: true, force: true }),
        remove: (path) => rm(path, { recursive: true, force: true }),
        isFolder: async (path) => (await stat(path)).isDirectory(),
        wait: async (ms) => {
            waits.push(ms)
        }
    }
    return { steps, waits }
}

describe("moveIntoPlace", () => {
    it("renames again after a lock lets go, waiting twice as long before each try", async () => {
        const { steps, waits } = refusingSteps("EPERM", 3)
        await moveIntoPlace(from, to, steps)
        expect(waits).toEqual([1, 2, 4].map((n) => n * MOVE_FIRST_RETRY_DELAY_MS))
        expect(readFileSync(join(to, "Chart.yaml"), "utf8")).toBe("name: web\n")
        expect(existsSync(from)).toBe(false)
    })

    it("copies the folder once the renames stay refused", async () => {
        const { steps, waits } = refusingSteps("EBUSY", Infinity)
        await moveIntoPlace(from, to, steps)
        expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(MOVE_RETRY_DURATION_MS)
        expect(readFileSync(join(to, "Chart.yaml"), "utf8")).toBe("name: web\n")
        expect(existsSync(from)).toBe(false)
    })

    it("replaces a folder at the destination", async () => {
        mkdirSync(to)
        writeFileSync(join(to, "stale.yaml"), "")
        await moveIntoPlace(from, to)
        expect(readdirSync(to)).toEqual(["Chart.yaml"])
    })

    it("removes the source and a half copy where the copy fails", async () => {
        const { steps } = refusingSteps("EACCES", Infinity)
        steps.copy = async (a, b) => {
            mkdirSync(b)
            writeFileSync(join(b, "Chart.yaml"), "name: web\n")
            throw codeError("ENOSPC")
        }
        await expect(moveIntoPlace(from, to, steps)).rejects.toThrow("ENOSPC")
        expect(existsSync(from)).toBe(false)
        expect(existsSync(to)).toBe(false)
    })

    it("fails at once and removes the source on an error that no lock explains", async () => {
        const { steps, waits } = refusingSteps("EXDEV", 1)
        await expect(moveIntoPlace(from, to, steps)).rejects.toThrow("EXDEV")
        expect(waits).toEqual([])
        expect(existsSync(from)).toBe(false)
    })
})

describe("moveIfFree", () => {
    it("moves to a destination that does not exist", async () => {
        await moveIfFree(from, to)
        expect(readFileSync(join(to, "Chart.yaml"), "utf8")).toBe("name: web\n")
    })

    it("keeps the folder at the destination, removes the source and names the clash", async () => {
        mkdirSync(to)
        writeFileSync(join(to, "Chart.yaml"), "name: other\n")
        await expect(moveIfFree(from, to)).rejects.toBeInstanceOf(TargetTakenError)
        expect(readFileSync(join(to, "Chart.yaml"), "utf8")).toBe("name: other\n")
        expect(existsSync(from)).toBe(false)
    })

    it("names the clash where another process puts the destination in place during a rename that Windows refuses", async () => {
        const { steps } = refusingSteps("EPERM", Infinity)
        steps.rename = async () => {
            mkdirSync(to, { recursive: true })
            throw codeError("EPERM")
        }
        await expect(moveIfFree(from, to, steps)).rejects.toBeInstanceOf(TargetTakenError)
        expect(readdirSync(to)).toEqual([])
    })
})

describe("dropStalePartials", () => {
    it("removes the partials older than their lifetime and keeps every other entry", async () => {
        const dir = join(scratch, "cache")
        mkdirSync(dir, { recursive: true })
        const now = Date.now()
        const old = (now - PARTIAL_LIFETIME_MS - 60_000) / 1000
        for (const name of ["web.1.partial", "api.partial", "web.2.partial", "web"]) {
            mkdirSync(join(dir, name))
            if (name !== "web.2.partial") utimesSync(join(dir, name), old, old)
        }
        await dropStalePartials(dir, now)
        expect(readdirSync(dir).sort()).toEqual(["web", "web.2.partial"])
    })
})

describe("removeTree", () => {
    it("removes a file, a folder with all it holds and nothing where the path leads nowhere", async () => {
        const file = join(from, "Chart.yaml")
        removeTreeSync(file)
        expect(existsSync(file)).toBe(false)
        mkdirSync(join(from, "templates"))
        writeFileSync(join(from, "templates", "web.yaml"), "kind: Service\n")
        removeTreeSync(from)
        expect(existsSync(from)).toBe(false)
        removeTreeSync(from)
        await removeTree(from)
    })
})
