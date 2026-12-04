import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { explain } from "../src/coalesce"
import { annotatedFinalValues } from "../src/finalValues"
import { fileLink, layerName, preview, targetsAt, templateHints, valueHints } from "../src/hints"
import { chainMarkdown, readsChartDefaults } from "../src/markdown"
import type { Release } from "../src/release"
import { findReleases, loadRelease } from "../src/workspace"
import { FIXTURES, fixtureCheckout } from "./fixtures"

const APP = join(FIXTURES, "apps/demo.yaml")
const BASE = join(FIXTURES, "charts/app/values-base.yaml")
const PROD = join(FIXTURES, "envs/prod.yaml")
const CHART_VALUES = join(FIXTURES, "charts/app/values.yaml")
const fromFixtures = (fsPath: string) => relative(FIXTURES, fsPath)

let release: Release

beforeAll(async () => {
    const [spec] = findReleases([FIXTURES], undefined, fixtureCheckout)
    release = await loadRelease(spec!, join(homedir(), ".cache", "helm-values-lens"), "helm")
})

const lineOf = (fsPath: string, text: string) =>
    readFileSync(fsPath, "utf8")
        .split("\n")
        .findIndex((line) => line.includes(text))

const hintOn = (fsPath: string, text: string) =>
    valueHints(fsPath, [release], fromFixtures).find(
        (hint) => hint.position.line === lineOf(fsPath, text)
    )?.label

describe("the Application", () => {
    it("orders the layers as Argo CD does", () => {
        expect(release.spec.releaseName).toBe("demo-release")
        expect(release.trace.layers.map((layer) => layer.label)).toEqual([
            "cache chart values.yaml",
            "chart values.yaml",
            "values-base.yaml",
            "envs/prod.yaml",
            "helm.values",
            "helm.parameters"
        ])
    })

    it("resolves $values to the checkout of the ref source", () => {
        expect(release.trace.layers[3]!.fsPath).toBe(PROD)
    })
})

describe("the trace", () => {
    it("lets the last layer win and marks the earlier ones overridden", () => {
        const { final, settings } = explain(release.trace, ["replicas"])
        expect(final).toBe(3)
        expect(settings.map((setting) => setting.status)).toEqual([
            "overridden",
            "overridden",
            "wins"
        ])
    })

    it("deletes a key that a layer sets to null", () => {
        expect(explain(release.trace, ["resources", "limits", "memory"]).final).toBeUndefined()
        expect(explain(release.trace, ["legacy", "mode"]).settings[0]!.status).toBe("deleted")
    })

    it("replaces a list as a whole", () => {
        expect(explain(release.trace, ["tolerations"]).final).toEqual([{ key: "a" }])
    })

    it("lets the parent override a dependency under its alias", () => {
        expect(explain(release.trace, ["cache", "size"]).final).toBe(20)
        expect(explain(release.trace, ["cache", "ttl"]).final).toBe(120)
    })

    it("types --set values and keeps forceString text", () => {
        expect(explain(release.trace, ["podAnnotations", "note"]).final).toBe("true")
    })
})

