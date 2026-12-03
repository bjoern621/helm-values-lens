import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ReleaseSpec } from "../src/argo"
import { loadRelease } from "../src/workspace"
import { parse } from "../src/yaml"
import { parseValues, pathKey } from "../src/yamlPaths"
import { hasHelm, oursAndHelms } from "./helmValues"

/** Each case of `<<` keys that go-yaml v2 and go-yaml v3 read differently, as the values of `a` to `e`. */
const MERGES = `base: &base {p: 1, q: 1}
other: &other {q: 3, r: 3}
a:
  p: 0
  <<: *base
b:
  <<: *base
  p: 5
c:
  <<: [*base, *other]
d:
  <<: *base
  <<: *other
e:
  p: {s: 1}
  <<: {p: {t: 2}}
`

/**
 * What `helm template` hands a template for `MERGES`, and what `helmfile build` prints for it.
 * `kustomize build` reads `a` to `d` as helm does.
 * Helmfile refuses the two `<<` keys of `d`.
 */
const READS = {
    goYamlV2: {
        a: { p: 1, q: 1 },
        b: { p: 5, q: 1 },
        c: { p: 1, q: 1, r: 3 },
        d: { p: 1, q: 3, r: 3 },
        e: { p: { t: 2 } }
    },
    goYamlV3: {
        a: { p: 0, q: 1 },
        b: { p: 5, q: 1 },
        c: { p: 1, q: 1, r: 3 },
        d: { p: 1, q: 1, r: 3 },
        e: { p: { s: 1 } }
    }
}

describe("<< keys merged as the parser of each tool merges them", () => {
    for (const dialect of ["goYamlV2", "goYamlV3"] as const)
        it(`merges in the order of ${dialect}`, () => {
            const { a, b, c, d, e } = parse(MERGES, dialect) as Record<string, unknown>
            expect({ a, b, c, d, e }).toEqual(READS[dialect])
        })

    it("keeps a quoted << as an ordinary key", () => {
        expect(parse("a: {'<<': {p: 1}}\n", "goYamlV2")).toEqual({ a: { "<<": { p: 1 } } })
    })
})

describe("a values file with << keys and aliases", () => {
    const { data, sites } = parseValues(MERGES)

    it("reads the values as helm reads them", () => {
        const { a, b, c, d, e } = data as Record<string, unknown>
        expect({ a, b, c, d, e }).toEqual(READS.goYamlV2)
    })

    it("records no site under the path of a << key", () => {
        expect([...sites.keys()].filter((key) => key.includes("<<"))).toEqual([])
    })

    it("places each key that the text writes and leaves out each key that a << key brings in", () => {
        expect(sites.get(pathKey(["b", "p"]))?.key).toEqual({ line: 7, column: 2 })
        expect(sites.has(pathKey(["b", "q"]))).toBe(false)
        expect(sites.has(pathKey(["c", "p"]))).toBe(false)
    })

    it.skipIf(!hasHelm)("reads the same values as helm", async () => {
        const chart = mkdtempSync(join(tmpdir(), "merge-keys-test-"))
        try {
            writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
            writeFileSync(join(chart, "values.yaml"), MERGES)
            const spec: ReleaseSpec = {
                id: "web",
                name: "web",
                origin: "test",
                appFile: join(chart, "release.yaml"),
                appLine: 0,
                releaseName: "web",
                namespace: undefined,
                chart: { kind: "directory", dir: chart },
                layers: []
            }
            const { ours, helm } = oursAndHelms(
                await loadRelease(spec, join(chart, ".cache"), "helm")
            )
            expect(ours).toEqual(helm)
        } finally {
            rmSync(chart, { recursive: true, force: true })
        }
    })

    it("leaves out the keys of a map that an alias brings in", () => {
        const aliased = parseValues("base: &base {p: 1}\nweb: *base\n")
        expect(aliased.data).toEqual({ base: { p: 1 }, web: { p: 1 } })
        expect(aliased.sites.has(pathKey(["web"]))).toBe(true)
        expect(aliased.sites.has(pathKey(["web", "p"]))).toBe(false)
    })
})
