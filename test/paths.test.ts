import { describe, expect, it } from "vitest"
import { isInside, sameFile, workspacePath } from "../src/paths"

describe("two paths of one file", () => {
    it("match on Windows whatever the case of the drive letter and the names", () => {
        expect(sameFile("C:\\git\\web\\Values.yaml", "c:\\git\\web\\values.yaml", "win32")).toBe(
            true
        )
        expect(sameFile("c:\\git\\web\\.\\values.yaml", "c:\\git\\web\\values.yaml", "win32")).toBe(
            true
        )
    })

    it("keep the case on Linux", () => {
        expect(sameFile("/repos/web/Values.yaml", "/repos/web/values.yaml", "linux")).toBe(false)
        expect(sameFile("/repos/web/values.yaml", "/repos/web/values.yaml", "linux")).toBe(true)
    })
})

describe("a file inside a folder", () => {
    it("matches on Windows whatever the case of the drive letter", () => {
        expect(
            isInside("c:\\git\\web\\templates\\a.yaml", "C:\\git\\web\\templates", "win32")
        ).toBe(true)
        expect(isInside("c:\\git\\web\\a.yaml", "C:\\git\\web\\templates", "win32")).toBe(false)
    })

    it("leaves out the folder itself and a sibling that shares its prefix", () => {
        expect(isInside("/repos/web", "/repos/web", "linux")).toBe(false)
        expect(isInside("/repos/web-api/a.yaml", "/repos/web", "linux")).toBe(false)
        expect(isInside("/repos/web/a/b.yaml", "/repos/web", "linux")).toBe(true)
    })
})

describe("a path named from its workspace folder", () => {
    it("starts at the folder that holds it, with its name among several folders", () => {
        expect(workspacePath("/repos/web/chart", ["/repos/web"])).toBe("chart")
        expect(workspacePath("/repos/api/chart", ["/repos/web", "/repos/api"])).toBe("api/chart")
        expect(workspacePath("/repos/web", ["/repos/web"])).toBe(".")
    })

    it("puts / between the names on Windows", () => {
        expect(
            workspacePath("C:\\git\\api\\chart", ["c:\\git\\web", "c:\\git\\api"], "win32")
        ).toBe("api/chart")
    })

    it("stays absolute outside every workspace folder", () => {
        expect(workspacePath("/elsewhere/chart", ["/repos/web"])).toBe("/elsewhere/chart")
    })
})
