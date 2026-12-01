import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { HelmNotFoundError } from "../src/helmBinary"
import { renderRelease } from "../src/render"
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
