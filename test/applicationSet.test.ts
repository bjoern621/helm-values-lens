import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import * as yaml from "yaml"
import type { CheckoutOf, LayerSource, ReleaseSpec } from "../src/argo"
import { readApplicationSets, readApplicationSetsWithSkips } from "../src/sources/applicationSet"
import type { SourceNote } from "../src/sources/types"
import { pathKey } from "../src/yamlPaths"
import { FIXTURES, fixtureCheckout } from "./fixtures"

vi.mock("yaml", async (importOriginal) => {
    const original = await importOriginal<typeof yaml>()
    return { ...original, parseAllDocuments: vi.fn(original.parseAllDocuments) }
})

const CHART = join(FIXTURES, "charts/app")

function read(file: string, checkoutOf: CheckoutOf = fixtureCheckout): ReleaseSpec[] {
    const fsPath = join(FIXTURES, "appset", file)
    return readApplicationSets(
        { fsPath, text: readFileSync(fsPath, "utf8") },
        { files: [], checkoutOf }
    )
}

function readText(text: string): ReturnType<typeof readApplicationSetsWithSkips> {
    return readApplicationSetsWithSkips(
        { fsPath: "/inline.yaml", text },
        { files: [], checkoutOf: fixtureCheckout }
    )
}

const messages = (reading: ReturnType<typeof readApplicationSetsWithSkips>) =>
    reading.skips.map((skip) => skip.message)

const lineOf = (file: string, text: string) =>
    readFileSync(join(FIXTURES, "appset", file), "utf8")
        .split("\n")
        .findIndex((line) => line.includes(text))

const labels = (release: ReleaseSpec) => release.layers.map((layer) => layer.label)

function layer<K extends LayerSource["kind"]>(
    release: ReleaseSpec,
    kind: K
): Extract<LayerSource, { kind: K }> {
    const found = release.layers.find((candidate) => candidate.kind === kind)
    expect(found, `${release.name} has a ${kind} layer`).toBeDefined()
    return found as Extract<LayerSource, { kind: K }>
}

describe("a list generator with fasttemplate", () => {
    const releases = read("list.yaml")
    const [prod, staging] = releases

    it("generates one Application per element", () => {
        expect(releases.map((release) => release.name)).toEqual(["envs-prod", "envs-staging"])
        expect(prod!.origin).toBe("Argo CD ApplicationSet")
        expect(prod!.namespace).toBe("prod")
        expect(prod!.chart).toEqual(expect.objectContaining({ kind: "directory", dir: CHART }))
    })

    it("gives each Application an id of its own on the line of template.metadata.name", () => {
        const appLine = lineOf("list.yaml", 'name: "envs-{{env}}"')
        expect(prod!.appLine).toBe(appLine)
        expect(staging!.appLine).toBe(appLine)
        expect(prod!.id).toBe(`${join(FIXTURES, "appset/list.yaml")}:${appLine}:envs-prod`)
        expect(new Set(releases.map((release) => release.id)).size).toBe(2)
    })

    it("orders the layers as Argo CD does and substitutes the parameters into each", () => {
        expect(labels(prod!)).toEqual([
            "values-base.yaml",
            "appset/values/prod.yaml",
            "helm.values",
            "helm.parameters"
        ])
        expect(prod!.layers[1]).toMatchObject({
            kind: "file",
            fsPath: join(FIXTURES, "appset/values/prod.yaml")
        })
        expect(layer(staging!, "inline").text).toBe("replicas: 1\n")
        expect(layer(staging!, "parameters").parameters).toEqual([
            { name: "image.tag", value: "staging", forceString: false }
        ])
    })

    it("points the sites at the lines of the template", () => {
        expect(layer(prod!, "inline").offset).toEqual({
            lineDelta: lineOf("list.yaml", "replicas: {{replicas}}"),
            columnDelta: 14
        })
        const site = layer(prod!, "parameters").sites.get(pathKey(["image", "tag"]))
        expect(site?.key.line).toBe(lineOf("list.yaml", "- name: image.tag"))
    })
})

