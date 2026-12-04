import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import {
    completionsAt,
    readCompletionsAt,
    typedRead,
    typedValuesField,
    valuesFieldCompletion
} from "../src/completion"
import type { Release } from "../src/release"
import { findReleases, loadRelease } from "../src/workspace"
import { FIXTURES, fixtureCheckout } from "./fixtures"

const APP = join(FIXTURES, "apps/demo.yaml")
const PROD = join(FIXTURES, "envs/prod.yaml")

let release: Release

beforeAll(async () => {
    const [spec] = findReleases([FIXTURES], undefined, fixtureCheckout)
    release = await loadRelease(spec!, join(homedir(), ".cache", "helm-values-lens"), "helm")
})

/** The suggestions with the cursor at the `‸` of `text`, which stands in for the file at `fsPath`. */
function suggest(text: string, fsPath = PROD) {
    const document = text.replace("‸", "")
    const before = text.split("‸")[0]!.split("\n")
    const position = { line: before.length - 1, column: before.at(-1)!.length }
    return completionsAt(document, fsPath, position, [release])
}

const labels = (completions: ReturnType<typeof suggest>) => completions.map((c) => c.label).sort()

describe("key completion", () => {
    it("offers the keys of the chart defaults, the templates and the schema, without the keys already set", () => {
        const found = labels(suggest("image:\n  tag: x\n  ‸\n"))
        expect(found).toEqual(["pullPolicy", "repository"])
    })

    it("offers the top-level keys of the chart and its dependencies at the start of a line", () => {
        const found = labels(suggest("image:\n  tag: x\n‸"))
        expect(found).toContain("replicas")
        expect(found).toContain("cache")
        expect(found).not.toContain("image")
    })

    it("names the shape of the value, so that a map key opens an indented line", () => {
        const found = suggest("‸")
        expect(found.find((c) => c.label === "resources")).toMatchObject({ shape: "map" })
        expect(found.find((c) => c.label === "tolerations")).toMatchObject({ shape: "list" })
        expect(found.find((c) => c.label === "replicas")).toMatchObject({
            shape: "scalar",
            detail: "1"
        })
    })

    it("documents a key with its schema description and its default", () => {
        const replicas = suggest("‸").find((c) => c.label === "replicas")!
        expect(replicas.documentation).toContain("How many pods the Deployment runs.")
        expect(replicas.documentation).toContain("$(package) Default: `1`")
    })

    it("offers the keys of a dependency under its key", () => {
        expect(labels(suggest("cache:\n  ‸"))).toEqual(["global", "size", "ttl"])
    })

    it("offers nothing inside a list or a block scalar", () => {
        expect(suggest("tolerations:\n  - key: a\n    ‸")).toEqual([])
        expect(suggest("note: |\n  ‸")).toEqual([])
    })

    it("completes keys in the values block of an Application, at the indent of the block", () => {
        const text = readFileSync(APP, "utf8")
        const at = text.indexOf("          podAnnotations:")
        const document = text.slice(0, at) + "          ‸\n" + text.slice(at)
        const found = suggest(document, APP)
        expect(found.map((c) => c.label)).toContain("image")
        expect(found.map((c) => c.label)).not.toContain("replicas")
        expect(found[0]!.replaceFrom).toBe(10)
        expect(found.find((c) => c.label === "image")!.indent).toBe(" ".repeat(10))
    })
})

describe("value completion", () => {
    it("offers the values that the schema allows", () => {
        const found = suggest("image:\n  pullPolicy: ‸")
        expect(labels(found)).toEqual(["Always", "IfNotPresent", "Never"])
        expect(found[0]!.replaceFrom).toBe("  pullPolicy: ".length)
    })

    it("quotes a default that YAML would read as another type", () => {
        const tag = suggest("image:\n  tag: ‸").find((c) => c.detail === "chart default")!
        expect(tag).toMatchObject({ label: "1.0", text: '"1.0"' })
    })

    it("quotes a string that helm would read as a boolean", () => {
        const found = suggest("tracing: ‸")
        expect(found.map((c) => c.text)).toEqual(['"on"', '"off"'])
    })

    it("offers true and false for a boolean default", () => {
        expect(labels(suggest("legacy:\n  enabled: ‸"))).toEqual(["false", "true"])
    })
})

const TEMPLATE = join(FIXTURES, "charts/app/templates/configmap.yaml")
const SUB_TEMPLATE = join(FIXTURES, "charts/app/charts/sub/templates/configmap.yaml")

/** The keys suggested after the `.Values` read that `before` ends on, in the template at `fsPath`. */
function readKeys(before: string, fsPath = TEMPLATE, releases = [release]) {
    const read = typedRead(before)
    if (read === undefined) return undefined
    return readCompletionsAt(fsPath, read, releases, { allLayers: false })
}

