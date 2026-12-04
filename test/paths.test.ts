import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
    filesUnder,
    fromSharedFolder,
    isInside,
    pathFrom,
    sameFile,
    tildePath,
    treeStamp,
    TreeStamps
} from "../src/paths"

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

describe("a path from a folder", () => {
    it("joins its folders with / on every platform", () => {
        expect(pathFrom("/repos/web", "/repos/web/templates/a.yaml", "linux")).toBe(
            "templates/a.yaml"
        )
        expect(pathFrom("C:\\git\\web", "c:\\git\\web\\templates\\a.yaml", "win32")).toBe(
            "templates/a.yaml"
        )
        expect(pathFrom("/repos/web", "/repos/api/a.yaml", "linux")).toBe("../api/a.yaml")
    })
})

describe("a path below the home folder", () => {
    it("starts with ~ in place of the home folder", () => {
        expect(tildePath("/home/ana/infra/web.yaml", "/home/ana", "linux")).toBe("~/infra/web.yaml")
        expect(tildePath("C:\\Users\\ana\\web.yaml", "c:\\users\\ana", "win32")).toBe("~\\web.yaml")
    })

    it("keeps a relative path, a path elsewhere and a folder that only shares a prefix", () => {
        expect(tildePath("apps/web.yaml", "/home/ana", "linux")).toBe("apps/web.yaml")
        expect(tildePath("/srv/web.yaml", "/home/ana", "linux")).toBe("/srv/web.yaml")
        expect(tildePath("/home/anabel/web.yaml", "/home/ana", "linux")).toBe(
            "/home/anabel/web.yaml"
        )
    })
})

describe("files named from their shared folder", () => {
    it("drops the folders that every file shares", () => {
        expect(
            fromSharedFolder(["/repos/eu/helmfile.yaml", "/repos/us/helmfile.yaml"], "linux")
        ).toEqual(["eu/helmfile.yaml", "us/helmfile.yaml"])
        expect(
            fromSharedFolder(["/repos/helmfile.yaml", "/repos/eu/helmfile.yaml"], "linux")
        ).toEqual(["helmfile.yaml", "eu/helmfile.yaml"])
    })

    it("gives no names for no files", () => {
        expect(fromSharedFolder([], "linux")).toEqual([])
    })

    it("keeps a folder that only shares a prefix with another", () => {
        expect(fromSharedFolder(["/repos/web/a.yaml", "/repos/web-api/a.yaml"], "linux")).toEqual([
            "web/a.yaml",
            "web-api/a.yaml"
        ])
    })

    it("matches the folders on Windows whatever their case", () => {
        expect(fromSharedFolder(["C:\\git\\eu\\h.yaml", "c:\\Git\\us\\h.yaml"], "win32")).toEqual([
            "eu/h.yaml",
            "us/h.yaml"
        ])
    })
})

describe("treeStamp", () => {
    const root = mkdtempSync(join(tmpdir(), "tree-stamp-test-"))
    const chart = join(root, "web")
    const shared = join(root, "shared")
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("lists each file by its path in the chart, its size and its time, in the order of the names", () => {
        mkdirSync(join(chart, "templates"), { recursive: true })
        mkdirSync(shared, { recursive: true })
        writeFileSync(join(chart, "values.yaml"), "replicas: 1\n")
        writeFileSync(join(chart, "Chart.yaml"), "name: web\n")
        writeFileSync(join(chart, "templates", "a.yaml"), "kind: ConfigMap\n")
        writeFileSync(join(shared, "_helpers.tpl"), "{{/* */}}\n")
        for (const [path, seconds] of [
            [join(chart, "values.yaml"), 1000],
            [join(chart, "Chart.yaml"), 2000],
            [join(chart, "templates", "a.yaml"), 3000],
            [join(shared, "_helpers.tpl"), 4000]
        ] as const)
            utimesSync(path, seconds, seconds)
        symlinkSync(shared, join(chart, "lib"), "junction")
        symlinkSync(chart, join(chart, "templates", "loop"), "junction")
        symlinkSync(join(root, "gone"), join(chart, "broken"), "junction")
        expect(treeStamp(chart)).toEqual([
            "Chart.yaml:10:2000000",
            "lib/_helpers.tpl:10:4000000",
            "templates/a.yaml:16:3000000",
            "values.yaml:12:1000000"
        ])
    })

    it("lists nothing for a folder that does not exist", () => {
        expect(treeStamp(join(root, "gone"))).toEqual([])
    })

    it("leaves out the files of git, which git status rewrites", () => {
        const checkout = join(root, "checkout")
        mkdirSync(join(checkout, ".git"), { recursive: true })
        writeFileSync(join(checkout, "Chart.yaml"), "name: web\n")
        writeFileSync(join(checkout, ".git", "index"), "before")
        const before = treeStamp(checkout)
        writeFileSync(join(checkout, ".git", "index"), "after a git status")
        expect(treeStamp(checkout)).toEqual(before)
        expect(before).toHaveLength(1)
    })
})

describe("TreeStamps", () => {
    const root = mkdtempSync(join(tmpdir(), "tree-stamps-test-"))
    const web = join(root, "web")
    const api = join(root, "api")
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("walks each folder once per pass, so that a change during the pass shows in the next pass", async () => {
        mkdirSync(web)
        mkdirSync(api)
        writeFileSync(join(web, "values.yaml"), "a: 1\n")
        writeFileSync(join(api, "values.yaml"), "a: 1\n")
        const pass = new TreeStamps()
        await pass.prefetch([web, api, web])
        const before = await pass.of(web)
        writeFileSync(join(web, "values.yaml"), "a: 12\n")
        expect(await pass.of(web)).toEqual(before)
        expect(await pass.of(api)).toEqual(treeStamp(api))
        expect(await new TreeStamps().of(web)).toEqual(treeStamp(web))
        expect(treeStamp(web)).not.toEqual(before)
    })
})

describe("filesUnder", () => {
    const root = mkdtempSync(join(tmpdir(), "files-under-test-"))
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("lists each file in the order of the names, following a link into a folder once", () => {
        const chart = join(root, "web")
        const shared = join(root, "shared")
        mkdirSync(join(chart, "templates"), { recursive: true })
        mkdirSync(shared, { recursive: true })
        writeFileSync(join(chart, "values.yaml"), "")
        writeFileSync(join(chart, "templates", "b.yaml"), "")
        writeFileSync(join(chart, "templates", "a.yaml"), "")
        writeFileSync(join(shared, "_helpers.tpl"), "")
        symlinkSync(shared, join(chart, "lib"), "junction")
        symlinkSync(chart, join(chart, "templates", "loop"), "junction")
        symlinkSync(join(root, "gone"), join(chart, "broken"), "junction")
        expect(filesUnder(chart)).toEqual([
            join(chart, "lib", "_helpers.tpl"),
            join(chart, "templates", "a.yaml"),
            join(chart, "templates", "b.yaml"),
            join(chart, "values.yaml")
        ])
    })

    it("lists nothing for a folder that does not exist", () => {
        expect(filesUnder(join(root, "gone"))).toEqual([])
    })
})