describe("the hints", () => {
    it("name the layer that overrides a value and the final value", () => {
        expect(hintOn(BASE, "replicas: 2")).toBe("overridden: 3 by helm.values")
        expect(hintOn(CHART_VALUES, "tag:")).toBe("overridden: 2.0 by envs/prod.yaml")
    })

    it("name a values file by the shorter path, from the current folder or from the workspace", () => {
        const layer = (label: string) =>
            release.trace.layers.findIndex((candidate) => candidate.label === label)
        const name = (label: string, fromFile: string) =>
            layerName(release.trace.layers[layer(label)]!, fromFixtures, fromFile)
        expect(name("values-base.yaml", CHART_VALUES)).toBe("values-base.yaml")
        expect(name("envs/prod.yaml", CHART_VALUES)).toBe("envs/prod.yaml")
        expect(name("values-base.yaml", PROD)).toBe("charts/app/values-base.yaml")
    })

    it("name a values file from the workspace without a current file, and a layer without a file by its label", () => {
        const at = (label: string) =>
            release.trace.layers.find((candidate) => candidate.label === label)!
        expect(layerName(at("values-base.yaml"), fromFixtures)).toBe("charts/app/values-base.yaml")
        expect(layerName(at("helm.values"), fromFixtures)).toBe("helm.values")
    })

    it("name the layer that deletes a value", () => {
        expect(hintOn(CHART_VALUES, "mode: a")).toBe("deleted by envs/prod.yaml")
    })

    it("sit on the lines of the inline block in the Application", () => {
        const hints = valueHints(APP, [release])
        expect(hints.some((hint) => hint.position.line === lineOf(APP, "replicas: 3"))).toBe(false)
        const parameter = hints.find(
            (hint) => hint.position.line === lineOf(APP, "name: image.repository")
        )
        expect(parameter).toBeUndefined()
    })

    it("show the final value after each .Values read in a template", () => {
        const file = join(FIXTURES, "charts/app/templates/configmap.yaml")
        const labels = templateHints(file, readFileSync(file, "utf8"), [release]).map(
            (hint) => hint.label
        )
        expect(labels).toEqual(["myrepo", "2.0", "3", "{cpu}", "eu"])
    })

    it("span the whole .Values path in a template and the whole setting in a values file", () => {
        const file = join(FIXTURES, "charts/app/templates/configmap.yaml")
        const lines = readFileSync(file, "utf8").split("\n")
        const spans = templateHints(file, lines.join("\n"), [release]).map((hint) =>
            lines[hint.start.line]!.slice(hint.start.column, hint.position.column)
        )
        expect(spans[0]).toBe(".Values.image.repository")
        const base = readFileSync(BASE, "utf8").split("\n")
        const replicas = valueHints(BASE, [release]).find(
            (hint) => hint.position.line === lineOf(BASE, "replicas: 2")
        )!
        expect(
            base[replicas.start.line]!.slice(replicas.start.column, replicas.position.column)
        ).toBe("replicas: 2")
    })

    it("read the values of a dependency under its alias", () => {
        const file = join(FIXTURES, "charts/app/charts/sub/templates/configmap.yaml")
        const labels = templateHints(file, readFileSync(file, "utf8"), [release]).map(
            (hint) => hint.label
        )
        expect(labels).toEqual(["20", "120"])
    })
})

describe("a chart values.yaml listed again under valueFiles", () => {
    let twice: Release

    beforeAll(async () => {
        const [spec] = findReleases([FIXTURES], undefined, fixtureCheckout)
        const again = {
            kind: "file" as const,
            label: "values.yaml",
            fsPath: CHART_VALUES,
            raw: "values.yaml"
        }
        twice = await loadRelease(
            { ...spec!, layers: [again, ...spec!.layers] },
            join(homedir(), ".cache", "helm-values-lens"),
            "helm"
        )
    })

    const labelsOn = (text: string) =>
        valueHints(CHART_VALUES, [twice])
            .filter((hint) => hint.position.line === lineOf(CHART_VALUES, text))
            .map((hint) => hint.label)

    it("gets one hint per key, the one of its last layer", () => {
        expect(labelsOn("replicas: 1")).toEqual(["overridden: 3 by helm.values"])
    })

    it("marks the user layer of the file in the hover, the chart default layer as a link", () => {
        const chain = chainMarkdown(twice, ["replicas"], CHART_VALUES)
        expect(chain.match(/this file/g)).toHaveLength(1)
        expect(chain).toContain("[chart values.yaml](")
        expect(chain).toContain("**values.yaml** (this file, also the chart defaults)")
        expect(chain).not.toContain("<span")
    })

    it("finds that its user layer reads the file of the chart defaults", () => {
        const layers = twice.trace.layers.map((_, index) => readsChartDefaults(twice, index))
        expect(layers.filter(Boolean)).toHaveLength(1)
        expect(layers[twice.firstUserLayer]).toBe(true)
        expect(layers[twice.firstUserLayer - 1]).toBe(false)
    })

    it("calls no key of it equal to the chart default or set again by itself", () => {
        const labels = valueHints(CHART_VALUES, [twice]).map((hint) => hint.label)
        expect(labels.length).toBeGreaterThan(0)
        expect(labels.filter((label) => /chart default|by values\.yaml/.test(label))).toEqual([])
    })
})

describe("the hover chain", () => {
    it("marks the layer of the file under the cursor", () => {
        const chain = chainMarkdown(release, ["replicas"], BASE)
        expect(chain).toContain("*overridden* · **values-base.yaml** (this file): ")
        expect(chain).toContain("[helm.values]")
    })

    it("marks each setting with what became of it", () => {
        const chain = chainMarkdown(release, ["replicas"], BASE)
        expect(chain).toContain("$(circle-large-outline) *overridden* · **values-base.yaml**")
        expect(chain).toContain("$(verified-filled) *final* · [helm.values]")
        expect(chain).not.toContain("*not set*")
    })

    it("lists the layers that leave the path alone once asked to", () => {
        const chain = chainMarkdown(release, ["replicas"], BASE, true, fromFixtures)
        expect(chain).toContain("$(circle-small) *not set* · [envs/prod.yaml]")
    })
})

