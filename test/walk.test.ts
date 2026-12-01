import { describe, expect, it } from "vitest"
import { indexWorkspace, indexWorkspaceInBackground } from "../src/workspace"
import { FIXTURES } from "./fixtures"

describe("the walk over the workspace", () => {
    it("finds the same folders, files and charts in the background", async () => {
        expect(await indexWorkspaceInBackground([FIXTURES])).toEqual(indexWorkspace([FIXTURES]))
    })
})
