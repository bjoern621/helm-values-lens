import { matchesGlob } from "node:path"
import { describe, expect, it } from "vitest"
import { CHART_FILES, chartsHolding, finalValuesViews } from "../src/editor/refresh"

describe("finalValuesViews", () => {
    it("picks the open final values of every release and leaves out manifests and other schemes", () => {
        const open = [
            { scheme: "helm-values-lens", path: "/web/final-values.yaml" },
            { scheme: "helm-values-lens", path: "/web/manifests.yaml" },
            { scheme: "helm-values-lens", path: "/api/final-values.yaml" },
            { scheme: "file", path: "/workspace/final-values.yaml" }
        ]
        expect(finalValuesViews(open, "helm-values-lens").map((each) => each.path)).toEqual([
            "/web/final-values.yaml",
            "/api/final-values.yaml"
        ])
    })
})

describe("CHART_FILES", () => {
    it("covers the packaged dependencies, the lock files, the requirements.yaml and the schema of a chart", () => {
        const covered = [
            "/workspace/charts/web/charts/redis-1.2.3.tgz",
            "/workspace/charts/web/Chart.lock",
            "/workspace/charts/web/requirements.lock",
            "/workspace/charts/web/requirements.yaml",
            "/workspace/charts/web/values.schema.json"
        ]
        const skipped = [
            "/workspace/charts/web/templates/archive.tgz",
            "/workspace/charts/web/web-1.0.0.tgz",
            "/workspace/charts/web/Chart.yaml"
        ]
        expect(covered.filter((path) => matchesGlob(path, CHART_FILES))).toEqual(covered)
        expect(skipped.filter((path) => matchesGlob(path, CHART_FILES))).toEqual([])
    })
})

describe("chartsHolding", () => {
    const charts = [
        "/workspace/charts/platform",
        "/workspace/charts/platform/charts/web",
        "/workspace/charts/api"
    ]

    it("drops a chart and the parent that holds it under charts/", () => {
        expect(
            chartsHolding("/workspace/charts/platform/charts/web/values.schema.json", charts)
        ).toEqual(["/workspace/charts/platform", "/workspace/charts/platform/charts/web"])
        expect(chartsHolding("/workspace/charts/platform/charts/redis-1.2.3.tgz", charts)).toEqual([
            "/workspace/charts/platform"
        ])
    })

    it("keeps a chart whose name starts the same and a file beside the charts", () => {
        expect(chartsHolding("/workspace/charts/api-gateway/Chart.lock", charts)).toEqual([])
        expect(chartsHolding("/workspace/charts/values.schema.json", charts)).toEqual([])
    })

    it("matches a path of another case on Windows", () => {
        expect(
            chartsHolding("C:\\git\\charts\\API\\Chart.lock", ["c:\\git\\charts\\api"], "win32")
        ).toEqual(["c:\\git\\charts\\api"])
    })
})