const readLabels = (before: string, fsPath = TEMPLATE) =>
    readKeys(before, fsPath)
        ?.map((c) => c.label)
        .sort()

describe("the .Values read that the cursor types", () => {
    it("takes the whole keys before the last dot and starts the key at the cursor after it", () => {
        expect(typedRead("{{ .Values.image.re")).toEqual({ path: ["image"], start: 17 })
        expect(typedRead("{{ .Values.")).toEqual({ path: [], start: 11 })
    })

    it("takes a read from the root context", () => {
        expect(typedRead("{{ $.Values.image.")).toEqual({ path: ["image"], start: 18 })
    })

    it("ends on no read after a variable or a field of another value", () => {
        expect(typedRead("{{ $root.Values.")).toBeUndefined()
        expect(typedRead("{{ .Chart.Values.")).toBeUndefined()
        expect(typedRead("{{ .Values")).toBeUndefined()
        expect(typedRead("image.tag: 1.")).toBeUndefined()
    })
})

describe("key completion after .Values", () => {
    it("offers the top-level keys of the chart", () => {
        const found = readLabels("{{ .Values.")!
        expect(found).toContain("image")
        expect(found).toContain("cache")
        expect(found).toContain("global")
    })

    it("offers a key that only a values file of the release sets", () => {
        expect(readLabels("{{ .Values.podAnnotations.")).toEqual(["note", "team"])
    })

    it("names the final value of each key", () => {
        const repository = readKeys("{{ .Values.image.")!.find((c) => c.label === "repository")!
        expect(repository).toMatchObject({ kind: "read", detail: "myrepo", text: "repository" })
        expect(repository.documentation).toContain("myrepo")
    })

    it("offers no keys inside a list or a scalar", () => {
        expect(readLabels("{{ .Values.tolerations.")).toEqual([])
        expect(readLabels("{{ .Values.replicas.")).toEqual([])
    })

    it("offers the keys of a dependency from its key in the parent values", () => {
        const found = readLabels("{{ .Values.", SUB_TEMPLATE)!
        expect(found).toEqual(["global", "size", "ttl"])
        expect(readKeys("{{ .Values.", SUB_TEMPLATE)!.find((c) => c.label === "ttl")).toMatchObject(
            {
                path: ["cache", "ttl"],
                detail: "120"
            }
        )
    })

    it("offers the globals of the parent in a dependency", () => {
        const found = readKeys("{{ .Values.global.", SUB_TEMPLATE)!
        expect(found.map((c) => c.label).sort()).toEqual(["region", "tier"])
        expect(found.find((c) => c.label === "region")).toMatchObject({
            path: ["global", "region"]
        })
    })

    it("offers nothing in a file that no release renders", () => {
        expect(readKeys("{{ .Values.", join(FIXTURES, "envs/prod.yaml"))).toEqual([])
    })

    it("lists a key known to two releases once, with the count of distinct values", () => {
        const other = {
            ...release,
            trace: { ...release.trace, final: { ...release.trace.final, replicas: 7 } }
        } as Release
        const found = readKeys("{{ .Values.", TEMPLATE, [release, other])!
        expect(found.filter((c) => c.label === "replicas")).toHaveLength(1)
        expect(found.find((c) => c.label === "replicas")!.detail).toBe("2 values")
        expect(found.find((c) => c.label === "image")!.detail).toBe("{repository, tag}")
    })
})

describe("the Values field after a dot", () => {
    it("starts where the cursor types after . or $. inside an action", () => {
        expect(typedValuesField("{{ .")).toBe(4)
        expect(typedValuesField("{{- $.Val")).toBe(6)
        expect(typedValuesField("{{ if .")).toBe(7)
    })

    it("stays out of text outside an action and of the fields of other values", () => {
        expect(typedValuesField("image: x.")).toBeUndefined()
        expect(typedValuesField("{{ .Release.")).toBeUndefined()
        expect(typedValuesField("{{ $root.")).toBeUndefined()
        expect(typedValuesField("{{ .Values }} .")).toBeUndefined()
        expect(typedValuesField("{{ .Cha")).toBeUndefined()
    })

    it("offers Values in a template that a release renders, with the keys of its values", () => {
        const [values] = valuesFieldCompletion(SUB_TEMPLATE, 4, [release])
        expect(values).toMatchObject({
            label: "Values",
            replaceFrom: 4,
            detail: "{size, ttl, global}"
        })
        expect(valuesFieldCompletion(join(FIXTURES, "envs/prod.yaml"), 4, [release])).toEqual([])
    })
})
