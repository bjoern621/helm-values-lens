import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { readApplications, type ReleaseSpec } from "../src/argo"
import { readApplicationSets } from "../src/sources/applicationSet"
import type { SourceNote } from "../src/sources/types"
import type { SetSyntax } from "../src/strvals"
import { valueFileLinks } from "../src/navigation"
import { helmArgs } from "../src/render"
import { revisionName } from "../src/revision"
import { hasHelm, oursAndHelms } from "./helmValues"
import { loadRelease } from "../src/workspace"

const APP = "/repos/gitops/apps/web.yaml"

const checkoutOf = (repoURL: string) =>
    ({
        "https://git.example.com/gitops.git": "/repos/gitops",
        "https://git.example.com/web.git": "/repos/web",
        "https://git.example.com/api.git": "/repos/api"
    })[repoURL]

const TWO_CHARTS = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  sources:
    - repoURL: https://git.example.com/gitops.git
      ref: values
    - repoURL: https://git.example.com/web.git
      path: ./
      helm:
        valueFiles: ["./values.yaml"]
        valuesObject: { replicas: 1 }
    - repoURL: https://git.example.com/api.git
      path: ./
      helm:
        valueFiles: ["./values.yaml", "$values/shared.yaml"]
        valuesObject: { replicas: 2 }