describe("a git directories generator with goTemplate", () => {
    const releases = read("git-directories.yaml")
    const [api] = releases

    it("generates one Application per matching directory and leaves out the excluded ones", () => {
        expect(releases.map((release) => release.name)).toEqual(["api", "web"])
    })

    it("fills path.basename, path.basenameNormalized, path.path and path.segments", () => {
        expect(api!.releaseName).toBe("svc-api")
        expect(api!.namespace).toBe("services")
        expect(labels(api!)).toEqual(["appset/services/api/values.yaml", "helm.valuesObject"])
        expect(api!.layers[0]).toMatchObject({
            fsPath: join(FIXTURES, "appset/services/api/values.yaml")
        })
        expect(layer(api!, "object").data).toEqual({ podAnnotations: { service: "api" } })
    })

    it("points the sites of valuesObject at the template", () => {
        const site = layer(api!, "object").sites.get(pathKey(["podAnnotations", "service"]))
        expect(site?.key).toEqual({
            line: lineOf("git-directories.yaml", "service:"),
            column: 16
        })
    })

    it("tests path.segments as one text in a selector, as Argo CD flattens a []string", () => {
        const fsPath = join(FIXTURES, "appset/git-directories.yaml")
        const names = (labels: string) =>
            readApplicationSetsWithSkips(
                {
                    fsPath,
                    text: readFileSync(fsPath, "utf8").replace(
                        "            exclude: true\n",
                        `            exclude: true\n      selector:\n        matchLabels:\n${labels}\n`
                    )
                },
                { files: [], checkoutOf: fixtureCheckout }
            ).releases.map((release) => release.name)
        expect(names('          path.segments: "[appset services web]"')).toEqual(["web"])
        expect(names("          path.segments.2: web")).toEqual([])
    })

    it("yields no release for a repository outside the workspace and says why", () => {
        const fsPath = join(FIXTURES, "appset/git-directories.yaml")
        const reading = readApplicationSetsWithSkips(
            { fsPath, text: readFileSync(fsPath, "utf8") },
            { files: [], checkoutOf: () => undefined }
        )
        expect(reading.releases).toEqual([])
        expect(messages(reading)).toEqual([
            `ApplicationSet services, generator 0: https://example.com/fixtures.git is not checked out in the workspace. Open its checkout in the workspace, or set helmValuesLens.gitSources to missing.`
        ])
    })
})

describe("a matrix of git files and a list", () => {
    const releases = read("matrix.yaml")

    it("joins each file with each element", () => {
        expect(releases.map((release) => release.name)).toEqual([
            "eu-frontend",
            "eu-backend",
            "us-frontend",
            "us-backend"
        ])
    })

    it("flattens the file into dotted parameters and hands them to the second generator", () => {
        const usBackend = releases[3]!
        expect(usBackend.namespace).toBe("us")
        expect(layer(usBackend, "inline").text).toBe(
            'replicas: 3\npodAnnotations:\n  region: "us-east-1"\n'
        )
        expect(usBackend.chart).toEqual(expect.objectContaining({ kind: "directory", dir: CHART }))
    })
})

describe("reading a file again", () => {
    it("parses each text once and gives the same releases on each pass", () => {
        const fsPath = join(FIXTURES, "appset/list.yaml")
        const file = { fsPath, text: readFileSync(fsPath, "utf8") + "\n" }
        const context = { files: [], checkoutOf: fixtureCheckout }
        const parse = vi.mocked(yaml.parseAllDocuments)
        const before = parse.mock.calls.length
        const first = readApplicationSets(file, context)
        const second = readApplicationSets(file, context)
        expect(parse.mock.calls.length - before).toBe(1)
        expect(second).toEqual(first)
        expect(second.map((release) => release.name)).toEqual(["envs-prod", "envs-staging"])
    })
})

describe("a merge generator", () => {
    it("overrides the base elements that share the merge key", () => {
        const releases = read("merge.yaml")
        expect(releases.map((release) => release.name)).toEqual(["sizes-small", "sizes-large"])
        expect(
            releases.map((release) => layer(release, "parameters").parameters[0]?.value)
        ).toEqual(["1", "9"])
    })
})

const header = `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: inline
spec:
`

const template = (name: string, path: string, labels = "") => `  template:
    metadata:
      name: "${name}"${labels}
    spec:
      destination:
        namespace: demo
      source:
        repoURL: https://example.com/fixtures.git
        path: "${path}"
        helm:
          values: "a: 1"
`

describe("a template read as Argo CD reads it, with go-yaml v2", () => {
    it("reads path: . as the root of the checkout", () => {
        const text = `${header}  generators:
    - list:
        elements:
          - name: web
${template("{{name}}", "charts/app").replace('path: "charts/app"', "path: .")}`
        const [release] = readText(text).releases
        expect(release?.chart).toEqual(
            expect.objectContaining({ kind: "directory", dir: FIXTURES })
        )
    })
})