describe("the final values", () => {
    it("name the file and line that set each value", () => {
        const text = annotatedFinalValues(release, (fsPath) => relative(FIXTURES, fsPath))
        expect(text).toContain(`replicas: 3 # helm.values:${lineOf(APP, "replicas: 3") + 1}`)
        expect(text).toContain('tag: "2.0" # envs/prod.yaml:2')
        expect(text).toContain("repository: myrepo # helm.parameters")
    })

    it("quote a text that helm would read as a boolean", () => {
        const final = { mode: "on" }
        const text = annotatedFinalValues(
            { ...release, trace: { ...release.trace, final } },
            (fsPath) => relative(FIXTURES, fsPath)
        )
        expect(text).toContain('mode: "on"')
    })
})

describe("the target under the cursor", () => {
    const CONFIGMAP = join(FIXTURES, "charts/app/templates/configmap.yaml")
    const targetAt = (fsPath: string, line: number, column: number) => {
        const lineText = readFileSync(fsPath, "utf8").split("\n")[line]!
        return targetsAt(fsPath, lineText, { line, column }, [release]).map((target) =>
            target.path.join(".")
        )
    }

    it("takes the one .Values read of a line that the cursor sits on", () => {
        const line = lineOf(CONFIGMAP, "image:")
        const text = readFileSync(CONFIGMAP, "utf8").split("\n")[line]!
        expect(targetAt(CONFIGMAP, line, text.indexOf("repository"))).toEqual(["image.repository"])
        expect(targetAt(CONFIGMAP, line, text.indexOf("tag"))).toEqual(["image.tag"])
        expect(targetAt(CONFIGMAP, line, 0)).toEqual([])
    })

    it("takes a key of a values file from its name to the end of its value", () => {
        const line = lineOf(BASE, "replicas: 2")
        expect(targetAt(BASE, line, 0)).toEqual(["replicas"])
        expect(targetAt(BASE, line, "replicas: 2".length)).toEqual(["replicas"])
    })

    it("highlights the name of a key alone, so that a hint after its value stays apart", () => {
        const line = lineOf(BASE, "replicas: 2")
        const lineText = readFileSync(BASE, "utf8").split("\n")[line]!
        const [target] = targetsAt(BASE, lineText, { line, column: lineText.length }, [release])
        expect(lineText.slice(target!.start.column, target!.end.column)).toBe("replicas")
    })

    it("takes a key of the inline block of an Application", () => {
        const line = lineOf(APP, "replicas: 3")
        const text = readFileSync(APP, "utf8").split("\n")[line]!
        expect(targetAt(APP, line, text.indexOf("replicas"))).toEqual(["replicas"])
    })
})

describe("the link to a file in a hover", () => {
    it("writes a Windows path with three slashes and forward slashes", () => {
        expect(fileLink("c:\\git\\web\\values.yaml", "\\")).toBe("file:///c:/git/web/values.yaml")
    })

    it("encodes a blank, a hash and a question mark in a name", () => {
        const link = fileLink("c:\\git\\a b#c?.yaml", "\\")
        expect(`${link}#L3`).toBe("file:///c:/git/a%20b%23c%3F.yaml#L3")
        expect(new URL(`${link}#L3`).hash).toBe("#L3")
    })

    it("keeps a POSIX path absolute", () => {
        expect(fileLink("/repos/web/a b#c.yaml", "/")).toBe("file:///repos/web/a%20b%23c.yaml")
    })
})

describe("the preview of a map", () => {
    it("names its keys where they fit", () => {
        expect(preview({ web: 1, api: 2 })).toBe("{web, api}")
    })

    it("counts the keys that do not fit", () => {
        expect(preview({ alpha: 1, beta: 2, gamma: 3, delta: 4 }, 21)).toBe("{alpha, beta, 2 more}")
        expect(preview({ alpha: 1, beta: 2, gamma: 3, delta: 4 }, 20)).toBe("{alpha, 3 more}")
    })

    it("counts every key where the first one does not fit", () => {
        expect(preview({ ["x".repeat(50)]: 1, web: 2 })).toBe("{2 keys}")
    })

    it("names an empty key in quotes", () => {
        expect(preview({ "": 1 })).toBe('{""}')
    })
})
