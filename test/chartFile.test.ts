import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { chartNameLine, holdsChart, readChartFile } from "../src/chartFile"
import { holdsKustomization } from "../src/kustomization"
import { pathFrom } from "../src/paths"
import { errorLines, FileError } from "../src/text"
import { indexWorkspace } from "../src/workspace"

let workspace: string | undefined

afterEach(() => {
    if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true })
    workspace = undefined
})

function chartWith(chartYaml: string): string {
    workspace = mkdtempSync(join(tmpdir(), "chart-file-test-"))
    const dir = join(workspace, "web")
    mkdirSync(dir)
    writeFileSync(join(dir, "Chart.yaml"), chartYaml)
    return dir
}

describe("the reader of a Chart.yaml", () => {
    it("merges a << key in the order of the text, as helm reads a Chart.yaml with go-yaml v2", () => {
        const dir = chartWith(
            [
                "apiVersion: v2",
                "name: web",
                "version: 1.0.0",
                "dependencies:",
                "  - &common { name: common, version: 1.0.0, repository: file://../common }",
                "  - name: queue",
                "    <<: *common",
                "  - <<: *common",
                "    name: cache",
                ""
            ].join("\n")
        )
        expect(readChartFile(dir).dependencies?.map((each) => each.name)).toEqual([
            "common",
            "common",
            "cache"
        ])
        const common = join(workspace!, "common")
        expect(indexWorkspace([workspace!]).charts[0]!.dependencies).toEqual([
            { name: "common", dir: common },
            { name: "common", dir: common },
            { name: "cache", dir: common }
        ])
    })

    it("takes the dependencies of a requirements.yaml over those of the Chart.yaml, for any apiVersion, as helm does", () => {
        const dir = chartWith(
            "apiVersion: v2\nname: web\nversion: 1.0.0\ndependencies:\n  - name: queue\n"
        )
        writeFileSync(join(dir, "requirements.yaml"), "dependencies:\n  - name: cache\n")
        expect(readChartFile(dir)).toMatchObject({
            name: "web",
            version: "1.0.0",
            dependencies: [{ name: "cache" }]
        })
        expect(indexWorkspace([workspace!]).charts[0]!.dependencies).toEqual([
            { name: "cache", dir: undefined }
        ])
        writeFileSync(join(dir, "requirements.yaml"), "dependencies: [\n")
        expect(() => readChartFile(dir)).toThrow(/requirements\.yaml does not parse: /)
    })

    it("keeps the name of a workspace chart while a later line of its Chart.yaml does not parse", () => {
        const dir = chartWith("name: other\nversion: [1.0.0\n")
        expect(indexWorkspace([workspace!]).charts[0]!.name).toBe("other")
        expect(() => readChartFile(dir)).toThrow(/Chart\.yaml does not parse: /)
    })

    it("names the Chart.yaml that a folder lacks, through the path naming of the caller", () => {
        const dir = chartWith("name: web\n")
        const missing = join(dir, "..", "missing")
        let thrown: unknown
        try {
            readChartFile(missing)
        } catch (error) {
            thrown = error
        }
        expect(thrown).toBeInstanceOf(FileError)
        expect(errorLines(thrown, (fsPath) => pathFrom(workspace!, fsPath)).headline).toBe(
            "missing/Chart.yaml does not exist"
        )
    })

    it("finds the line of the name key below comments and other keys", () => {
        const dir = chartWith('# A chart\napiVersion: v2\n"name": web\n')
        expect(chartNameLine(join(dir, "Chart.yaml"))).toBe(2)
        expect(chartNameLine(join(dir, "missing.yaml"))).toBe(0)
    })
})

describe("a folder that holds a chart", () => {
    it("holds one where its Chart.yaml leads to a file", () => {
        workspace = mkdtempSync(join(tmpdir(), "chart-file-test-"))
        writeFileSync(join(workspace, "Chart.yaml"), "name: web\n")
        expect(holdsChart(workspace)).toBe(true)
    })

    it("holds none where its Chart.yaml leads to a folder or does not exist", () => {
        workspace = mkdtempSync(join(tmpdir(), "chart-file-test-"))
        mkdirSync(join(workspace, "folder", "Chart.yaml"), { recursive: true })
        expect(holdsChart(join(workspace, "folder"))).toBe(false)
        expect(holdsChart(join(workspace, "gone"))).toBe(false)
    })

    it("holds a kustomization under each name that kustomize reads, as a file alone", () => {
        workspace = mkdtempSync(join(tmpdir(), "chart-file-test-"))
        for (const name of ["kustomization.yaml", "kustomization.yml", "Kustomization"]) {
            mkdirSync(join(workspace, name, name), { recursive: true })
            writeFileSync(join(workspace, name, name, name), "")
            expect(holdsKustomization(join(workspace, name, name))).toBe(true)
            expect(holdsKustomization(join(workspace, name))).toBe(false)
        }
    })
})
