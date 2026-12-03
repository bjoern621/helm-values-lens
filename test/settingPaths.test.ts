import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
    pathForSetting,
    resolvedReleases,
    resolvedRepositories,
    type SettingBases,
    settingPath
} from "../src/settingPaths"
import { readFromDisk } from "../src/release"
import { findReleases } from "../src/workspace"

const WEB = { name: "web", fsPath: "/work/web" }
const API = { name: "api", fsPath: "/work/services/api" }
const MULTI: SettingBases = { folders: [WEB, API], workspaceFile: "/work/team/team.code-workspace" }
const SINGLE: SettingBases = { folders: [WEB], workspaceFile: undefined }

describe("paths of the settings", () => {
    it("takes the folder that ${workspaceFolder} names", () => {
        expect(settingPath("${workspaceFolder}/chart", MULTI, "/elsewhere")).toBe("/work/web/chart")
        expect(settingPath("${workspaceFolder:api}/chart", MULTI, "/elsewhere")).toBe(
            "/work/services/api/chart"
        )
    })

    it("keeps an absolute path and a folder name that the workspace lacks", () => {
        expect(settingPath("/charts/web", MULTI, "/elsewhere")).toBe("/charts/web")
        expect(settingPath("${workspaceFolder:db}/chart", MULTI, "/base")).toBe(
            join("/base", "${workspaceFolder:db}/chart")
        )
    })

    it("starts a relative path of the workspace settings from the .code-workspace file", () => {
        const [release] = resolvedReleases(
            {
                globalValue: [{ name: "user", chart: "user-chart" }],
                workspaceValue: [
                    {
                        name: "api",
                        chart: "../services/api/chart",
                        valueFiles: ["values/prod.yaml"]
                    }
                ]
            },
            MULTI
        )
        expect(release!.resolved).toEqual({
            chart: "/work/services/api/chart",
            valueFiles: ["/work/team/values/prod.yaml"],
            settingsFile: "/work/team/team.code-workspace"
        })
    })

    it("starts a relative path from the first folder without a .code-workspace file", () => {
        const [inFolder] = resolvedReleases(
            { workspaceValue: [{ name: "web", chart: "chart" }] },
            SINGLE
        )
        expect(inFolder!.resolved).toEqual({
            chart: "/work/web/chart",
            valueFiles: [],
            settingsFile: "/work/web/.vscode/settings.json"
        })
        const [inUser] = resolvedReleases({ globalValue: [{ name: "web", chart: "chart" }] }, MULTI)
        expect(inUser!.resolved).toEqual({
            chart: "/work/web/chart",
            valueFiles: [],
            settingsFile: undefined
        })
    })

    it("reads the files that the resolved paths name and shows the paths as written", () => {
        const root = mkdtempSync(join(tmpdir(), "setting-paths-"))
        try {
            const web = join(root, "web")
            const team = join(root, "team")
            mkdirSync(join(web, "chart"), { recursive: true })
            mkdirSync(team)
            writeFileSync(
                join(web, "chart", "Chart.yaml"),
                "apiVersion: v2\nname: web\nversion: 1.0.0\n"
            )
            writeFileSync(join(web, "chart", "values.yaml"), "replicas: 1\n")
            writeFileSync(join(team, "prod.yaml"), "replicas: 3\n")
            const bases: SettingBases = {
                folders: [{ name: "web", fsPath: web }],
                workspaceFile: join(team, "team.code-workspace")
            }
            const configured = resolvedReleases(
                {
                    workspaceValue: [
                        {
                            name: "prod",
                            chart: "${workspaceFolder:web}/chart",
                            valueFiles: ["prod.yaml"]
                        }
                    ]
                },
                bases
            )
            const spec = findReleases([web], readFromDisk, undefined, { configured }).find(
                (candidate) => candidate.name === "prod"
            )
            expect(spec?.chart).toEqual({ kind: "directory", dir: join(web, "chart") })
            expect(spec?.setting).toEqual({ file: join(team, "team.code-workspace") })
            expect(spec?.layers).toMatchObject([
                {
                    kind: "file",
                    label: "prod.yaml",
                    raw: "prod.yaml",
                    fsPath: join(team, "prod.yaml")
                }
            ])
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it("merges the repositories of the user and the workspace, each from its own folder", () => {
        expect(
            resolvedRepositories(
                {
                    globalValue: {
                        "https://git.example.com/team/web.git": "web",
                        "https://git.example.com/team/api.git": "api"
                    },
                    workspaceValue: { "https://git.example.com/team/api.git": "../services/api" }
                },
                MULTI
            )
        ).toEqual({
            "https://git.example.com/team/web.git": "/work/web/web",
            "https://git.example.com/team/api.git": "/work/services/api"
        })
    })

    it("writes a path that the settings read back as the same folder", () => {
        for (const bases of [SINGLE, MULTI]) {
            for (const dir of ["/work/web", "/work/web/charts/web", "/work/services/api/chart"]) {
                const written = pathForSetting(dir, bases)
                const [release] = resolvedReleases(
                    { workspaceValue: [{ name: "web", chart: written }] },
                    bases
                )
                expect(release!.resolved!.chart).toBe(dir)
            }
        }
        expect(pathForSetting("/work/services/api/chart", MULTI)).toBe(
            "${workspaceFolder:api}/chart"
        )
        expect(pathForSetting("/work/web/chart", SINGLE)).toBe("chart")
    })
})