const CLUSTERS = join(import.meta.dirname, "workspaces/clusters")

/** The cluster Secrets of the `clusters` workspace: `staging` from `stringData`, `prod` from base64 `data`. */
const clusterFiles = [
    {
        fsPath: join(CLUSTERS, "clusters.yaml"),
        text: readFileSync(join(CLUSTERS, "clusters.yaml"), "utf8")
    }
]

function readClusters(text: string): ReturnType<typeof readApplicationSetsWithSkips> {
    return readApplicationSetsWithSkips(
        { fsPath: "/inline.yaml", text },
        { files: clusterFiles, checkoutOf: fixtureCheckout }
    )
}

const parameterValues = (release: ReleaseSpec) =>
    Object.fromEntries(
        layer(release, "parameters").parameters.map((parameter) => [
            parameter.name,
            parameter.value
        ])
    )

describe("a clusters generator", () => {
    const fsPath = join(CLUSTERS, "applicationsets.yaml")
    const reading = readApplicationSetsWithSkips(
        { fsPath, text: readFileSync(fsPath, "utf8") },
        { files: clusterFiles, checkoutOf: fixtureCheckout }
    )
    const byName = new Map(reading.releases.map((release) => [release.name, release]))

    it("generates one Application per cluster Secret that the selector matches, ordered by cluster name", () => {
        expect(reading.releases.map((release) => release.name)).toEqual([
            "web-prod",
            "web-staging",
            "api-prod",
            "api-staging"
        ])
        expect(messages(reading)).toEqual([])
        expect(byName.get("web-prod")!.chart).toEqual(
            expect.objectContaining({ kind: "directory", dir: CHART })
        )
    })

    it("fills name, nameNormalized, server, the labels and the values under goTemplate", () => {
        expect(parameterValues(byName.get("web-prod")!)).toEqual({ tier: "prod-web", env: "prod" })
        expect(parameterValues(byName.get("web-staging")!)).toEqual({
            tier: "staging-web",
            env: "staging"
        })
    })

    it("fills project and the annotations as dotted keys under fasttemplate and leaves out the annotations that Argo CD keeps for itself", () => {
        expect(parameterValues(byName.get("api-prod")!)).toEqual({
            project: "api",
            team: "{{metadata.annotations.team}}",
            refresh: "{{metadata.annotations.argocd.argoproj.io/refresh}}"
        })
        expect(parameterValues(byName.get("api-staging")!)).toEqual({
            project: "",
            team: "web",
            refresh: "{{metadata.annotations.argocd.argoproj.io/refresh}}"
        })
    })

    it("adds in-cluster where the selector is empty and no Secret names its server", () => {
        const reading = readClusters(`${header}  generators:
    - clusters: {}
${template("{{name}}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual([
            "prod",
            "staging",
            "in-cluster"
        ])
        expect(messages(reading)).toEqual([])
    })

    it("generates in-cluster alone where the workspace holds no cluster Secret and says so", () => {
        const reading = readText(`${header}  generators:
    - clusters: {}
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["in-cluster", "one"])
        expect(messages(reading)).toEqual([
            "ApplicationSet inline, generator 0: no cluster Secret in the workspace: the generator yields in-cluster alone"
        ])
    })

    it("names the selector where no cluster Secret matches it", () => {
        const reading = readClusters(`${header}  generators:
    - clusters:
        selector:
          matchLabels:
            env: dev
          matchExpressions:
            - key: region
              operator: NotIn
              values: [eu, us]
            - key: team
              operator: Exists
${template("{{name}}", "charts/app")}`)
        expect(reading.releases).toEqual([])
        expect(messages(reading)).toEqual([
            "ApplicationSet inline, generator 0: no cluster Secret in the workspace matches the selector env=dev,region notin (eu,us),team"
        ])
    })

    it("keeps the other elements of a matrix where the selector of one element matches no cluster Secret", () => {
        const reading = readClusters(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - env: prod
                - env: dev
          - clusters:
              selector:
                matchLabels:
                  env: "{{ .env }}"
${template("{{ .name }}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["prod"])
        expect(messages(reading)).toEqual([
            "ApplicationSet inline, generator 0: no cluster Secret in the workspace matches the selector env=dev"
        ])
    })

    it("hands every cluster to one Application with flatList", () => {
        const reading = readClusters(`${header}  goTemplate: true
  generators:
    - clusters:
        flatList: true
${template('{{ index .clusters 0 \\"name\\" }}-{{ index .clusters 2 \\"name\\" }}', "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["prod-in-cluster"])
    })

    it("leaves the list of clusters of flatList as written under fasttemplate, as Argo CD does for a parameter that holds no text", () => {
        const reading = readClusters(`${header}  generators:
    - clusters:
        flatList: true
${template("all-{{clusters}}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["all-{{clusters}}"])
    })

    it("renders a values entry inside a matrix with the cluster's own parameters where it names one", () => {
        const reading = readClusters(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - env: prod
          - clusters:
              selector:
                matchLabels:
                  env: "{{ .env }}"
              values:
                region: "{{ .env }}-eu"
                url: "{{ .server }}"
  template:
    metadata:
      name: "{{ .name }}"
    spec:
      destination:
        namespace: demo
      source:
        repoURL: https://example.com/fixtures.git
        path: charts/app
        helm:
          parameters:
            - name: region
              value: "{{ .values.region }}"
            - name: url
              value: "{{ .values.url }}"
`)
        expect(reading.releases.map((release) => release.name)).toEqual(["prod"])
        expect(parameterValues(reading.releases[0]!)).toEqual({
            region: "prod-eu",
            url: "https://prod.example.com"
        })
    })
})

describe("what the reader leaves out", () => {
    it("notes a skipped generator at its kind and a twice generated name at the name of the set", () => {
        const notes: SourceNote[] = []
        const text = `${header}  generators:
    - pullRequest:
        github:
          owner: example
    - list:
        elements:
          - name: one
          - name: one
${template("{{name}}", "charts/app")}`
        const releases = readApplicationSets(
            { fsPath: "/inline.yaml", text },
            { files: [], checkoutOf: fixtureCheckout, notes }
        )
        expect(releases.map((release) => release.name)).toEqual(["one"])
        expect(notes).toEqual([
            {
                fsPath: "/inline.yaml",
                start: { line: 6, column: 6 },
                end: { line: 6, column: 17 },
                message:
                    "ApplicationSet inline, generator 0: the pullRequest generator reads state outside the workspace"
            },
            {
                fsPath: "/inline.yaml",
                start: { line: 3, column: 8 },
                end: { line: 3, column: 14 },
                message: "ApplicationSet inline generates one twice, the reader keeps the first"
            }
        ])
    })

    it("skips a generator with a template of its own", () => {
        const reading = readText(`${header}  generators:
    - list:
        elements:
          - name: one
        template:
          metadata:
            name: "own-{{name}}"
${template("{{name}}", "charts/app")}`)
        expect(reading.releases).toEqual([])
        expect(messages(reading)).toEqual([
            "ApplicationSet inline, generator 0: the reader does not apply list.template"
        ])
    })

    it("gives a release with an unresolved chart where a decisive expression fails", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}", "charts/{{ .name | sha256sum }}")}`)
        expect(reading.releases).toHaveLength(1)
        expect(reading.releases[0]).toMatchObject({
            name: "one",
            layers: [],
            chart: {
                kind: "unresolved",
                reason: expect.stringContaining("the reader does not know the function sha256sum")
            }
        })
    })

    it("prints a missing key under goTemplate as <no value>, the way Argo CD does", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}-{{ .team }}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["one-<no value>"])
    })

    it("treats a missing key under missingkey=error as a failure", () => {
        const reading = readText(`${header}  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}", "charts/{{ .chart }}")}`)
        expect(reading.releases[0]?.chart).toMatchObject({ kind: "unresolved" })
        expect(reading.releases[0]?.chart).toHaveProperty(
            "reason",
            'template.spec.source.path: cannot evaluate "charts/{{ .chart }}" (a key is missing)'
        )
    })

    it("keeps the release where an expression fails outside the decisive fields", () => {
        const reading = readText(`${header}  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}", "charts/app", "\n      labels:\n        team: '{{ .team }}'")}`)
        expect(reading.releases[0]?.chart).toMatchObject({ kind: "directory" })
    })

    it("leaves an unknown fasttemplate tag as written, the way Argo CD does", () => {
        const reading = readText(`${header}  generators:
    - list:
        elements:
          - name: one
${template("{{name}}-{{unknown}}", "charts/app")}`)
        expect(reading.releases[0]?.name).toBe("one-{{unknown}}")
    })
})

describe("a templatePatch", () => {
    const fsPath = join(import.meta.dirname, "workspaces/patch/applicationsets.yaml")
    const file = { fsPath, text: readFileSync(fsPath, "utf8") }
    const context = { files: [], checkoutOf: fixtureCheckout }
    const reading = readApplicationSetsWithSkips(file, context)
    const byName = new Map(reading.releases.map((release) => [release.name, release]))

    it("replaces valueFiles with the list that the patch renders for each element", () => {
        expect(messages(reading)).toEqual([])
        expect(reading.releases.map((release) => release.name)).toEqual([
            "web-prod",
            "web-staging",
            "api-prod"
        ])
        expect(labels(byName.get("web-prod")!)).toEqual([
            "values-base.yaml",
            "values.yaml",
            "helm.parameters"
        ])
        expect(labels(byName.get("web-staging")!)).toEqual(["values.yaml", "helm.parameters"])
        expect(layer(byName.get("web-staging")!, "file").fsPath).toBe(join(CHART, "values.yaml"))
    })

    it("keeps the fields of the template that the patch leaves out", () => {
        expect(parameterValues(byName.get("web-staging")!)).toEqual({ cluster: "staging" })
    })

    it("merges the keys that toYaml adds into valuesObject and keeps the sites of the template", () => {
        const values = layer(byName.get("api-prod")!, "object")
        expect(values.data).toEqual({
            image: { tag: "stable" },
            ingress: { host: "api.example.com" },
            replicas: 3
        })
        expect(values.sites.get(pathKey(["image", "tag"]))?.key.line).toBe(
            file.text.split("\n").findIndex((line) => line.includes("tag: stable"))
        )
        expect(values.sites.has(pathKey(["replicas"]))).toBe(false)
    })

    it("gives the same releases when it reads the file again", () => {
        expect(readApplicationSetsWithSkips(file, context)).toEqual(reading)
    })

    it("deletes a key that the patch sets to null and replaces a map marked $patch: replace", () => {
        const reading = readText(`${header}  templatePatch: |
    spec:
      source:
        helm:
          values: null
          parameters:
            - name: replicas
              value: "2"
      destination:
        $patch: replace
        namespace: patched
  generators:
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        const [release] = reading.releases
        expect(labels(release!)).toEqual(["helm.parameters"])
        expect(release!.namespace).toBe("patched")
    })

    it("resolves an alias in the patch", () => {
        const reading = readText(`${header}  templatePatch: |
    spec:
      destination:
        namespace: &target patched
      source:
        helm:
          parameters:
            - name: namespace
              value: *target
  generators:
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        expect(messages(reading)).toEqual([])
        const [release] = reading.releases
        expect(release!.namespace).toBe("patched")
        expect(parameterValues(release!)).toEqual({ namespace: "patched" })
    })

    it("replaces a value that the template sets and keeps the site of its key", () => {
        const text = `${header}  goTemplate: true
  templatePatch: |
    spec:
      source:
        helm:
          releaseName: "{{ .name }}-patched"
          valuesObject:
            replicas: 3
  generators:
    - list:
        elements:
          - name: one
  template:
    metadata:
      name: "{{ .name }}"
    spec:
      destination:
        namespace: demo
      source:
        repoURL: https://example.com/fixtures.git
        path: charts/app
        helm:
          releaseName: web
          valuesObject:
            replicas: 1
`
        const [release] = readText(text).releases
        expect(release?.releaseName).toBe("one-patched")
        const values = layer(release!, "object")
        expect(values.data).toEqual({ replicas: 3 })
        expect(values.sites.get(pathKey(["replicas"]))).toEqual({
            key: { line: text.split("\n").indexOf("            replicas: 1"), column: 12 }
        })
    })

    it("gives a release with an unresolved chart where the patch sets a directive that the reader does not apply", () => {
        const reading = readText(`${header}  templatePatch: |
    spec:
      source:
        $retainKeys: [path]
  generators:
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        expect(reading.releases[0]).toMatchObject({
            name: "one",
            chart: {
                kind: "unresolved",
                reason: "templatePatch: the reader does not apply the directive $retainKeys"
            }
        })
    })

    it("applies under fasttemplate, as Argo CD does", () => {
        const reading = readText(`${header}  templatePatch: |
    spec:
      destination:
        namespace: "{{name}}-patched"
  generators:
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        expect(reading.releases[0]?.namespace).toBe("one-patched")
    })

    it("leaves out the Application where the patch merges a map inside valuesObject, as Argo CD refuses it", () => {
        const reading = readText(`${header}  goTemplate: true
  templatePatch: |
    spec:
      source:
        helm:
          valuesObject:
            image:
              tag: "{{ .name }}"
  generators:
    - list:
        elements:
          - name: one
  template:
    metadata:
      name: "{{ .name }}"
    spec:
      destination:
        namespace: demo
      source:
        repoURL: https://example.com/fixtures.git
        path: charts/app
        helm:
          valuesObject:
            image:
              repository: web
`)
        expect(reading.releases).toEqual([])
        expect(messages(reading)).toEqual([
            'ApplicationSet inline leaves out one, as Argo CD does: templatePatch merges image inside valuesObject, which Argo CD refuses with "unable to find api field in struct RawExtension"'
        ])
    })

    it("leaves out the Application where the rendered patch does not parse", () => {
        const reading = readText(`${header}  templatePatch: "spec: [a"
  generators:
    - list:
        elements:
          - name: one
${template("{{name}}", "charts/app")}`)
        expect(reading.releases).toEqual([])
        expect(messages(reading)[0]).toMatch(
            /^ApplicationSet inline leaves out one, as Argo CD does: templatePatch does not parse as YAML \(.* at line 1, column 9\)$/
        )
    })

    it("gives a release with an unresolved chart where the reader cannot render the patch", () => {
        const reading = readText(`${header}  goTemplate: true
  templatePatch: |
    spec:
      source:
        path: {{ .name | sha256sum }}
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}", "charts/app")}`)
        expect(reading.releases[0]).toMatchObject({
            name: "one",
            chart: {
                kind: "unresolved",
                reason: "templatePatch: cannot evaluate the patch (the reader does not know the function sha256sum)"
            }
        })
    })
})

describe("a targetRevision in the template", () => {
    const onMain: CheckoutOf = Object.assign((url: string) => fixtureCheckout(url), {
        headOf: () => ({
            branch: "main",
            commit: "a".repeat(40),
            refs: ["refs/heads/main", "refs/tags/v1.0.0"],
            commitOf: (ref: string) =>
                ref === "refs/tags/v1.0.0" ? "b".repeat(40) : "a".repeat(40)
        })
    })
    const problems = (revision: string) =>
        readApplicationSetsWithSkips(
            {
                fsPath: "/inline.yaml",
                text: `${header}  goTemplate: true
  generators:
    - list:
        elements:
          - name: web
            revision: ${revision}
  template:
    metadata:
      name: "{{ .name }}"
    spec:
      destination:
        namespace: demo
      source:
        repoURL: https://example.com/fixtures.git
        targetRevision: "{{ .revision }}"
        path: charts/app
        helm:
          releaseName: web
`
            },
            { files: [], checkoutOf: onMain }
        ).releases[0]?.problems

    it("names a revision that differs from the checkout as a problem of the Application", () => {
        expect(problems("v1.0.0")).toEqual([
            "targetRevision v1.0.0 differs from the branch main checked out in fixtures. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        expect(problems("main")).toBeUndefined()
    })
})

describe("a generator selector", () => {
    const elements = `        elements:
          - name: web
            tier: front
            meta: { team: a, replicas: 2 }
          - name: api
            tier: back
            meta: { team: b }
          - name: job
            meta: {}`
    const names = (selector: string, goTemplate = true) =>
        readText(`${header}${goTemplate ? "  goTemplate: true\n" : ""}  generators:
    - list:
${elements}
      selector:
${selector}
${template(goTemplate ? "{{ .name }}" : "{{name}}", "charts/app")}`).releases.map(
            (release) => release.name
        )

    it("keeps the parameter sets whose value matchLabels names", () => {
        expect(names("        matchLabels:\n          tier: front")).toEqual(["web"])
    })

    it("tests a nested parameter by its dotted key and a number as text", () => {
        expect(names("        matchLabels:\n          meta.team: b")).toEqual(["api"])
        expect(names('        matchLabels:\n          meta.replicas: "2"')).toEqual(["web"])
    })

    it("keeps the sets whose value In lists and the sets that NotIn leaves out, a missing key included", () => {
        expect(
            names(
                "        matchExpressions:\n          - { key: tier, operator: In, values: [front, back] }"
            )
        ).toEqual(["web", "api"])
        expect(
            names(
                "        matchExpressions:\n          - { key: tier, operator: NotIn, values: [front] }"
            )
        ).toEqual(["api", "job"])
    })

    it("keeps the sets that hold a key for Exists and the sets without it for DoesNotExist", () => {
        expect(
            names("        matchExpressions:\n          - { key: tier, operator: Exists }")
        ).toEqual(["web", "api"])
        expect(
            names(
                "        matchExpressions:\n          - { key: meta.team, operator: DoesNotExist }"
            )
        ).toEqual(["job"])
    })

    it("keeps every set for an empty selector", () => {
        expect(names("        matchLabels: {}")).toEqual(["web", "api", "job"])
    })

    it("tests the flat keys of fasttemplate", () => {
        expect(names("        matchLabels:\n          tier: back", false)).toEqual(["api"])
    })

    it("filters the elements of one generator inside a matrix", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - env: prod
                - env: dev
          - list:
              elements:
                - app: web
                  tier: front
                - app: api
                  tier: prod
            selector:
              matchLabels:
                tier: front
${template("{{ .env }}-{{ .app }}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["prod-web", "dev-web"])
    })

    it("reads the selector of a generator inside a matrix as written, as Argo CD does", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - env: prod
                - env: dev
          - list:
              elements:
                - app: web
                  tier: front
                - app: api
                  tier: prod
            selector:
              matchLabels:
                tier: "{{ .env }}"
${template("{{ .env }}-{{ .app }}", "charts/app")}`)
        expect(reading.releases).toEqual([])
    })

    it("keeps the value of the first generator where both set a key under goTemplate", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - app: web
                  env: { name: prod, tier: front }
          - list:
              elements:
                - app: api
                  env: { name: dev, zone: west }
${template("{{ .app }}-{{ .env.name }}-{{ .env.tier }}-{{ .env.zone }}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["web-prod-front-west"])
    })

    it("fails a flat matrix where both generators give one key different values, as Argo CD does", () => {
        const reading = readText(`${header}  generators:
    - matrix:
        generators:
          - list:
              elements:
                - app: web
          - list:
              elements:
                - app: api
${template("{{app}}", "charts/app")}`)
        expect(reading.releases).toEqual([])
        expect(messages(reading)).toEqual([
            "ApplicationSet inline, generator 0: Argo CD fails the matrix generator, since both generators set app: web and api"
        ])
        expect(reading.skips[0]?.start.line).toBe(6)
    })

    it("joins a flat matrix where both generators give one key the same value", () => {
        const reading = readText(`${header}  generators:
    - matrix:
        generators:
          - list:
              elements:
                - app: web
                  env: prod
          - list:
              elements:
                - app: web
                  tier: front
${template("{{app}}-{{env}}-{{tier}}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["web-prod-front"])
    })

    it("filters the combined parameter sets of a matrix", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - matrix:
        generators:
          - list:
              elements:
                - env: prod
                - env: dev
          - list:
              elements:
                - app: web
                - app: api
      selector:
        matchExpressions:
          - { key: env, operator: In, values: [prod] }
          - { key: app, operator: NotIn, values: [api] }
${template("{{ .env }}-{{ .app }}", "charts/app")}`)
        expect(reading.releases.map((release) => release.name)).toEqual(["prod-web"])
    })
})

describe("Go templates", () => {
    const name = (expression: string, element: string) =>
        readText(`${header}  goTemplate: true
  generators:
    - list:
        elements:
          - ${element}
${template(expression.replaceAll('"', '\\"'), "charts/app")}`).releases[0]?.name

    it("takes the branch of if, else if and else that Go takes", () => {
        const choice = '{{ if eq .env "prod" }}p{{ else if .canary }}c{{ else }}o{{ end }}'
        expect(name(choice, "{ env: prod }")).toBe("p")
        expect(name(choice, "{ env: dev, canary: true }")).toBe("c")
        expect(name(choice, "{ env: dev }")).toBe("o")
    })

    it("ranges over a map in key order with two variables and over a missing key zero times", () => {
        expect(
            name(
                "{{ range $k, $v := .tiers }}{{ $k }}{{ $v }}{{ end }}",
                "{ tiers: { b: 2, a: 1 } }"
            )
        ).toBe("a1b2")
        expect(name("x{{ range .missing }}y{{ else }}z{{ end }}", "{ env: dev }")).toBe("xz")
    })

    it("rebinds the dot in with and range and reads $ for the parameters", () => {
        expect(
            name(
                "{{ with .app }}{{ .name }}-{{ $.env }}{{ end }}",
                "{ env: dev, app: { name: web } }"
            )
        ).toBe("web-dev")
        expect(
            name("{{ range .apps }}{{ . }}{{ $.env }}{{ end }}", "{ env: x, apps: [a, b] }")
        ).toBe("axbx")
    })

    it("declares and sets variables and evaluates parentheses, and, or and printf", () => {
        expect(
            name(
                '{{ $n := .env }}{{ $n = printf "%s-%d" $n 2 }}{{ $n }}-{{ (index .apps 1) | upper }}-{{ and .env (or .none "y") }}',
                "{ env: dev, apps: [a, b] }"
            )
        ).toBe("dev-2-B-y")
    })

    it("writes toJson with the keys in order and indents with nindent", () => {
        expect(name("{{ .labels | toJson }}", "{ labels: { b: 1, a: x } }")).toBe('{"a":"x","b":1}')
        expect(name('{{ "a" | nindent 2 | trim }}', "{ env: dev }")).toBe("a")
    })

    it("escapes a line separator in toJson as Go's encoding/json does", () => {
        expect(name("{{ .labels | toJson }}", '{ labels: { a: "x\\u2028y" } }')).toBe(
            '{"a":"x\\u2028y"}'
        )
    })

    it("reads the escapes of a Go string literal that JSON lacks", () => {
        expect(name('{{ "\\\\x41" }}', "{ env: dev }")).toBe("A")
    })

    it("gives a release with an unresolved chart where a string holds an octal escape", () => {
        const reading = readText(`${header}  goTemplate: true
  generators:
    - list:
        elements:
          - name: one
${template("{{ .name }}", 'charts/{{ \\"\\\\101\\" }}')}`)
        expect(reading.releases[0]?.chart).toMatchObject({
            kind: "unresolved",
            reason: expect.stringContaining('the reader does not read the string "\\101"')
        })
    })
})

describe("YAML that Argo CD reads with go-yaml v2", () => {
    const names = (generator: string, name: string, goTemplate = true) =>
        readText(`${header}  goTemplate: ${goTemplate}
  generators:
    - ${generator}
${template(name.replaceAll('"', '\\"'), "charts/app")}`).releases.map((release) => release.name)

    it("reads on as true and 1_000 as 1000 in elementsYaml", () => {
        const list = `list:\n        elementsYaml: "- { flag: on, size: 1_000 }"`
        expect(names(list, "{{ .flag }}-{{ .size }}")).toEqual(["true-1000"])
    })

    it("reads on as true and 1_000 as 1000 in a file of the git files generator", () => {
        const git = `git:
        repoURL: https://example.com/fixtures.git
        revision: HEAD
        files:
          - path: appset/flags/config.yaml`
        expect(names(git, "{{flag}}-{{size}}", false)).toEqual(["true-1000"])
    })

    it("quotes the text on in toYaml", () => {
        const list = `list:\n        elements:\n          - { flag: "on" }`
        expect(names(list, "{{ .flag | toYaml }}")).toEqual(['"on"'])
    })
})

describe("a kustomize patch of an ApplicationSet", () => {
    const head =
        "apiVersion: argoproj.io/v1alpha1\nkind: ApplicationSet\nmetadata:\n  name: previews\n"

    it("keeps silent about a patch that carries its metadata alone", () => {
        expect(readText(`${head}  labels:\n    team: web\n`)).toEqual({ releases: [], skips: [] })
    })

    it("keeps silent about a patch that carries its generators alone", () => {
        const text = `${head}spec:\n  generators:\n    - list:\n        elements: [{ env: dev }]\n`
        expect(readText(text)).toEqual({ releases: [], skips: [] })
    })

    it("names a template without metadata.name", () => {
        const text = `${head}spec:\n  generators: []\n  template:\n    spec:\n      project: default\n`
        expect(messages(readText(text))).toEqual([
            "ApplicationSet previews has no template.metadata.name"
        ])
    })
})
