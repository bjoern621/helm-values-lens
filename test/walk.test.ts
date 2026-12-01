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