`

describe("an Application read as kubectl and Argo CD read it, with go-yaml v2", () => {
    const text = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: https://git.example.com/web.git
    path: ./
    helm:
      valuesObject:
        base: &base
          replicas: 2
          sidecar: off
        web:
          <<: *base
          replicas: 3
        api: *base
`
    const [spec] = readApplications(APP, text, checkoutOf)

    it("resolves aliases and << keys and reads a plain off as false", () => {
        const values = spec!.layers.find((layer) => layer.kind === "object")
        expect(values?.kind === "object" && values.data).toEqual({
            base: { replicas: 2, sidecar: false },
            web: { replicas: 3, sidecar: false },
            api: { replicas: 2, sidecar: false }
        })
    })

    it("keeps the targetRevision of a source whose folder holds the chart", () => {
        const [tagged] = readApplications(
            APP,
            text.replace("path: ./", "path: ./\n    targetRevision: v1.2.*"),
            checkoutOf
        )
        const chart = tagged!.chart
        expect(chart.kind === "directory" && chart.revision && revisionName(chart.revision)).toBe(
            "v1.2.*"
        )
        const [head] = readApplications(APP, text, checkoutOf)
        expect(
            head!.chart.kind === "directory" && revisionName(head!.chart.revision!)
        ).toBeUndefined()
    })

    it("reads path: . as the root of the checkout", () => {
        const [root] = readApplications(APP, text.replace("path: ./", "path: ."), checkoutOf)
        expect(root!.chart).toEqual(
            expect.objectContaining({ kind: "directory", dir: "/repos/web" })
        )
    })

    it("reads a null field as a missing one, as Kubernetes drops it", () => {
        const nulls = text.replace(
            "    path: ./\n",
            "    path: ./\n    chart: ~\n    targetRevision: null\n"
        )
        const [spec] = readApplications(
            APP,
            nulls.replace("    helm:\n", "    helm:\n      releaseName: ~\n"),
            checkoutOf
        )
        expect(spec).toMatchObject({
            chart: expect.objectContaining({ kind: "directory", dir: "/repos/web" }),
            releaseName: "web"
        })
    })

    it("reads a number in a text field as written, as Argo CD decodes it into a string", () => {
        const [numbers] = readApplications(
            APP,
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: https://charts.example.com
    chart: 2048
    targetRevision: 1.10
    helm:
      releaseName: 007
`,
            checkoutOf
        )
        expect(numbers).toMatchObject({
            chart: { kind: "repository", chart: "2048", version: "1.10" },
            releaseName: "007"
        })
    })
})

describe("a values file read as helm reads it, with go-yaml v2", () => {
    const chart = mkdtempSync(join(tmpdir(), "go-yaml-numbers-test-"))
    writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
    // The stock YAML 1.1 tags of the yaml package read the first five as numbers and the upper-case prefixes as strings.
    const plain = {
        dot: [".", "."],
        signedDot: ["-.", "-."],
        underscoreAfterDot: ["._5", "._5"],
        exponentAfterDot: [".e3", ".e3"],
        bareExponent: ["e3", "e3"],
        signedUnderscoreAfterDot: ["+._5", 0.5],
        upperHex: ["0X1F", 31],
        upperBinary: ["0B101", 5],
        upperOctal: ["0O12", 10],
        zeroUnderscore: ["0_", 0],
        fraction: ["1.10", 1.1],
        exponent: ["1e3", 1000]
    }
    writeFileSync(
        join(chart, "values.yaml"),
        Object.entries(plain)
            .map(([key, [text]]) => `${key}: ${text}\n`)
            .join("")
    )
    afterAll(() => rmSync(chart, { recursive: true, force: true }))

    const load = () => loadRelease(withParameters(chart, "argo", {}), join(chart, ".cache"), "helm")

    it("reads each plain scalar as go-yaml v2 resolves it", async () => {
        const release = await load()
        expect(release.trace.final).toEqual(
            Object.fromEntries(Object.entries(plain).map(([key, [, value]]) => [key, value]))
        )
    })

    it.skipIf(!hasHelm)("reads the same values as helm", async () => {
        const { ours, helm } = oursAndHelms(await load())
        expect(ours).toEqual(helm)
    })
})

describe("an Application with several Helm sources", () => {
    const specs = readApplications(APP, TWO_CHARTS, checkoutOf)

    it("reads one release per Helm source", () => {
        expect(specs.map((spec) => spec.name)).toEqual(["web/web", "web/api"])
        expect(specs.map((spec) => spec.chart)).toEqual([
            expect.objectContaining({ kind: "directory", dir: "/repos/web" }),
            expect.objectContaining({ kind: "directory", dir: "/repos/api" })
        ])
    })

    it("hands each release the value files of its own source", () => {
        expect(specs[1]!.layers.map((layer) => layer.kind === "file" && layer.fsPath)).toEqual([
            join("/repos/api", "values.yaml"),
            join("/repos/gitops", "shared.yaml"),
            false
        ])
    })

    it("keeps the Application name as the Helm release name", () => {
        expect(specs.map((spec) => spec.releaseName)).toEqual(["web", "web"])
    })

    it("keeps the id of the first release and shows each summary on its own source", () => {
        expect(specs[0]!.id).toBe(`${APP}:3:web`)
        expect(specs[1]!.id).not.toBe(specs[0]!.id)
        expect(specs.map((spec) => spec.appLine)).toEqual([8, 13])
    })

    it("names an Application with one Helm source by its name alone", () => {
        const one = TWO_CHARTS.split("    - repoURL: https://git.example.com/api.git")[0]!
        const [spec] = readApplications(APP, one, checkoutOf)
        expect(spec).toMatchObject({ id: `${APP}:3:web`, name: "web", appLine: 3 })
    })

    it("reads the one source beside an empty sources list", () => {
        const text = TWO_CHARTS.replace(
            "  sources:\n    - repoURL: https://git.example.com/gitops.git\n      ref: values\n    - repoURL",
            "  sources: []\n  source:\n      repoURL"
        ).split("    - repoURL: https://git.example.com/api.git")[0]!
        const specs = readApplications(APP, text, checkoutOf)
        expect(specs.map((spec) => spec.chart)).toEqual([
            expect.objectContaining({ kind: "directory", dir: "/repos/web" })
        ])
    })
})

describe("an Application that yields no release", () => {
    function notesOf(text: string): { line: number; column: number; message: string }[] {
        const notes: SourceNote[] = []
        expect(readApplications(APP, text, checkoutOf, notes)).toEqual([])
        return notes.map(({ fsPath, start, message }) => {
            expect(fsPath).toBe(APP)
            return { ...start, message }
        })
    }

    it("keeps silent about a kustomize patch of an Application that carries its metadata alone", () => {
        const text =
            "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\n  labels:\n    team: web\n"
        expect(notesOf(text)).toEqual([])
    })

    it("notes an Application with a spec but without metadata.name at its kind", () => {
        const text =
            "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  namespace: argocd\nspec:\n  source:\n    repoURL: https://git.example.com/web.git\n    chart: web\n"
        expect(notesOf(text)).toEqual([
            { line: 1, column: 6, message: "the Application sets no metadata.name" }
        ])
    })

    it("keeps silent about an Application whose name holds a template action", () => {
        const text =
            "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  source:\n    repoURL: https://git.example.com/web.git\n    chart: web\n"
        expect(notesOf(text)).toEqual([])
    })

    it("keeps silent about a kustomize patch of an Application, which sets no source", () => {
        const text =
            "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\nspec:\n  destination:\n    namespace: web\n"
        expect(notesOf(text)).toEqual([])
    })

    it("keeps silent about an Application whose sources hand Helm no chart", () => {
        const text =
            "apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\nspec:\n  source:\n    repoURL: https://git.example.com/web.git\n    path: manifests\n"
        expect(notesOf(text)).toEqual([])
    })
})

describe("a source whose folder holds a chart", () => {
    const repo = mkdtempSync(join(tmpdir(), "chart-folder-test-"))
    for (const folder of ["web", "both"]) {
        mkdirSync(join(repo, folder))
        writeFileSync(join(repo, folder, "Chart.yaml"), `apiVersion: v2\nname: ${folder}\n`)
    }
    writeFileSync(join(repo, "both", "kustomization.yaml"), "resources: []\n")
    afterAll(() => rmSync(repo, { recursive: true, force: true }))
    const inRepo = (url: string) => (url === "https://git.example.com/web.git" ? repo : undefined)
    const application = (source: string) =>
        `apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: web\nspec:\n  source:\n    repoURL: https://git.example.com/web.git\n${source}`

    it("reads the chart of a source without a helm block, as Argo CD renders it with Helm", () => {
        const [spec] = readApplications(APP, application("    path: web\n"), inRepo)
        expect(spec).toMatchObject({
            name: "web",
            chart: expect.objectContaining({ kind: "directory", dir: join(repo, "web") }),
            layers: []
        })
    })

    it("reads the chart of each Application that an ApplicationSet generates without a helm block", () => {
        const set = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: charts
spec:
  generators:
    - list:
        elements:
          - folder: web
          - folder: both
  template:
    metadata:
      name: "{{folder}}"
    spec:
      source:
        repoURL: https://git.example.com/web.git
        path: "{{folder}}"
`
        const specs = readApplicationSets(
            { fsPath: APP, text: set },
            { files: [], checkoutOf: inRepo }
        )
        expect(specs.map((spec) => [spec.name, spec.chart])).toEqual([
            ["web", expect.objectContaining({ kind: "directory", dir: join(repo, "web") })]
        ])
    })

    it("leaves out a folder with a kustomization and a source with directory", () => {
        expect(readApplications(APP, application("    path: both\n"), inRepo)).toEqual([])
        expect(
            readApplications(
                APP,
                application("    path: web\n    directory:\n      recurse: true\n"),
                inRepo
            )
        ).toEqual([])
    })
})

describe("the links of the value files", () => {
    const linksOf = (text: string) =>
        valueFileLinks(APP, text, readApplications(APP, text, checkoutOf)).map(
            (link) => `${link.start.line}:${link.start.column}-${link.end.column} ${link.target}`
        )

    it("leads each ./values.yaml to the chart of its own source", () => {
        expect(linksOf(TWO_CHARTS)).toEqual([
            `11:22-35 ${join("/repos/web", "values.yaml")}`,
            `16:22-35 ${join("/repos/api", "values.yaml")}`,
            `16:39-58 ${join("/repos/gitops", "shared.yaml")}`
        ])
    })

    it("leads each ./values.yaml to the chart of its own Application in a file of several", () => {
        const app = (name: string, repo: string) => `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: ${name}
spec:
  source:
    repoURL: https://git.example.com/${repo}.git
    path: ./
    helm:
      valueFiles:
        - values.yaml
`
        expect(linksOf(`${app("web", "web")}---\n${app("api", "api")}`)).toEqual([
            `10:10-21 ${join("/repos/web", "values.yaml")}`,
            `22:10-21 ${join("/repos/api", "values.yaml")}`
        ])
    })
})

describe("the helm options of an Application", () => {
    const chart = mkdtempSync(join(tmpdir(), "argo-test-"))
    writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
    writeFileSync(join(chart, "values.yaml"), "replicas: 1\n")
    mkdirSync(join(chart, "files"))
    writeFileSync(join(chart, "files", "config.json"), '{"port": 8080}\n')
    afterAll(() => rmSync(chart, { recursive: true, force: true }))

    const load = (helm: string) => {
        const text = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: https://git.example.com/web.git
    path: ./
    helm:
${helm}`
        const [spec] = readApplications(APP, text, (url) =>
            url.includes("web") ? chart : undefined
        )
        return loadRelease(spec!, join(chart, ".cache"), "helm")
    }

    it("skips a missing values file under ignoreMissingValueFiles", async () => {
        const release = await load(
            "      ignoreMissingValueFiles: true\n      valueFiles: [values-missing.yaml]\n"
        )
        expect(release.problems).toEqual([])
    })

    it("names a missing values file without ignoreMissingValueFiles", async () => {
        const release = await load("      valueFiles: [values-missing.yaml]\n")
        expect(release.problems).toEqual(["values-missing.yaml: the file does not exist"])
    })

    it("names a values file and a file parameter that lead to a folder", async () => {
        const release = await load(
            "      valueFiles: [files]\n      fileParameters:\n        - name: config\n          path: files\n"
        )
        expect(release.problems).toEqual([
            "files: the path leads to a folder",
            "helm.fileParameters: config: the path leads to a folder"
        ])
    })

    it("sets the text of a file parameter as a string", async () => {
        const release = await load(
            "      fileParameters:\n        - name: config\n          path: files/config.json\n"
        )
        expect(release.trace.final.config).toBe('{"port": 8080}\n')
        expect(helmArgs(release, chart)).toContain(`config=${join(chart, "files", "config.json")}`)
    })

    const listParameters = [
        "      parameters:",
        '        - { name: zones, value: "{a,b}" }',
        '        - { name: ports, value: "{80,443}" }',
        '        - { name: labels, value: "{1,2}", forceString: true }',
        '        - { name: note, value: "a,b" }',
        '        - { name: escaped, value: "c\\\\,d" }',
        ""
    ].join("\n")

    it("reads a value in braces as a list and keeps a comma inside a value", async () => {
        const release = await load(listParameters)
        expect(release.trace.final).toMatchObject({
            zones: ["a", "b"],
            ports: [80, 443],
            labels: ["1", "2"],
            note: "a,b",
            escaped: "c,d"
        })
        const args = helmArgs(release, chart)
        expect(args).toContain("zones={a,b}")
        expect(args).toContain("note=a\\,b")
        expect(args).toContain("escaped=c\\,d")
    })

    it.skipIf(!hasHelm)("sets the same list and string values as helm", async () => {
        const { ours, helm } = oursAndHelms(await load(listParameters))
        expect(ours).toEqual(helm)
    })
})

describe("the --set syntax of each tool", () => {
    const chart = mkdtempSync(join(tmpdir(), "set-syntax-test-"))
    writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
    writeFileSync(join(chart, "values.yaml"), "replicas: 1\n")
    afterAll(() => rmSync(chart, { recursive: true, force: true }))

    const load = (syntax: SetSyntax, values: Record<string, string>) =>
        loadRelease(withParameters(chart, syntax, values), join(chart, ".cache"), "helm")

    const values = { zones: "{a,b}", note: "a,b", escaped: "c\\,d", path: "C:\\web" }

    it("keeps a Helmfile value as written", async () => {
        const release = await load("verbatim", values)
        expect(release.trace.final).toMatchObject(values)
    })

    it("reads a Flux value in braces as a list and a bare comma as the start of a setting", async () => {
        const release = await load("raw", { ...values, split: "a,extra=2" })
        expect(release.trace.final).toMatchObject({
            zones: ["a", "b"],
            escaped: "c,d",
            split: "a",
            extra: 2
        })
        expect(release.problems).toEqual(['set: Helm refuses note (key "b" has no value)'])
    })

    it.skipIf(!hasHelm)("sets the same values as helm for a Helmfile value", async () => {
        const { ours, helm } = oursAndHelms(await load("verbatim", values))
        expect(ours).toEqual(helm)
    })

    it.skipIf(!hasHelm)("sets the same values as helm for a Flux value", async () => {
        const { note: _, ...rest } = values
        const { ours, helm } = oursAndHelms(await load("raw", { ...rest, split: "a,extra=2" }))
        expect(ours).toEqual(helm)
    })
})

describe("a --set name with a list index", () => {
    const chart = mkdtempSync(join(tmpdir(), "set-index-test-"))
    writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
    writeFileSync(join(chart, "values.yaml"), "hosts: [default]\nports: [80, 443]\n")
    writeFileSync(
        join(chart, "user.yaml"),
        "zones: [east, west]\nroutes: [{ path: /, port: 80 }]\nhost: example.com\n"
    )
    afterAll(() => rmSync(chart, { recursive: true, force: true }))

    const load = (values: Record<string, string>) => {
        const spec = withParameters(chart, "argo", values)
        const file = join(chart, "user.yaml")
        spec.layers.unshift({ kind: "file", label: "user.yaml", fsPath: file, raw: file })
        return loadRelease(spec, join(chart, ".cache"), "helm")
    }

    const indexes = {
        "zones[1]": "south",
        "hosts[1]": "api.example.com",
        "routes[0].port": "8080",
        "extra[0]": "1",
        "extra[2]": "3",
        "nested[0]": "{a,b}",
        "grid[0][1]": "x"
    }

    it("writes into the list of the values files and leaves the chart defaults out", async () => {
        const release = await load(indexes)
        expect(release.trace.final).toMatchObject({
            zones: ["east", "south"],
            hosts: [null, "api.example.com"],
            routes: [{ path: "/", port: 8080 }],
            extra: [1, null, 3],
            nested: [["a", "b"]],
            grid: [[null, "x"]],
            ports: [80, 443]
        })
        expect(release.problems).toEqual([])
    })

    it.skipIf(!hasHelm)("sets the same values as helm", async () => {
        const { ours, helm } = oursAndHelms(await load(indexes))
        expect(ours).toEqual(helm)
    })

    it.skipIf(!hasHelm)("applies every --set before every --set-string, as helm does", async () => {
        const spec = withParameters(chart, "argo", { tier: "2" })
        const layer = spec.layers[0]!
        if (layer.kind !== "parameters") throw new Error("expected a parameters layer")
        layer.parameters = [
            { name: "tier", value: "2", forceString: true },
            { name: "tier", value: "3" }
        ]
        const release = await loadRelease(spec, join(chart, ".cache"), "helm")
        expect(release.trace.final).toMatchObject({ tier: "2" })
        const { ours, helm } = oursAndHelms(release)
        expect(ours).toEqual(helm)
    })

    it("reports an index into a value that holds no list", async () => {
        const release = await load({ "host[0]": "x", replicas: "2" })
        expect(release.trace.final).toMatchObject({ host: "example.com", replicas: 2 })
        expect(release.problems).toEqual(["set: Helm refuses host[0] (host holds no list)"])
    })
})

function withParameters(
    chart: string,
    syntax: SetSyntax,
    values: Record<string, string>
): ReleaseSpec {
    return {
        id: `web:${syntax}`,
        name: "web",
        origin: "test",
        appFile: join(chart, "release.yaml"),
        appLine: 0,
        releaseName: "web",
        namespace: undefined,
        chart: { kind: "directory", dir: chart },
        layers: [
            {
                kind: "parameters",
                label: "set",
                fsPath: join(chart, "release.yaml"),
                parameters: Object.entries(values).map(([name, value]) => ({
                    name,
                    value,
                    syntax
                })),
                sites: new Map()
            }
        ]
    }
}
