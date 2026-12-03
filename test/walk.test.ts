import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { HelmNotFoundError } from "../src/helmBinary"
import { renderRelease } from "../src/render"
import { helmError } from "../src/text"
import {
    findReleases,
    indexWorkspace,
    indexWorkspaceInBackground,
    loadRelease
} from "../src/workspace"
import { FIXTURES } from "./fixtures"

const CACHE = join(__dirname, ".cache")
const NO_HELM = join(__dirname, "no-such-helm")

describe("the walk over the workspace", () => {
    it("finds the same folders, files and charts in the background", async () => {
        expect(await indexWorkspaceInBackground([FIXTURES])).toEqual(indexWorkspace([FIXTURES]))
    })

    it("skips a folder that a pattern of exclude matches, with everything below it", () => {
        const all = indexWorkspace([FIXTURES])
        const kept = indexWorkspace([FIXTURES], ["charts"])
        const charts = join(FIXTURES, "charts")
        expect(all.dirs.some((dir) => dir.startsWith(charts))).toBe(true)
        expect(kept.dirs.some((dir) => dir.startsWith(charts))).toBe(false)
        expect(kept.files.some((file) => file.startsWith(charts))).toBe(false)
    })

    it("matches a pattern with ** at any depth", () => {
        const kept = indexWorkspace([FIXTURES], ["**/app"])
        expect(kept.charts.map((chart) => chart.name)).not.toContain("app")
    })
})

describe("a helm path that names no program", () => {
    const release = async () => {
        const spec = findReleases([FIXTURES]).find(
            (candidate) => candidate.chart.kind === "directory"
        )!
        return loadRelease(spec, CACHE, NO_HELM)
    }

    it("fails a render with a message naming the setting", async () => {
        const error = await renderRelease(await release(), NO_HELM).catch((error) => error)
        expect(error).toBeInstanceOf(HelmNotFoundError)
        expect(error.message).toContain("helmValuesLens.helmPath")
    })
})

describe("a render that runs past its timeout", () => {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-hang-"))
    afterAll(() => rmSync(scratch, { recursive: true, force: true }))

    it("names the wait in place of the command that got killed", async () => {
        const helm = join(scratch, "helm")
        writeFileSync(helm, "#!/usr/bin/env node\nsetInterval(() => {}, 1000)\n", { mode: 0o755 })
        const spec = findReleases([FIXTURES]).find(
            (candidate) => candidate.chart.kind === "directory"
        )!
        const release = await loadRelease(spec, CACHE, NO_HELM)
        const error = await renderRelease(release, helm, undefined, 300).catch((error) => error)
        expect(helmError(error).headline).toBe("no answer within 0.3 s")
    })
})
