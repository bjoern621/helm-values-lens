import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse, parseAllDocuments } from "yaml"
import type { LayerSource, ReleaseSpec } from "../src/argo"
import { helmArgs } from "../src/render"
import { readFluxHelmReleases } from "../src/sources/flux"
import { readHelmfile } from "../src/sources/helmfile"
import { readKustomizeHelmCharts } from "../src/sources/kustomize"
import type { SourceContext, SourceNote, SourceReader, WorkspaceFile } from "../src/sources/types"
import { indexWorkspace, loadRelease } from "../src/workspace"
import { pathKey, type Position } from "../src/yamlPaths"
import { FIXTURES, fixtureCheckout } from "./fixtures"
import { oursAndHelms } from "./helmValues"

const HELMFILE = join(FIXTURES, "helmfile", "helmfile.yaml")
const HELMFILE_ENVIRONMENTS = join(FIXTURES, "helmfile", "envs", "helmfile.yaml.gotmpl")
const HELMFILE_STATE = join(FIXTURES, "helmfile", "state", "helmfile.yaml.gotmpl")
const HELMFILE_BASES = join(FIXTURES, "helmfile", "bases", "helmfile.yaml.gotmpl")
const HELMFILE_NESTED = join(FIXTURES, "helmfile", "nested", "helmfile.yaml")
const HELMFILE_NESTED_APPS = join(FIXTURES, "helmfile", "nested", "apps", "helmfile.yaml.gotmpl")
const HELMFILE_NESTED_WORKERS = join(FIXTURES, "helmfile", "nested", "workers", "queue.yaml")
const HELMFILE_CHAIN = join(FIXTURES, "helmfile", "chain")
const HELMFILE_INHERITS = join(FIXTURES, "helmfile", "inherits")
const HELMFILE_TEMPLATES = join(FIXTURES, "helmfile", "templates", "helmfile.yaml")
const HELMFILE_CONDITIONS = join(FIXTURES, "helmfile", "conditions", "helmfile.yaml")
const HELMFILE_GLOBS = join(FIXTURES, "helmfile", "globs", "helmfile.yaml.gotmpl")
const FLUX_RELEASE = join(FIXTURES, "flux", "release.yaml")
const KUSTOMIZATION = join(FIXTURES, "kustomize", "kustomization.yaml")

function hasTool(command: string, args: string[]): boolean {
    try {
        execFileSync(command, args, { stdio: "ignore" })
        return true
    } catch {
        return false
    }
}

const hasHelm = hasTool("helm", ["version"])
const hasHelmfile = hasHelm && hasTool("helmfile", ["--version"])
const hasKustomize = hasHelm && hasTool("kustomize", ["version"])

function onDisk(fsPath: string): WorkspaceFile {
    return { fsPath, text: readFileSync(fsPath, "utf8") }
}

/** The release files of the fixture repository, with `extra` in place of a file of the same path. */
function contextWith(...extra: WorkspaceFile[]): SourceContext {
    const files = indexWorkspace([FIXTURES])
        .files.filter((fsPath) => !extra.some((file) => file.fsPath === fsPath))
        .map(onDisk)
    return { files: [...files, ...extra], checkoutOf: fixtureCheckout }
}

function read(reader: SourceReader, fsPath: string): ReleaseSpec[] {
    return reader(onDisk(fsPath), contextWith())
}

function readText(reader: SourceReader, fsPath: string, text: string, ...extra: WorkspaceFile[]) {
    const file = { fsPath, text }
    return reader(file, contextWith(file, ...extra))
}

function only(specs: ReleaseSpec[]): ReleaseSpec {
    expect(specs).toHaveLength(1)
    return specs[0]!
}

function layerLabels(spec: ReleaseSpec): string[] {
    return spec.layers.map((layer) => `${layer.kind} ${layer.label}`)
}

function layer(spec: ReleaseSpec, label: string): LayerSource {
    const found = spec.layers.find((each) => each.label === label)
    expect(found, label).toBeDefined()
    return found!
}

function siteOf(source: LayerSource, ...path: string[]): Position | undefined {
    if (source.kind !== "object" && source.kind !== "parameters") return undefined
    return source.sites.get(pathKey(path))?.key
}

function problemOf(source: LayerSource): string | undefined {
    return source.kind === "file" ? source.problem : undefined
}

function fixtureReleases(): ReleaseSpec[] {
    return [
        ...read(readHelmfile, HELMFILE),
        ...read(readHelmfile, HELMFILE_ENVIRONMENTS),
        ...read(readFluxHelmReleases, FLUX_RELEASE),
        ...read(readKustomizeHelmCharts, KUSTOMIZATION)
    ]
}

describe("readHelmfile", () => {
    it("passes values files and maps in their order, then set, then setString", () => {
        const [web, dump] = read(readHelmfile, HELMFILE)
        expect(layerLabels(web!)).toEqual([
            "file ../charts/app/values-base.yaml",
            "object values[1]",
            "file values/web.yaml",
            "parameters set",
            "parameters setString"
        ])
        expect(web!.chart).toEqual({ kind: "directory", dir: join(FIXTURES, "charts", "app") })
        expect(dump!.chart).toEqual({ kind: "directory", dir: join(FIXTURES, "charts", "dump") })
    })

    it("names each release after the file, the line of its name and its name", () => {
        const [web] = read(readHelmfile, HELMFILE)
        expect(web).toMatchObject({
            id: `${HELMFILE}:4:web`,
            name: "web",
            origin: "Helmfile release",
            appFile: HELMFILE,
            appLine: 4,
            releaseName: "web",
            namespace: "web"
        })
    })

    it("records where each inline key and each set name sits", () => {
        const [web] = read(readHelmfile, HELMFILE)
        expect(siteOf(layer(web!, "values[1]"), "podAnnotations", "team")).toEqual({
            line: 12,
            column: 10
        })
        expect(siteOf(layer(web!, "set"), "cache", "ttl")).toEqual({ line: 18, column: 14 })
        const setString = layer(web!, "setString")
        expect(setString.kind === "parameters" && setString.parameters).toEqual([
            { name: "podAnnotations.note", value: "true", forceString: true, syntax: "verbatim" }
        ])
    })

    it("passes values: as a list and file: of set as --set-file after setString", () => {
        const [, dump] = read(readHelmfile, HELMFILE)
        expect(layerLabels(dump!)).toEqual([
            "file values/dump.yaml",
            "parameters set",
            "parameters setString",
            "parameters set file"
        ])
        const parameters = (label: string) => {
            const found = layer(dump!, label)
            return found.kind === "parameters" ? found.parameters : []
        }
        expect(parameters("set")).toEqual([
            { name: "feature.mode", value: "advanced", forceString: false, syntax: "verbatim" },
            {
                name: "hosts",
                value: "{web.example.com,api.example.com\\,internal,3}",
                forceString: false,
                syntax: "raw"
            }
        ])
        expect(parameters("setString")).toEqual([
            { name: "ports", value: "{80,\\{443\\}}", forceString: true, syntax: "raw" }
        ])
        expect(parameters("set file")).toEqual([
            {
                name: "motd",
                value: "",
                file: join(FIXTURES, "helmfile", "values", "motd.txt"),
                syntax: "verbatim"
            }
        ])
        expect(siteOf(layer(dump!, "set"), "hosts")).toEqual({ line: 30, column: 14 })
        expect(siteOf(layer(dump!, "set file"), "motd")).toEqual({ line: 35, column: 14 })
    })

    it.skipIf(!hasHelm)("reads a backslash in a list item as helmfile escapes it", async () => {
        const text = [
            "releases:",
            "  - name: dump",
            "    chart: ../../charts/dump",
            "    set:",
            "      - name: paths",
            "        values: ['C:\\temp', 'a\\,b', 'end\\', '{x}']",
            ""
        ].join("\n")
        const fsPath = join(FIXTURES, "helmfile", "lists", "helmfile.yaml")
        const release = await loadRelease(
            only(readText(readHelmfile, fsPath, text)),
            CACHE_DIR,
            "helm"
        )
        expect(release.problems).toEqual([])
        expect(release.trace.final).toMatchObject({ paths: ["C:\\temp", "a\\,b", "end\\", "{x}"] })
        const { ours, helm } = oursAndHelms(release)
        expect(ours).toEqual(helm)
    })

    it("skips a missing values file under missingFileHandler Warn and keeps it under the default", () => {
        const [web] = read(readHelmfile, HELMFILE)
        expect(web!.layers.some((each) => each.label === "values/absent.yaml")).toBe(false)
        const fsPath = join(FIXTURES, "helmfile", "strict", "helmfile.yaml")
        const strict = only(
            readText(
                readHelmfile,
                fsPath,
                "releases:\n  - name: strict\n    chart: ../../charts/app\n    values:\n      - absent.yaml\n"
            )
        )
        expect(strict.layers).toEqual([
            {
                kind: "file",
                label: "absent.yaml",
                fsPath: join(FIXTURES, "helmfile", "strict", "absent.yaml"),
                raw: "absent.yaml"
            }
        ])
    })

    it("turns a release that the environments render apart into one release per environment", () => {
        const [dev, prod] = read(readHelmfile, HELMFILE_ENVIRONMENTS)
        expect(dev).toMatchObject({
            id: `${HELMFILE_ENVIRONMENTS}:5:dump:dev`,
            name: "dump (dev)",
            releaseName: "dump",
            namespace: "dump-dev"
        })
        expect(prod).toMatchObject({ name: "dump (prod)", namespace: "dump-prod" })
        expect(layerLabels(prod!)).toEqual([
            "file values/prod.yaml",
            "inline values/common.yaml.gotmpl",
            "parameters set"
        ])
        const common = layer(prod!, "values/common.yaml.gotmpl")
        expect(common.kind === "inline" && common.text).toBe(
            "annotations:\n  release: dump\n  environment: prod\n"
        )
    })

    it("keeps one release where every environment renders it alike", () => {
        const fsPath = join(FIXTURES, "helmfile", "alike", "helmfile.yaml.gotmpl")
        const text =
            "environments:\n  dev: {}\n  prod: {}\n---\nreleases:\n  - name: app\n    chart: ../../charts/app\n"
        expect(readText(readHelmfile, fsPath, text).map((spec) => spec.id)).toEqual([
            `${fsPath}:5:app`
        ])
    })

    it("resolves a chart through repositories, oci: true and an oci:// URL", () => {
        const fsPath = join(FIXTURES, "helmfile", "remote", "helmfile.yaml")
        const text = [
            "repositories:",
            "  - name: bitnami",
            "    url: https://charts.bitnami.com/bitnami",
            "  - name: ghcr",
            "    url: ghcr.io/org/charts",
            "    oci: true",
            "releases:",
            "  - name: a",
            "    chart: bitnami/redis",
            "    version: 1.2.3",
            "  - name: b",
            "    chart: ghcr/app",
            "  - name: c",
            "    chart: oci://registry.example.com/team/web",
            "    version: 0.4.0",
            "  - name: d",
            "    chart: unknown/app",
            "  - name: e",
            "    chart: bitnami/redis",
            "    installed: false",
            ""
        ].join("\n")
        expect(readText(readHelmfile, fsPath, text).map((spec) => spec.chart)).toEqual([
            {
                kind: "repository",
                repoURL: "https://charts.bitnami.com/bitnami",
                chart: "redis",
                version: "1.2.3"
            },
            { kind: "repository", repoURL: "ghcr.io/org/charts", chart: "app", version: "" },
            {
                kind: "repository",
                repoURL: "registry.example.com/team",
                chart: "web",
                version: "0.4.0"
            },
            { kind: "unresolved", reason: "no repository unknown under repositories:" }
        ])
    })

    it("reads a local chart from a folder alone, as helmfile does", () => {
        const fsPath = join(FIXTURES, "helmfile", "remote", "helmfile.yaml")
        const text = [
            "releases:",
            "  - name: a",
            "    chart: ../values",
            "  - name: b",
            "    chart: ../helmfile.yaml",
            ""
        ].join("\n")
        expect(readText(readHelmfile, fsPath, text).map((spec) => spec.chart)).toEqual([
            { kind: "directory", dir: join(FIXTURES, "helmfile", "values") },
            {
                kind: "unresolved",
                reason: `the reader reads no chart from the file ${HELMFILE}`
            }
        ])
    })

    it("reads a plain number in a text field as written, as Helmfile decodes it", () => {
        const fsPath = join(FIXTURES, "helmfile", "remote", "helmfile.yaml")
        const text = [
            "repositories:",
            "  - name: example",
            "    url: https://charts.example.com",
            "releases:",
            "  - name: 0x1F",
            "    namespace: 010",
            "    chart: example/web",
            "    version: 1.10",
            ""
        ].join("\n")
        expect(only(readText(readHelmfile, fsPath, text))).toMatchObject({
            releaseName: "0x1F",
            namespace: "010",
            chart: { kind: "repository", chart: "web", version: "1.10" }
        })
    })

    it("reads a state file and its environment values as go-yaml v3 does", () => {
        const environment = {
            fsPath: join(FIXTURES, "helmfile", "conditions", "env.yaml"),
            text: "size: 1_000\nmode: 0777\n"
        }
        const text = [
            "environments:",
            "  default:",
            "    values:",
            "      - env.yaml",
            "---",
            "commonLabels: { tier: 0777 }",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    labels: { size: 1_000 }",
            "    values:",
            "      - hex: 0X1F",
            "        mode: 0777",
            "        size: 1_000",
            "        sidecar: on",
            "    valuesTemplate:",
            "      - environment: '{{ .Values.size }} {{ .Values.mode }}'",
            "        labels: '{{ .Release.Labels.size }} {{ .Release.Labels.tier }}'",
            "  - name: api",
            "    chart: ../../charts/dump",
            "    installed: off",
            "  - name: cache",
            "    chart: ../../charts/dump",
            "    installedTemplate: '\"no\"'",
            ""
        ].join("\n")
        const specs = readText(readHelmfile, HELMFILE_CONDITIONS, text, environment)
        expect(specs.map((spec) => spec.name)).toEqual(["web"])
        expect(specs[0]!.problems ?? []).toEqual([])
        expect(specs[0]!.layers.map((each) => (each.kind === "object" ? each.data : each))).toEqual(
            [
                { environment: "1000 511", labels: "1_000 0777" },
                { hex: 31, mode: 511, size: 1000, sidecar: "on" }
            ]
        )
    })

    it("leaves a layer or a chart unread where it holds an expression that fails or reads the machine", () => {
        const fsPath = join(FIXTURES, "helmfile", "templated", "helmfile.yaml.gotmpl")
        const text = [
            "releases:",
            '  - name: {{ requiredEnv "NAME" }}',
            "    chart: ../../charts/{{ .Values.chart }}",
            "    values:",
            '      - {{ env "VALUES_FILE" }}',
            '      - region: {{ exec "region" (list) }}',
            "      - zone: {{ if true }}a{{ end }}",
            ""
        ].join("\n")
        const spec = only(readText(readHelmfile, fsPath, text))
        expect(spec.name).toBe('{{ requiredEnv "NAME" }}')
        expect(spec.chart).toEqual({
            kind: "unresolved",
            reason: "the chart holds the template expression {{ .Values.chart }}, which fails, since nothing sets .Values.chart"
        })
        expect(spec.layers.map(problemOf)).toEqual([
            'the path holds the template expression {{ env "VALUES_FILE" }}, which reads the environment variable VALUES_FILE',
            'holds the template expression {{ exec "region" (list) }}, which runs the command region',
            "holds the template expression {{ if true }}, which the trace leaves out"
        ])
    })

    it("renders a state file with the values of values: and of the environment", () => {
        const spec = only(read(readHelmfile, HELMFILE_STATE))
        expect(spec).toMatchObject({ name: "web-eu", namespace: "web" })
        expect(layerLabels(spec)).toEqual([
            "object valuesTemplate[0]",
            "object values[0]",
            "inline release.yaml.gotmpl",
            "parameters set"
        ])
        const values = layer(spec, "values[0]")
        expect(values.kind === "object" && values.data).toMatchObject({
            replicas: 3,
            zone: "eu-1",
            flags: '{"debug":false,"tls":true}',
            hosts: '["example.com"]',
            team: "web",
            environmentTeam: "none",
            size: "small",
            debug: "plain",
            fromFile: "unset-default"
        })
        const release = layer(spec, "release.yaml.gotmpl")
        expect(release.kind === "inline" && release.text).toBe(
            'labels: \'{"chart":"dump","name":"web-eu","namespace":"web","owner":"web","tier":"frontend"}\'\nrelease: web-eu\nnamespace: web\n'
        )
    })

    it("places a key after a rendered expression where the state file holds it", () => {
        const fsPath = join(FIXTURES, "helmfile", "placed", "helmfile.yaml.gotmpl")
        const text = [
            "values:",
            "  - region: eu",
            "---",
            "releases:",
            "  - name: app",
            "    chart: ../../charts/app",
            "    values:",
            "      - { zone: {{ .Values.region | quote }}, tier: web }",
            ""
        ].join("\n")
        const values = layer(only(readText(readHelmfile, fsPath, text)), "values[0]")
        expect(values.kind === "object" && values.data).toEqual({ zone: "eu", tier: "web" })
        expect(siteOf(values, "tier")).toEqual({ line: 7, column: 46 })
    })

    it("takes the releases of the last part that lists any", () => {
        const fsPath = join(FIXTURES, "helmfile", "parts", "helmfile.yaml.gotmpl")
        const text = [
            "releases:",
            "  - name: first",
            "    chart: ../../charts/app",
            "---",
            "releases:",
            "  - name: second",
            "    chart: ../../charts/app",
            "---",
            "values:",
            "  - region: eu",
            ""
        ].join("\n")
        expect(readText(readHelmfile, fsPath, text).map((spec) => spec.name)).toEqual(["second"])
    })

    it("names why a state file expression stays unread", () => {
        const fsPath = join(FIXTURES, "helmfile", "unread", "helmfile.yaml.gotmpl")
        const environment: WorkspaceFile = {
            fsPath: join(FIXTURES, "helmfile", "unread", "environment.yaml.gotmpl"),
            text: 'region: {{ requiredEnv "REGION" }}\n'
        }
        const text = [
            "environments:",
            "  default:",
            "    values:",
            "      - environment.yaml.gotmpl",
            "---",
            "releases:",
            "  - name: app",
            "    chart: ../../charts/app",
            "    values:",
            "      - region: {{ .Values.region }}",
            "      - owner: {{ .Release.Name }}",
            ""
        ].join("\n")
        const spec = only(readText(readHelmfile, fsPath, text, environment))
        expect(spec.layers.map(problemOf)).toEqual([
            'holds the template expression {{ .Values.region }}, which reads .Values.region, while the values file environment.yaml.gotmpl holds the template expression {{ requiredEnv "REGION" }}, which reads the environment variable REGION',
            "holds the template expression {{ .Release.Name }}, which fails, since helmfile renders the state file before it reads a release"
        ])
    })

    it("renders set in a state file ending in .gotmpl and passes it as written otherwise", () => {
        const release = [
            "releases:",
            "  - name: app",
            "    chart: ../../charts/app",
            "    set:",
            "      - name: owner",
            '        value: "{{ .Environment.Name }}"',
            ""
        ].join("\n")
        const value = (name: string) => {
            const fsPath = join(FIXTURES, "helmfile", "set", name)
            const set = layer(only(readText(readHelmfile, fsPath, release)), "set")
            return set.kind === "parameters" ? set.parameters[0]!.value : undefined
        }
        expect(value("helmfile.yaml.gotmpl")).toBe("default")
        expect(value("helmfile.yaml")).toBe("{{ .Environment.Name }}")
    })

    it("reads the releases and environment values of each base before those of the part", () => {
        const [web, api] = read(readHelmfile, HELMFILE_BASES)
        const base = join(FIXTURES, "helmfile", "bases", "common", "web.yaml.gotmpl")
        expect(web).toMatchObject({
            id: `${base}:1:web:${HELMFILE_BASES}`,
            appFile: base,
            namespace: "team-a"
        })
        expect(api).toMatchObject({ appFile: HELMFILE_BASES })
        const release = layer(web!, "values/release.yaml.gotmpl")
        expect(release).toMatchObject({
            fsPath: join(FIXTURES, "helmfile", "bases", "values", "release.yaml.gotmpl"),
            text: "release: web\nregion: eu\ntier: frontend\nzone: eu-1\nowner: team-a\n"
        })
    })

    it("gives the release of a base one id per state file that names the base", () => {
        const dir = join(FIXTURES, "helmfile", "shared-base")
        const base: WorkspaceFile = {
            fsPath: join(dir, "web.yaml"),
            text: "releases:\n  - name: web\n    chart: ../../charts/app\n"
        }
        const dev = { fsPath: join(dir, "dev", "helmfile.yaml"), text: "bases:\n  - ../web.yaml\n" }
        const prod = {
            fsPath: join(dir, "prod", "helmfile.yaml"),
            text: "bases:\n  - ../web.yaml\n"
        }
        const context = contextWith(dev, prod, base)
        const ids = [dev, prod].flatMap((file) =>
            readHelmfile(file, context).map((spec) => spec.id)
        )
        expect(new Set(ids).size).toBe(2)
    })

    it("turns a release into one per environment that a base names", () => {
        const dir = join(FIXTURES, "helmfile", "environments-base")
        const base: WorkspaceFile = {
            fsPath: join(dir, "environments.yaml"),
            text: "environments:\n  dev:\n    values:\n      - region: eu\n  prod:\n    values:\n      - region: us\n"
        }
        const text =
            "bases:\n  - environments.yaml\n---\nreleases:\n  - name: web\n    namespace: {{ .Values.region }}\n    chart: ../../charts/app\n"
        const specs = readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), text, base)
        expect(specs.map((spec) => [spec.name, spec.namespace])).toEqual([
            ["web (dev)", "eu"],
            ["web (prod)", "us"]
        ])
    })

    it("merges the entries of one values list as mergo does in helmfile, where a null and a list replace the old value", () => {
        const dir = join(FIXTURES, "helmfile", "environments-base")
        const text = [
            "environments:",
            "  default:",
            "    values:",
            "      - { a: 1, b: { x: 1, y: 1 }, l: [a, b], keep: { x: 1 } }",
            "      - { a: null, b: { x: null }, l: [null, c], keep: {} }",
            "---",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/app",
            "    values:",
            "      - dump: {{ .Values | toJson }}",
            ""
        ].join("\n")
        const web = only(readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), text))
        const values = layer(web, "values[0]")
        expect(values.kind === "object" && values.data).toEqual({
            dump: { a: null, b: { x: null, y: 1 }, l: [null, "c"], keep: { x: 1 } }
        })
    })

    it("merges the top-level values of a later part over the earlier ones as mergo does in helmfile", () => {
        const dir = join(FIXTURES, "helmfile", "environments-base")
        const text = [
            "values:",
            "  - { a: 1, l: [a, b] }",
            "---",
            "values:",
            "  - { a: null, l: [null, c] }",
            "---",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/app",
            "    values:",
            "      - dump: {{ .Values | toJson }}",
            ""
        ].join("\n")
        const web = only(readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), text))
        const values = layer(web, "values[0]")
        expect(values.kind === "object" && values.data).toEqual({
            dump: { a: null, l: [null, "c"] }
        })
    })

    it("merges a list of environment values over the defaults item by item where it holds a null item, as helmfile v1 does", () => {
        const dir = join(FIXTURES, "helmfile", "environments-base")
        const text = [
            "values:",
            "  - l: [a, b]",
            "    m: [{ x: 1, y: 1 }, z]",
            "    whole: [a, b]",
            "environments:",
            "  default:",
            "    values:",
            "      - l: [null, c]",
            "        m: [{ x: 2 }, null]",
            "        whole: [c]",
            "---",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/app",
            "    values:",
            "      - dump: {{ .Values | toJson }}",
            ""
        ].join("\n")
        const web = only(readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), text))
        const values = layer(web, "values[0]")
        expect(values.kind === "object" && values.data).toEqual({
            dump: { l: ["a", "c"], m: [{ x: 2, y: 1 }, "z"], whole: ["c"] }
        })
    })

    it("merges a list of environment values over an earlier part item by item where it holds a null item", () => {
        const dir = join(FIXTURES, "helmfile", "environments-base")
        const text = [
            "environments:",
            "  default:",
            "    values:",
            "      - l: [a, b]",
            "---",
            "environments:",
            "  default:",
            "    values:",
            "      - l: [null, c, d]",
            "---",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/app",
            "    values:",
            "      - dump: {{ .Values | toJson }}",
            ""
        ].join("\n")
        const web = only(readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), text))
        const values = layer(web, "values[0]")
        expect(values.kind === "object" && values.data).toEqual({ dump: { l: ["a", "c", "d"] } })
    })

    it("runs a state file that a helmfiles: entry names with the values of the entry", () => {
        const web = only(read(readHelmfile, HELMFILE_NESTED_APPS))
        expect(web.name).toBe("web")
        const release = layer(web, "values.yaml.gotmpl")
        expect(release.kind === "inline" && release.text).toBe(
            "release: web\nregion: us\nzone: us-1\ntier: web\nowner: none\n"
        )
    })

    it("reads a file that a helmfiles: glob names and keeps the releases that its selectors pick", () => {
        expect(read(readHelmfile, HELMFILE_NESTED_WORKERS).map((spec) => spec.name)).toEqual([
            "worker"
        ])
    })

    it("keeps every release where the helmfiles: entry names an empty list of selectors", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = {
            fsPath: join(dir, "helmfile.yaml"),
            text: "helmfiles:\n  - path: web.yaml\n    selectors: []\n"
        }
        const text =
            "releases:\n  - name: web\n    chart: ../../charts/app\n  - name: api\n    chart: ../../charts/app\n"
        const specs = readText(readHelmfile, join(dir, "web.yaml"), text, caller)
        expect(specs.map((spec) => spec.name)).toEqual(["web", "api"])
    })

    it("skips a state file that lacks the environment of its caller", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = (values: string) => ({
            fsPath: join(dir, "helmfile.yaml"),
            text: `environments:\n  prod: {}\n---\nhelmfiles:\n  - path: web.yaml\n${values}`
        })
        const text = "releases:\n  - name: web\n    chart: ../../charts/app\n"
        const web = join(dir, "web.yaml")
        expect(readText(readHelmfile, web, text, caller(""))).toEqual([])
        const withValues = caller("    values:\n      - region: us\n")
        expect(readText(readHelmfile, web, text, withValues).map((spec) => spec.name)).toEqual([
            "web"
        ])
        const declared = `environments:\n  dev: {}\n---\n${text}`
        expect(readText(readHelmfile, web, declared, withValues)).toEqual([])
    })

    it("names the calling state file where two callers run a state file apart", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const callers = ["eu", "us"].map((region) => ({
            fsPath: join(dir, region, "helmfile.yaml"),
            text: `helmfiles:\n  - path: ../web/helmfile.yaml.gotmpl\n    values:\n      - region: ${region}\n`
        }))
        const fsPath = join(dir, "web", "helmfile.yaml.gotmpl")
        const text =
            "releases:\n  - name: web\n    namespace: {{ .Values.region }}\n    chart: ../../../charts/app\n"
        const specs = readText(readHelmfile, fsPath, text, ...callers)
        expect(specs.map((spec) => [spec.name, spec.namespace])).toEqual([
            ["web (default, eu/helmfile.yaml)", "eu"],
            ["web (default, us/helmfile.yaml)", "us"]
        ])
        expect(new Set(specs.map((spec) => spec.id)).size).toBe(2)
        const alike = readText(
            readHelmfile,
            fsPath,
            text.replace("{{ .Values.region }}", "web"),
            ...callers
        )
        expect(alike.map((spec) => spec.name)).toEqual(["web"])
    })

    it("takes what inherits: names from the caller, its own keys winning", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = {
            fsPath: join(dir, "helmfile.yaml"),
            text: [
                "repositories:",
                "  - { name: example, url: https://charts.example.com }",
                "  - { name: other, url: https://other.example.com }",
                "helmDefaults: { kubeContext: staging }",
                "commonLabels: { team: web, tier: front }",
                "templates:",
                "  base:",
                "    valuesTemplate:",
                "      - context: '{{ .Release.KubeContext }}'",
                "        team: '{{ .Release.Labels.team }}'",
                "        tier: '{{ .Release.Labels.tier }}'",
                "  own: { values: [{ from: caller }] }",
                "helmfiles:",
                "  - path: web.yaml",
                "    inherits: [repositories, helmDefaults, commonLabels, templates]"
            ].join("\n")
        }
        const text = [
            "repositories:",
            "  - { name: other, url: https://own.example.com }",
            "commonLabels: { tier: back }",
            "templates:",
            "  own: { values: [{ from: callee }] }",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    inherit: [{ template: base }, { template: own }]",
            "  - { name: api, chart: example/app }",
            "  - { name: jobs, chart: other/app }"
        ].join("\n")
        const specs = readText(readHelmfile, join(dir, "web.yaml"), text, caller)
        expect(specs.flatMap((spec) => spec.problems ?? [])).toEqual([])
        expect(specs[0]!.layers).toMatchObject([
            { data: { context: "staging", team: "web", tier: "back" } },
            { data: { from: "callee" } }
        ])
        expect(specs.slice(1).map((spec) => spec.chart)).toMatchObject([
            { repoURL: "https://charts.example.com" },
            { repoURL: "https://own.example.com" }
        ])
    })

    it("loads a state file that inherits the environments on top of those of the caller", () => {
        const data = (name: string) =>
            read(readHelmfile, join(HELMFILE_INHERITS, name)).map((spec) => [
                spec.id.split(":").pop(),
                spec.layers[0]?.kind === "object" ? spec.layers[0].data : spec.layers[0]?.kind,
                spec.problems ?? []
            ])
        expect(data("web.yaml.gotmpl")).toEqual([
            ["default", { region: "eu", size: 3, top: "caller", own: "web", context: "own" }, []],
            [
                "prod",
                { region: "us", size: 3, top: "caller", own: "web", context: "prod-cluster" },
                []
            ]
        ])
        expect(data("jobs.yaml.gotmpl")).toEqual([
            ["default", { region: "eu", top: "caller" }, []],
            ["prod", { region: "us", top: "caller" }, []]
        ])
    })

    it("leaves out an inherited template that holds an expression of the caller", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = {
            fsPath: join(dir, "helmfile.yaml.gotmpl"),
            text: [
                "templates:",
                "  base:",
                '    namespace: {{ requiredEnv "NAMESPACE" }}',
                "helmfiles:",
                "  - path: web.yaml",
                "    inherits: [templates]"
            ].join("\n")
        }
        const text = [
            "releases:",
            "  - { name: web, chart: ../../charts/dump, inherit: [{ template: base }] }",
            "  - { name: api, chart: ../../charts/dump }"
        ].join("\n")
        const specs = readText(readHelmfile, join(dir, "web.yaml"), text, caller)
        expect(specs.map((spec) => spec.problems ?? [])).toEqual([
            [
                "the reader leaves out the template base of helmfile.yaml.gotmpl, which holds a template expression"
            ],
            []
        ])
    })

    it("leaves a chart unresolved whose repository URL holds an expression", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const repositories = [
            "repositories:",
            '  - { name: example, url: {{ requiredEnv "REPO" }} }'
        ]
        const releases = [
            "releases:",
            '  - { name: {{ requiredEnv "NAME" }}, chart: example/app }'
        ].join("\n")
        const reason =
            'the URL of the repository example holds the template expression {{ requiredEnv "REPO" }}, which reads the environment variable REPO'
        const own = [...repositories, "---", releases].join("\n")
        expect(only(readText(readHelmfile, join(dir, "helmfile.yaml.gotmpl"), own)).chart).toEqual({
            kind: "unresolved",
            reason
        })
        const caller = {
            fsPath: join(dir, "helmfile.yaml.gotmpl"),
            text: [
                ...repositories,
                "helmfiles:",
                "  - { path: web.yaml.gotmpl, inherits: [repositories] }"
            ].join("\n")
        }
        const inherited = readText(readHelmfile, join(dir, "web.yaml.gotmpl"), releases, caller)
        expect(only(inherited).chart).toEqual({ kind: "unresolved", reason })
    })

    it("notes a key under inherits: that helmfile refuses", () => {
        const text = "helmfiles:\n  - path: apps/helmfile.yaml.gotmpl\n    inherits: [repos]\n"
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            {
                line: 2,
                message:
                    "helmfile refuses repos under inherits:, which takes repositories, helmDefaults, commonLabels, apiVersions, kubeVersion, templates, environments"
            }
        ])
    })

    it("names a base that helmfile cannot read", () => {
        const dir = join(FIXTURES, "helmfile", "nested")
        const base: WorkspaceFile = {
            fsPath: join(dir, "base.yaml.gotmpl"),
            text: "bases:\n  - other.yaml\n---\nreleases:\n  - name: web\n    namespace: {{ .Values.region }}\n    chart: ../../charts/app\n"
        }
        const text = "bases:\n  - base.yaml.gotmpl\n  - absent.yaml\n"
        const spec = only(readText(readHelmfile, join(dir, "helmfile.yaml"), text, base))
        expect(spec.problems).toEqual([
            "helmfile refuses the base other.yaml inside a base",
            "the base absent.yaml does not exist"
        ])
        expect(spec.namespace).toBe("{{ .Values.region }}")
    })

    /** The notes that reading `text` leaves, by line and message. */
    function helmfileNotes(name: string, text: string): { line: number; message: string }[] {
        const notes: SourceNote[] = []
        const file = { fsPath: join(FIXTURES, "helmfile", "nested", name), text }
        readHelmfile(file, { ...contextWith(file), notes })
        return notes.map(({ start, message }) => ({ line: start.line, message }))
    }

    it("notes a releases entry that holds no map and keeps the others", () => {
        const notes: SourceNote[] = []
        const fsPath = join(FIXTURES, "helmfile", "nested", "helmfile.yaml")
        const file = {
            fsPath,
            text: "releases:\n  - name: web\n    chart: ../../charts/app\n  - api\n"
        }
        const web = only(readHelmfile(file, { ...contextWith(file), notes }))
        expect(web.name).toBe("web")
        expect(notes).toEqual([
            {
                fsPath,
                start: { line: 3, column: 4 },
                end: { line: 3, column: 7 },
                message: "releases entry 1 holds no map of release fields"
            }
        ])
    })

    it("notes a releases that holds a map in place of a list", () => {
        const text = "releases:\n  web:\n    chart: ../../charts/app\n"
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            { line: 1, message: "releases holds no list of releases" }
        ])
    })

    it.each([
        ["helmfile.yaml", "releases:\n  - name: web\n     chart: ../../charts/app\n"],
        [
            "helmfile.yaml.gotmpl",
            "environments:\n  default: {}\n  production: {}\n---\nreleases:\n  - name: {{ .Environment.Name }}-web\n    namespace: {{ .Environment.Name }}\n     chart: ../../charts/app\n"
        ]
    ])("logs a YAML error of %s once at its line in the file, without a note", (name, text) => {
        const notes: SourceNote[] = []
        const logs: SourceNote[] = []
        const file = { fsPath: join(FIXTURES, "helmfile", "nested", name), text }
        readHelmfile(file, { ...contextWith(file), notes, logs })
        expect(notes).toEqual([])
        // The yaml package places "Nested mappings are not allowed" on the key above the misindented one.
        const line = text.split("\n").findIndex((each) => each.includes("chart:")) - 1
        expect(logs.map(({ start, message }) => ({ line: start.line, message }))).toEqual([
            {
                line,
                message: expect.stringMatching(/^the Helmfile state file holds a YAML error: /)
            }
        ])
    })

    it("notes a missing base once at its entry where the state file yields no release", () => {
        const text = "environments:\n  default: {}\n  prod: {}\n---\nbases:\n  - absent.yaml\n"
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            { line: 5, message: "the base absent.yaml does not exist" }
        ])
    })

    it("notes a base that a template names at the line of its entry", () => {
        const text =
            "environments:\n  default: {}\n  prod: {}\n---\nbases:\n  - {{ .Environment.Name }}.yaml\n"
        expect(helmfileNotes("helmfile.yaml.gotmpl", text)).toEqual([
            { line: 5, message: "the base default.yaml does not exist" },
            { line: 5, message: "the base prod.yaml does not exist" }
        ])
    })

    it("notes a helmfiles: selector that helmfile refuses and skips its entry", () => {
        const text =
            "helmfiles:\n  - path: apps/helmfile.yaml.gotmpl\n    selectors:\n      - tier = worker\n"
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            {
                line: 3,
                message:
                    "helmfile refuses the selector label tier = worker without the form key=value or key!=value"
            }
        ])
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = {
            fsPath: join(dir, "helmfile.yaml"),
            text: text.replace("apps/helmfile.yaml.gotmpl", "web.yaml")
        }
        const callee =
            "releases:\n  - name: web\n    chart: ../../charts/app\n    labels:\n      tier: worker\n"
        expect(readText(readHelmfile, join(dir, "web.yaml"), callee, caller)).toEqual([])
    })

    it("notes a helmfiles: path that matches no file or folder", () => {
        const text =
            "helmfiles:\n  - path: missing/*.yaml\n  - apps/helmfile.yaml.gotmpl\n  - workers\n"
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            { line: 1, message: "no matches for path: missing/*.yaml" }
        ])
        const notes: SourceNote[] = []
        const file = { fsPath: join(FIXTURES, "helmfile", "nested", "helmfile.yaml"), text }
        const unsaved = {
            fsPath: join(FIXTURES, "helmfile", "nested", "missing", "web.yaml"),
            text: ""
        }
        readHelmfile(file, { ...contextWith(file, unsaved), notes })
        expect(notes).toEqual([])
    })

    it("notes selectorsInherited: true beside selectors of a helmfiles: entry", () => {
        const text = [
            "helmfiles:",
            "  - path: apps/helmfile.yaml.gotmpl",
            "    selectorsInherited: true",
            "    selectors:",
            "      - tier=worker",
            ""
        ].join("\n")
        expect(helmfileNotes("helmfile.yaml", text)).toEqual([
            {
                line: 2,
                message: "helmfile refuses selectorsInherited: true beside selectors of the entry"
            }
        ])
    })

    it("reads the templates that a release inherits or merges through <<", () => {
        const [web, api, worker] = read(readHelmfile, HELMFILE_TEMPLATES)
        const base = join(FIXTURES, "helmfile", "templates", "common", "templates.yaml")
        expect(web).toMatchObject({ namespace: "apps", chart: { kind: "directory" } })
        expect(layerLabels(web!)).toEqual(["file values/team.yaml", "file values/web.yaml"])
        expect(api).toMatchObject({ namespace: "backend" })
        expect(layerLabels(api!)).toEqual([
            "file values/team.yaml",
            "file values/service.yaml",
            "file values/api.yaml",
            "parameters set"
        ])
        expect(layer(api!, "set")).toMatchObject({
            fsPath: base,
            parameters: [{ name: "replicas", value: "2" }]
        })
        expect(layerLabels(worker!)).toEqual(["file values/team.yaml", "parameters set"])
    })

    it("reads globs and valuesPathPrefix in values paths", () => {
        const [web, api] = read(readHelmfile, HELMFILE_GLOBS)
        const values = join(FIXTURES, "helmfile", "globs", "config", "values")
        expect(layerLabels(web!)).toEqual(["file config/values/a*.yaml", "object values[2]"])
        expect(web!.layers[0]).toMatchObject({ fsPath: join(values, "a.yaml") })
        expect(web!.layers[1]).toMatchObject({ data: { region: "eu", zone: "eu-1" } })
        expect(layerLabels(api!)).toEqual(["file config/values/b.yaml", "object values[1]"])
        expect(api!.layers[0]).toMatchObject({
            fsPath: join(values, "b.yaml"),
            raw: "values/b.yaml"
        })
    })

    it("resolves aliases and merge keys inside the values of a state file", () => {
        const text = [
            "values:",
            "  - common: &common",
            "      enabled: true",
            "      size: 2",
            "    web: *common",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    condition: web.enabled",
            "    values:",
            "      - shared: *common",
            "        <<: *common",
            "        extra: 1",
            "    valuesTemplate:",
            "      - size: '{{ .Values.web.size }}'"
        ].join("\n")
        const [web] = readText(readHelmfile, HELMFILE_CONDITIONS, text)
        expect(web!.problems ?? []).toEqual([])
        expect(web!.layers).toMatchObject([
            { data: { size: "2" } },
            { data: { shared: { enabled: true, size: 2 }, extra: 1, enabled: true, size: 2 } }
        ])
    })

    it("resolves merge keys and aliases in the environments and defaults of a state file", () => {
        const text = [
            "environments:",
            "  base: &base",
            "    values:",
            "      - size: 2",
            "  default:",
            "    <<: *base",
            "---",
            "helmDefaults: { <<: { kubeContext: staging } }",
            "commonLabels: { <<: { team: web } }",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    valuesTemplate:",
            "      - size: '{{ .Values.size }}'",
            "        context: '{{ .Release.KubeContext }}'",
            "        team: '{{ .Release.Labels.team }}'"
        ].join("\n")
        const [web] = readText(readHelmfile, HELMFILE_CONDITIONS, text)
        expect(web!.problems ?? []).toEqual([])
        expect(web!.layers).toMatchObject([
            { data: { size: "2", context: "staging", team: "web" } }
        ])
    })

    it("names a values glob that matches more than one file", () => {
        const text = [
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    values:",
            "      - config/values/*.yaml"
        ].join("\n")
        const [web] = readText(readHelmfile, HELMFILE_GLOBS, text)
        expect(web!.layers).toMatchObject([
            { fsPath: undefined, problem: "helmfile refuses a glob that matches 2 files" }
        ])
    })

    it("keeps the kube context of the environment from the first part that sets one", () => {
        const text = [
            "environments: { default: { kubeContext: first } }",
            "---",
            "environments: { default: { kubeContext: second } }",
            "---",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    valuesTemplate:",
            "      - context: '{{ .Environment.KubeContext }}'"
        ].join("\n")
        const [web] = readText(readHelmfile, HELMFILE_CONDITIONS, text)
        expect(web!.layers).toMatchObject([{ data: { context: "first" } }])
    })

    it("fills .Release.KubeContext from helmDefaults where the release sets none", () => {
        const text = [
            "helmDefaults:",
            "  kubeContext: staging",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    valuesTemplate:",
            "      - context: '{{ .Release.KubeContext }}'",
            "  - name: api",
            "    chart: ../../charts/dump",
            "    kubeContext: production",
            "    valuesTemplate:",
            "      - context: '{{ .Release.KubeContext }}'"
        ].join("\n")
        const specs = readText(readHelmfile, HELMFILE_CONDITIONS, text)
        expect(specs.map((spec) => spec.layers[0])).toMatchObject([
            { data: { context: "staging" } },
            { data: { context: "production" } }
        ])
    })

    it("names the environment variable of each entry of the legacy env field", () => {
        const text = [
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    set:",
            "      - { name: replicas, value: 2 }",
            "    env:",
            "      - { name: image.tag, value: IMAGE_TAG }",
            "    setString:",
            "      - { name: owner, value: team }"
        ].join("\n")
        const [web] = readText(readHelmfile, HELMFILE_GLOBS, text)
        expect(web!.layers).toMatchObject([
            { label: "set" },
            {
                label: "image.tag",
                fsPath: undefined,
                problem:
                    "helmfile sets it from the environment variable IMAGE_TAG, which the trace leaves out"
            },
            { label: "setString" }
        ])
    })

    it("leaves out a release whose condition or installedTemplate turns it off", () => {
        const names = read(readHelmfile, HELMFILE_CONDITIONS).map((spec) => spec.name)
        expect(names).toEqual(["web", "cache"])
    })

    it("keeps a release whose condition reads values that the reader leaves unread", () => {
        const text = [
            "values:",
            "  - web: { enabled: false }",
            "  - https://example.com/values.yaml",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    condition: web.enabled",
            "  - name: api",
            "    chart: ../../charts/dump",
            "    condition: 'false'"
        ].join("\n")
        const specs = readText(readHelmfile, HELMFILE_CONDITIONS, text)
        expect(specs.map((spec) => spec.name)).toEqual(["web"])
        expect(specs[0]!.problems).toContain(
            "the condition web.enabled stays unread, since the reader leaves the values file https://example.com/values.yaml unread"
        )
    })

    it("names a values file of the state that leads to a folder", () => {
        const text = (path: string) =>
            `values:\n  - ${path}\nreleases:\n  - name: web\n    chart: ../../charts/dump\n    condition: web.enabled\n`
        const [plain] = readText(readHelmfile, HELMFILE_CONDITIONS, text("../nested/workers"))
        expect(plain!.problems).toContain(
            "the condition web.enabled stays unread, since the values file ../nested/workers leads to a folder"
        )
        const [glob] = readText(readHelmfile, HELMFILE_CONDITIONS, text("../nested/work*"))
        expect(glob!.problems).toContain(
            "the condition web.enabled stays unread, since the values file ../nested/work* matches the folder ../nested/workers"
        )
    })

    it("reads a values glob that matches a file the editor holds unsaved", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const unsaved = { fsPath: join(dir, "unsaved", "web.yaml"), text: "replicas: 2\n" }
        const text =
            "releases:\n  - name: web\n    chart: ../../charts/app\n    values:\n      - unsaved/*.yaml\n"
        const spec = only(readText(readHelmfile, join(dir, "helmfile.yaml"), text, unsaved))
        expect(spec.layers[0]).toMatchObject({ fsPath: unsaved.fsPath })
    })

    it("names a condition that helmfile refuses", () => {
        const fsPath = join(FIXTURES, "helmfile", "conditions", "helmfile.yaml")
        const text = [
            "values:",
            "  - web: { enabled: true }",
            "releases:",
            "  - name: web",
            "    chart: ../../charts/dump",
            "    condition: web.on",
            "  - name: api",
            "    chart: ../../charts/dump",
            "    condition: api.enabled",
            "  - name: worker",
            "    chart: ../../charts/dump",
            "    installedTemplate: maybe"
        ].join("\n")
        expect(readText(readHelmfile, fsPath, text).map((spec) => spec.problems)).toEqual([
            ["helmfile refuses the condition web.on, which must end in .enabled"],
            ["helmfile refuses the condition api.enabled, since the values lack api"],
            ["helmfile refuses installedTemplate, which renders as maybe in place of true or false"]
        ])
    })

    it("names a template that a release cannot inherit", () => {
        const fsPath = join(FIXTURES, "helmfile", "templates", "helmfile.yaml")
        const text = [
            "templates:",
            "  loop:",
            "    inherit: [{ template: loop }]",
            "  web:",
            "    chart: ../../charts/dump",
            "releases:",
            "  - name: web",
            "    inherit:",
            "      - template: absent",
            "      - template: loop",
            "      - template: web",
            "        except: [chart]"
        ].join("\n")
        expect(only(readText(readHelmfile, fsPath, text)).problems).toEqual([
            "helmfile refuses to inherit the template absent, which templates: lacks",
            "helmfile refuses to inherit loop -> loop in a cycle",
            "helmfile refuses chart under except: of the template web"
        ])
    })

    it("renders the release fields in valuesTemplate and setTemplate", () => {
        const fsPath = join(FIXTURES, "helmfile", "fields", "helmfile.yaml")
        const text = [
            "releases:",
            "  - name: app",
            "    namespace: team",
            "    chart: ../../charts/app",
            "    valuesTemplate:",
            '      - podAnnotations: { owner: "{{ .Release.Namespace }}" }',
            "    values:",
            '      - podAnnotations: { name: "{{ .Release.Name }}" }',
            "    setTemplate:",
            "      - name: image.tag",
            '        value: "{{ .Release.Name }}"',
            "    secrets:",
            "      - secrets.yaml",
            ""
        ].join("\n")
        const spec = only(readText(readHelmfile, fsPath, text))
        expect(layerLabels(spec)).toEqual([
            "object valuesTemplate[0]",
            "object values[0]",
            "file secrets.yaml",
            "parameters set"
        ])
        const [template, values, secrets, set] = spec.layers
        expect(template!.kind === "object" && template!.data).toEqual({
            podAnnotations: { owner: "team" }
        })
        expect(values!.kind === "object" && values!.data).toEqual({
            podAnnotations: { name: "{{ .Release.Name }}" }
        })
        expect(problemOf(secrets!)).toBe("helm-secrets decrypts it, which the trace leaves out")
        expect(set!.kind === "parameters" && set!.parameters).toEqual([
            { name: "image.tag", value: "app", forceString: false, syntax: "verbatim" }
        ])
    })

    it("reads a file in helmfile.d and leaves other files alone", () => {
        const text = "releases:\n  - name: app\n    chart: ../../charts/app\n"
        const inD = join(FIXTURES, "helmfile", "helmfile.d", "10-app.yaml")
        expect(readText(readHelmfile, inD, text)).toHaveLength(1)
        expect(readText(readHelmfile, join(FIXTURES, "helmfile", "app.yaml"), text)).toEqual([])
        const gotmpl = join(FIXTURES, "helmfile", "helmfile.d", "values.gotmpl")
        expect(readText(readHelmfile, gotmpl, text)).toEqual([])
    })

    it("reads the state files of a folder that a helmfiles: glob matches", () => {
        const dir = join(FIXTURES, "helmfile", "callers")
        const caller = { fsPath: join(dir, "helmfile.yaml"), text: "helmfiles:\n  - path: work*\n" }
        const text = "releases:\n  - name: queue\n    chart: ../../../charts/app\n"
        const specs = readText(readHelmfile, join(dir, "workers", "queue.yaml"), text, caller)
        expect(specs.map((spec) => spec.name)).toEqual(["queue"])
        expect(readText(readHelmfile, join(dir, "workers", "values.gotmpl"), text, caller)).toEqual(
            []
        )
    })
})

describe("readFluxHelmReleases", () => {
    it("keeps silent about a kustomize patch of a HelmRelease that carries its metadata alone", () => {
        const text = [
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata:",
            "  name: web",
            "  labels:",
            "    team: web",
            ""
        ].join("\n")
        const notes: SourceNote[] = []
        const file = { fsPath: join(FIXTURES, "flux", "patch.yaml"), text }
        expect(readFluxHelmReleases(file, { ...contextWith(file), notes })).toEqual([])
        expect(notes).toEqual([])
    })

    it("keeps silent about a HelmRelease whose name holds a template action", () => {
        const text = [
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata:",
            "  name: {{ .Release.Name }}",
            "spec:",
            "  chart: { spec: { chart: web, sourceRef: { kind: HelmRepository, name: charts } } }",
            ""
        ].join("\n")
        const notes: SourceNote[] = []
        const file = { fsPath: join(FIXTURES, "flux", "templated.yaml"), text }
        expect(readFluxHelmReleases(file, { ...contextWith(file), notes })).toEqual([])
        expect(notes).toEqual([])
    })

    it("notes a HelmRelease with a spec but without metadata.name at its kind", () => {
        const text = [
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata:",
            "  namespace: apps",
            "spec:",
            "  chart: { spec: { chart: web, sourceRef: { kind: HelmRepository, name: charts } } }",
            ""
        ].join("\n")
        const notes: SourceNote[] = []
        const fsPath = join(FIXTURES, "flux", "nameless.yaml")
        const file = { fsPath, text }
        expect(readFluxHelmReleases(file, { ...contextWith(file), notes })).toEqual([])
        expect(notes).toEqual([
            {
                fsPath,
                start: { line: 1, column: 6 },
                end: { line: 1, column: 17 },
                message: "the HelmRelease sets no metadata.name"
            }
        ])
    })

    it("logs a HelmRelease with a YAML error at the error, without a note, and keeps silent about another broken document", () => {
        const text = [
            "apiVersion: v1",
            "kind: ConfigMap",
            "data: [a",
            "---",
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata:",
            "  name: web",
            "spec:",
            "  values:",
            "    replicas: 1",
            "     image: web",
            ""
        ].join("\n")
        const notes: SourceNote[] = []
        const logs: SourceNote[] = []
        const fsPath = join(FIXTURES, "flux", "broken.yaml")
        const file = { fsPath, text }
        expect(readFluxHelmReleases(file, { ...contextWith(file), notes, logs })).toEqual([])
        expect(notes).toEqual([])
        expect(logs.map(({ start, message }) => ({ line: start.line, message }))).toEqual([
            {
                line: 10,
                message:
                    "the HelmRelease holds a YAML error: Nested mappings are not allowed in compact mappings"
            }
        ])
    })

    it("resolves aliases and << keys in spec.values and keeps a plain off a string, as kustomize-controller does", () => {
        const file: WorkspaceFile = {
            fsPath: join(FIXTURES, "flux", "anchors.yaml"),
            text: [
                "apiVersion: helm.toolkit.fluxcd.io/v2",
                "kind: HelmRelease",
                "metadata:",
                "  name: web",
                "spec:",
                "  chart:",
                "    spec:",
                "      chart: ./charts/app",
                "      sourceRef: { kind: GitRepository, name: fixtures, namespace: flux-system }",
                "  values:",
                "    base: &base",
                "      replicas: 2",
                "      sidecar: off",
                "    web:",
                "      <<: *base",
                "      replicas: 3",
                "    api: *base",
                ""
            ].join("\n")
        }
        const [spec] = readFluxHelmReleases(file, contextWith(file))
        expect(layer(spec!, "spec.values")).toMatchObject({
            data: {
                base: { replicas: 2, sidecar: "off" },
                web: { replicas: 3, sidecar: "off" },
                api: { replicas: 2, sidecar: "off" }
            }
        })
    })

    it("reads spec.values as kustomize-controller builds it and a valuesFrom text as helm reads it", async () => {
        const chart = mkdtempSync(join(tmpdir(), "flux-dialect-test-"))
        try {
            writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
            writeFileSync(join(chart, "values.yaml"), "")
            const configMap: WorkspaceFile = {
                fsPath: join(FIXTURES, "flux", "dialect", "configmap.yaml"),
                text: [
                    "apiVersion: v1",
                    "kind: ConfigMap",
                    "metadata: { name: shared }",
                    "data:",
                    "  values.yaml: |",
                    "    shared: on",
                    "    sharedCount: 1_000",
                    ""
                ].join("\n")
            }
            const text = [
                "apiVersion: helm.toolkit.fluxcd.io/v2",
                "kind: HelmRelease",
                "metadata: { name: web }",
                "spec:",
                "  valuesFrom:",
                "    - { kind: ConfigMap, name: shared }",
                "  values:",
                "    flag: on",
                "    inline: { flag: off }",
                "    count: 1_000",
                "    mode: 0777",
                "    base: &base { p: 1, q: 1 }",
                "    merged:",
                "      p: 0",
                "      <<: *base",
                ""
            ].join("\n")
            const fsPath = join(FIXTURES, "flux", "dialect", "release.yaml")
            const spec = only(readText(readFluxHelmReleases, fsPath, text, configMap))
            const release = await loadRelease(
                { ...spec, chart: { kind: "directory", dir: chart } },
                join(chart, ".cache"),
                "helm"
            )
            // `kustomize build` writes these values as `"on"`, 1000, 511 and `p: 0` for kustomize-controller.
            expect(release.trace.final).toEqual({
                shared: true,
                sharedCount: 1000,
                flag: "on",
                inline: { flag: "off" },
                count: 1000,
                mode: 511,
                base: { p: 1, q: 1 },
                merged: { p: 0, q: 1 }
            })
            if (hasHelm) {
                const { ours, helm } = oursAndHelms(release)
                expect(ours).toEqual(helm)
            }
        } finally {
            rmSync(chart, { recursive: true, force: true })
        }
    })

    it("reads a ConfigMap of valuesFrom as kustomize-controller builds it, where a written key wins over a << key", () => {
        const configMap: WorkspaceFile = {
            fsPath: join(FIXTURES, "flux", "dialect", "merged.yaml"),
            text: [
                "apiVersion: v1",
                "kind: ConfigMap",
                "metadata: { name: merged }",
                "x-base: &base",
                "  values.yaml: 'from: base'",
                "  extra.yaml: 'extra: 1'",
                "data:",
                "  values.yaml: 'from: own'",
                "  <<: *base",
                ""
            ].join("\n")
        }
        const text = [
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata: { name: web }",
            "spec:",
            "  chart:",
            "    spec:",
            "      chart: ./charts/app",
            "      sourceRef: { kind: GitRepository, name: fixtures, namespace: flux-system }",
            "  valuesFrom:",
            "    - { kind: ConfigMap, name: merged }",
            "    - { kind: ConfigMap, name: merged, valuesKey: extra.yaml }",
            ""
        ].join("\n")
        const fsPath = join(FIXTURES, "flux", "dialect", "release.yaml")
        const spec = only(readText(readFluxHelmReleases, fsPath, text, configMap))
        // `kustomize build` writes `values.yaml: from: own` for kustomize-controller.
        expect(layer(spec, "ConfigMap merged values.yaml")).toMatchObject({ text: "from: own" })
        expect(layer(spec, "ConfigMap merged extra.yaml")).toMatchObject({ text: "extra: 1" })
    })

    it("passes valuesFiles, valuesFrom, spec.values, then the targetPath values", () => {
        const spec = only(read(readFluxHelmReleases, FLUX_RELEASE))
        expect(layerLabels(spec)).toEqual([
            "file charts/app/values.yaml",
            "file charts/app/values-base.yaml",
            "inline ConfigMap web-values values.yaml",
            "file ConfigMap web-env env.yaml",
            "object spec.values",
            "parameters valuesFrom targetPath"
        ])
        expect(spec).toMatchObject({
            id: `${FLUX_RELEASE}:3:web`,
            name: "web",
            origin: "Flux HelmRelease",
            appLine: 3,
            releaseName: "web-web",
            namespace: "web",
            chart: { kind: "directory", dir: join(FIXTURES, "charts", "app") }
        })
    })

    it("maps a ConfigMap block, a generator file and a Secret key to their sources", () => {
        const spec = only(read(readFluxHelmReleases, FLUX_RELEASE))
        const configMap = layer(spec, "ConfigMap web-values values.yaml")
        expect(configMap).toMatchObject({
            fsPath: join(FIXTURES, "flux", "configmap.yaml"),
            offset: { lineDelta: 8, columnDelta: 4 }
        })
        expect(layer(spec, "ConfigMap web-env env.yaml")).toMatchObject({
            fsPath: join(FIXTURES, "flux", "values", "env.yaml")
        })
        const targetPaths = layer(spec, "valuesFrom targetPath")
        expect(targetPaths.kind === "parameters" && targetPaths.parameters).toEqual([
            { name: "image.tag", value: "4.2", forceString: false, syntax: "raw" },
            { name: "cache.ttl", value: "300", forceString: false, syntax: "raw" }
        ])
        expect(siteOf(targetPaths, "cache", "ttl")).toEqual({ line: 28, column: 18 })
        expect(siteOf(layer(spec, "spec.values"), "image", "tag")).toEqual({ line: 35, column: 6 })
    })

    it("resolves a HelmRepository, an OCI HelmRepository and a chartRef to an OCIRepository", () => {
        const fsPath = join(FIXTURES, "flux", "remote", "releases.yaml")
        const sources: WorkspaceFile = {
            fsPath: join(FIXTURES, "flux", "remote", "sources.yaml"),
            text: [
                "apiVersion: source.toolkit.fluxcd.io/v1",
                "kind: HelmRepository",
                "metadata: { name: bitnami, namespace: flux-system }",
                "spec: { url: https://charts.bitnami.com/bitnami }",
                "---",
                "apiVersion: source.toolkit.fluxcd.io/v1",
                "kind: HelmRepository",
                "metadata: { name: ghcr, namespace: flux-system }",
                "spec: { type: oci, url: oci://ghcr.io/org/charts }",
                "---",
                "apiVersion: source.toolkit.fluxcd.io/v1beta2",
                "kind: OCIRepository",
                "metadata: { name: podinfo, namespace: apps }",
                "spec: { url: oci://ghcr.io/stefanprodan/charts/podinfo, ref: { tag: 6.5.0 } }",
                ""
            ].join("\n")
        }
        const release = (name: string, apiVersion: string, chart: string) =>
            `apiVersion: ${apiVersion}\nkind: HelmRelease\nmetadata: { name: ${name}, namespace: apps }\nspec:\n${chart}`
        const text = [
            release(
                "redis",
                "helm.toolkit.fluxcd.io/v2beta1",
                "  chart:\n    spec:\n      chart: redis\n      version: 1.2.3\n      sourceRef: { kind: HelmRepository, name: bitnami, namespace: flux-system }\n      valuesFiles: [values-prod.yaml]\n"
            ),
            release(
                "app",
                "helm.toolkit.fluxcd.io/v2beta2",
                "  chart:\n    spec:\n      chart: app\n      version: '*'\n      sourceRef: { kind: HelmRepository, name: ghcr, namespace: flux-system }\n"
            ),
            release(
                "podinfo",
                "helm.toolkit.fluxcd.io/v2",
                "  chartRef: { kind: OCIRepository, name: podinfo }\n"
            ),
            release(
                "lost",
                "helm.toolkit.fluxcd.io/v2",
                "  chartRef: { kind: OCIRepository, name: lost }\n"
            )
        ].join("---\n")
        const specs = readText(readFluxHelmReleases, fsPath, text, sources)
        expect(specs.map((spec) => spec.chart)).toEqual([
            {
                kind: "repository",
                repoURL: "https://charts.bitnami.com/bitnami",
                chart: "redis",
                version: "1.2.3"
            },
            { kind: "repository", repoURL: "ghcr.io/org/charts", chart: "app", version: "" },
            {
                kind: "repository",
                repoURL: "ghcr.io/stefanprodan/charts",
                chart: "podinfo",
                version: "6.5.0"
            },
            { kind: "unresolved", reason: "no OCIRepository lost in the workspace" }
        ])
        expect(specs[0]!.layers.map(problemOf)).toEqual([
            "a values file inside the chart from https://charts.bitnami.com/bitnami gets no lookup"
        ])
    })

    it("names the bucket of a chart from a Bucket, which the workspace cannot read", () => {
        const fsPath = join(FIXTURES, "flux", "bucket", "release.yaml")
        const bucket: WorkspaceFile = {
            fsPath: join(FIXTURES, "flux", "bucket", "bucket.yaml"),
            text: "apiVersion: source.toolkit.fluxcd.io/v1\nkind: Bucket\nmetadata: { name: charts, namespace: flux-system }\nspec: { bucketName: example-charts, endpoint: s3.example.com }\n"
        }
        const release = (name: string, sourceName: string) =>
            `apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata: { name: ${name} }\nspec:\n  chart: { spec: { chart: ./web, valuesFiles: [web/values-prod.yaml], sourceRef: { kind: Bucket, name: ${sourceName}, namespace: flux-system } } }\n`
        const specs = readText(
            readFluxHelmReleases,
            fsPath,
            [release("web", "charts"), release("api", "absent")].join("---\n"),
            bucket
        )
        const reasons = [
            "the chart sits in the Bucket example-charts, which the workspace cannot read",
            "the chart sits in the Bucket absent, which the workspace cannot read"
        ]
        expect(specs.map((spec) => spec.chart)).toEqual(
            reasons.map((reason) => ({ kind: "unresolved", reason }))
        )
        expect(specs.map((spec) => spec.layers.map(problemOf))).toEqual(
            reasons.map((reason) => [reason])
        )
    })

    it("reads a quoted or literal targetPath value as a string and reports a missing reference unless it is optional", () => {
        const fsPath = join(FIXTURES, "flux", "strings", "release.yaml")
        const configMap: WorkspaceFile = {
            fsPath: join(FIXTURES, "flux", "strings", "configmap.yaml"),
            text: "apiVersion: v1\nkind: ConfigMap\nmetadata: { name: strings }\ndata:\n  quoted: '\"42\"'\n  plain: '42'\n"
        }
        const text = [
            "apiVersion: helm.toolkit.fluxcd.io/v2",
            "kind: HelmRelease",
            "metadata: { name: strings }",
            "spec:",
            "  releaseName: custom",
            "  chart: { spec: { chart: ./charts/app, sourceRef: { kind: GitRepository, name: fixtures, namespace: flux-system } } }",
            "  valuesFrom:",
            "    - { kind: ConfigMap, name: strings, valuesKey: quoted, targetPath: a }",
            "    - { kind: ConfigMap, name: strings, valuesKey: plain, targetPath: b, literal: true }",
            "    - { kind: ConfigMap, name: strings, valuesKey: plain, targetPath: c }",
            "    - { kind: Secret, name: absent }",
            "    - { kind: Secret, name: skipped, optional: true }",
            ""
        ].join("\n")
        const spec = only(readText(readFluxHelmReleases, fsPath, text, configMap))
        expect(spec.releaseName).toBe("custom")
        expect(layerLabels(spec)).toEqual([
            "file Secret absent values.yaml",
            "parameters valuesFrom targetPath"
        ])
        expect(problemOf(spec.layers[0]!)).toBe("no Secret absent in the workspace")
        const parameters = spec.layers[1]!
        expect(parameters.kind === "parameters" && parameters.parameters).toEqual([
            { name: "a", value: "42", forceString: true, syntax: "raw" },
            { name: "b", value: "42", forceString: true, syntax: "verbatim" },
            { name: "c", value: "42", forceString: false, syntax: "raw" }
        ])
    })

    it("shortens a default release name above 53 characters with a hash", () => {
        const name = "a-very-long-helm-release-name-that-goes-on"
        const text = `apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata: { name: ${name} }\nspec: { targetNamespace: another-long-namespace }\n`
        const spec = only(
            readText(readFluxHelmReleases, join(FIXTURES, "flux", "long", "release.yaml"), text)
        )
        expect(spec.releaseName).toBe("another-long-namespace-a-very-long-helm--7526b5bcaf51")
    })
})

describe("readKustomizeHelmCharts", () => {
    it("orders valuesFile and valuesInline as valuesMerge says, then additionalValuesFiles", () => {
        const [override, merge, replace] = read(readKustomizeHelmCharts, KUSTOMIZATION)
        expect(layerLabels(override!)).toEqual([
            "file values/base.yaml",
            "object valuesInline",
            "file values/extra.yaml"
        ])
        expect(layerLabels(merge!)).toEqual([
            "object valuesInline",
            "file chart values.yaml (valuesMerge: merge)"
        ])
        expect(layer(merge!, "chart values.yaml (valuesMerge: merge)")).toMatchObject({
            fsPath: join(FIXTURES, "charts", "dump", "values.yaml")
        })
        expect(layerLabels(replace!)).toEqual(["object valuesInline"])
    })

    it("leaves the chart of an entry without a name unresolved and notes an entry that holds no map", () => {
        const text = [
            "helmCharts:",
            "  - releaseName: web",
            "    repo: https://charts.example.com",
            "  - api",
            ""
        ].join("\n")
        const notes: SourceNote[] = []
        const fsPath = join(FIXTURES, "kustomize", "nameless", "kustomization.yaml")
        const file = { fsPath, text }
        const web = only(readKustomizeHelmCharts(file, { ...contextWith(file), notes }))
        expect(web).toMatchObject({
            name: "web",
            chart: { kind: "unresolved", reason: "chart name cannot be empty" }
        })
        expect(notes).toEqual([
            {
                fsPath,
                start: { line: 3, column: 4 },
                end: { line: 3, column: 7 },
                message: "helmCharts entry 1 holds no map of chart fields"
            }
        ])
    })

    it("logs a kustomization with a YAML error, without a note", () => {
        const text = ["helmCharts:", "  - name: web", "    repo: [a", ""].join("\n")
        const notes: SourceNote[] = []
        const logs: SourceNote[] = []
        const fsPath = join(FIXTURES, "kustomize", "nameless", "kustomization.yaml")
        const file = { fsPath, text }
        expect(readKustomizeHelmCharts(file, { ...contextWith(file), notes, logs })).toEqual([])
        expect(notes).toEqual([])
        expect(logs.map(({ message }) => message)).toEqual([
            expect.stringMatching(/^the kustomization holds a YAML error: /)
        ])
    })

    it("reads the chart fields that << merges into an entry", () => {
        const text = [
            "helmCharts:",
            "  - &web",
            "    name: web",
            "    repo: https://charts.example.com",
            "    releaseName: web",
            "  - <<: *web",
            "    releaseName: api",
            ""
        ].join("\n")
        const fsPath = join(FIXTURES, "kustomize", "nameless", "kustomization.yaml")
        const [web, api] = readText(readKustomizeHelmCharts, fsPath, text)
        expect(api).toMatchObject({ name: "api", releaseName: "api" })
        expect(api!.chart).toEqual(web!.chart)
    })

    it("takes a local chart from a folder alone, as kustomize does", () => {
        const text = [
            "helmGlobals:",
            "  chartHome: values",
            "helmCharts:",
            "  - name: base.yaml",
            "    releaseName: web",
            ""
        ].join("\n")
        const [web] = readText(readKustomizeHelmCharts, KUSTOMIZATION, text)
        expect(web!.chart).toEqual({
            kind: "unresolved",
            reason: `no repo specified for pull, no chart found at ${join(FIXTURES, "kustomize", "values", "base.yaml")}`
        })
    })

    it("keeps silent about an empty helmCharts", () => {
        const notes: SourceNote[] = []
        const fsPath = join(FIXTURES, "kustomize", "nameless", "kustomization.yaml")
        const file = { fsPath, text: "helmCharts:\nresources: []\n" }
        expect(readKustomizeHelmCharts(file, { ...contextWith(file), notes })).toEqual([])
        expect(notes).toEqual([])
    })

    it("notes a helmCharts that holds no list", () => {
        const text = ["helmCharts:", "  name: web", "  repo: https://charts.example.com", ""].join(
            "\n"
        )
        const notes: SourceNote[] = []
        const fsPath = join(FIXTURES, "kustomize", "nameless", "kustomization.yaml")
        const file = { fsPath, text }
        expect(readKustomizeHelmCharts(file, { ...contextWith(file), notes })).toEqual([])
        expect(notes.map(({ start, message }) => ({ start, message }))).toEqual([
            { start: { line: 1, column: 2 }, message: "helmCharts holds no list of charts" }
        ])
    })

    it("names each chart after its releaseName and finds it under chartHome", () => {
        const [override] = read(readKustomizeHelmCharts, KUSTOMIZATION)
        expect(override).toMatchObject({
            id: `${KUSTOMIZATION}:5:kapp`,
            name: "kapp",
            origin: "Kustomize helmCharts",
            appLine: 5,
            releaseName: "kapp",
            namespace: "kust",
            chart: { kind: "directory", dir: join(FIXTURES, "charts", "app") }
        })
        expect(siteOf(layer(override!, "valuesInline"), "podAnnotations", "team")).toEqual({
            line: 12,
            column: 8
        })
    })

    it("reads chartHome: . as the folder of the kustomization", () => {
        const fsPath = join(FIXTURES, "charts", "kustomization.yaml")
        const text = "helmGlobals:\n  chartHome: .\nhelmCharts:\n  - name: app\n"
        expect(only(readText(readKustomizeHelmCharts, fsPath, text)).chart).toEqual({
            kind: "directory",
            dir: join(FIXTURES, "charts", "app")
        })
    })

    it("names a release without releaseName release-name, as helm template does", () => {
        const unnamed = read(readKustomizeHelmCharts, KUSTOMIZATION).at(-1)!
        expect(unnamed).toMatchObject({ name: "dump", releaseName: "release-name" })
    })

    it("names a release after a nameTemplate without a template", () => {
        const fsPath = join(FIXTURES, "kustomize", "named", "kustomization.yaml")
        const text = [
            "helmGlobals: { chartHome: ../../charts }",
            "helmCharts:",
            "  - { name: dump, nameTemplate: web }",
            "  - { name: dump, nameTemplate: 'web-{{ randAlpha 5 }}' }",
            "  - { name: dump, releaseName: api, nameTemplate: web }",
            ""
        ].join("\n")
        const specs = readText(readKustomizeHelmCharts, fsPath, text)
        expect(specs.map((spec) => spec.releaseName)).toEqual(["web", "release-name", "api"])
        expect(specs.map((spec) => spec.layers.map(problemOf))).toEqual([
            [],
            [
                "holds a template, which the trace leaves out. The manifests name the release release-name."
            ],
            ["helm refuses a nameTemplate beside a releaseName"]
        ])
    })

    it("pulls a chart with a repo and lets a local chart under chartHome win", () => {
        const fsPath = join(FIXTURES, "kustomize", "remote", "kustomization.yaml")
        const text = [
            "helmGlobals: { chartHome: ../.. }",
            "helmCharts:",
            "  - { name: redis, repo: https://charts.bitnami.com/bitnami, version: 1.2.3 }",
            "  - { name: web, repo: oci://ghcr.io/org/charts, version: 0.4.0, valuesMerge: merge, valuesInline: { a: 1 } }",
            "  - { name: charts, repo: https://charts.example.com }",
            "  - { name: lost }",
            "  - { name: bad, repo: https://charts.example.com, valuesMerge: deep }",
            ""
        ].join("\n")
        const specs = readText(readKustomizeHelmCharts, fsPath, text)
        expect(specs.map((spec) => spec.chart)).toEqual([
            {
                kind: "repository",
                repoURL: "https://charts.bitnami.com/bitnami",
                chart: "redis",
                version: "1.2.3"
            },
            { kind: "repository", repoURL: "ghcr.io/org/charts", chart: "web", version: "0.4.0" },
            { kind: "directory", dir: join(FIXTURES, "charts") },
            {
                kind: "unresolved",
                reason: `no repo specified for pull, no chart found at ${join(FIXTURES, "lost")}`
            },
            { kind: "repository", repoURL: "https://charts.example.com", chart: "bad", version: "" }
        ])
        expect(specs[1]!.layers.map(problemOf)).toEqual([
            undefined,
            "the values of a chart from a repository win over valuesInline, which the trace leaves out"
        ])
        expect(specs[4]!.layers.map(problemOf)).toEqual([
            "valuesMerge must be one of merge,override,replace"
        ])
    })
})

/** Merges the layers with Helm itself and reads back its COMPUTED VALUES. */
function computedValues(args: string[]): unknown {
    const output = execFileSync("helm", ["install", ...args, "--dry-run=client", "--debug"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
    })
    const start = output.indexOf("COMPUTED VALUES:\n")
    const end = output.indexOf("\nHOOKS:\n", start)
    return parse(output.slice(start + "COMPUTED VALUES:\n".length, end === -1 ? undefined : end))
}

/** Drops the `global` that Helm copies into each dependency and the empty `global` at the top. */
function withoutCopiedGlobals(values: unknown, keys: readonly string[]): unknown {
    const copy = structuredClone(values) as Record<string, Record<string, unknown>>
    for (const key of keys) delete copy[key]?.global
    if (JSON.stringify(copy.global) === "{}") delete (copy as Record<string, unknown>).global
    return copy
}

const CACHE_DIR = join(homedir(), ".cache", "helm-values-lens")

async function withScratch<T>(run: (scratch: string) => Promise<T> | T): Promise<T> {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-test-"))
    try {
        return await run(scratch)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}

describe.skipIf(!hasHelm)("the trace agrees with the COMPUTED VALUES of helm", () => {
    for (const spec of fixtureReleases())
        it(`for ${spec.origin} ${spec.name}`, async () => {
            const release = await loadRelease(spec, CACHE_DIR, "helm")
            expect(release.problems).toEqual([])
            const keys = release.chart.dependencies.map((dependency) => dependency.key)
            const helm = await withScratch((scratch) =>
                withoutCopiedGlobals(computedValues(helmArgs(release, scratch)), keys)
            )
            expect(withoutCopiedGlobals(release.trace.final, keys)).toEqual(helm)
        })
})

/** Sorts the keys of each map, since kustomize writes them sorted and Helm in the order of the template. */
function sortedKeys(data: unknown): unknown {
    if (Array.isArray(data)) return data.map(sortedKeys)
    if (data === null || typeof data !== "object") return data
    return Object.fromEntries(
        Object.entries(data)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => [key, sortedKeys(value)])
    )
}

/** The documents of a multi-document manifest text, sorted to compare two renders. */
function documents(manifests: string): string[] {
    return parseAllDocuments(manifests)
        .map((document) => document.toJSON() as unknown)
        .filter((document) => document !== null)
        .map((document) => JSON.stringify(sortedKeys(document)))
        .sort()
}

/** Renders the releases with `helm template`, handing Helm the layers as the trace reads them. */
async function renderedByHelm(specs: ReleaseSpec[]): Promise<string[]> {
    const manifests: string[] = []
    for (const spec of specs) {
        const release = await loadRelease(spec, CACHE_DIR, "helm")
        manifests.push(
            await withScratch((scratch) =>
                execFileSync("helm", ["template", ...helmArgs(release, scratch)], {
                    encoding: "utf8"
                })
            )
        )
    }
    return documents(manifests.join("\n---\n"))
}

function renderedByTool(command: string, args: string[]): string[] {
    return documents(
        execFileSync(command, args, {
            cwd: FIXTURES,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"]
        })
    )
}

describe("the layers render as the tool renders them", () => {
    it.skipIf(!hasHelmfile)("for helmfile template", async () => {
        const args = ["-f", HELMFILE, "template", "--skip-deps"]
        expect(await renderedByHelm(read(readHelmfile, HELMFILE))).toEqual(
            renderedByTool("helmfile", args)
        )
    })

    it.skipIf(!hasHelmfile)("for helmfile template in each environment", async () => {
        const specs = read(readHelmfile, HELMFILE_ENVIRONMENTS)
        for (const environment of ["dev", "prod"]) {
            const args = ["-f", HELMFILE_ENVIRONMENTS, "-e", environment, "template", "--skip-deps"]
            const ours = specs.filter((spec) => spec.id.endsWith(`:${environment}`))
            expect(await renderedByHelm(ours)).toEqual(renderedByTool("helmfile", args))
        }
    })

    it.skipIf(!hasHelmfile)(
        "for helmfile template with values that the state file renders",
        async () => {
            const args = ["-f", HELMFILE_STATE, "template", "--skip-deps"]
            expect(await renderedByHelm(read(readHelmfile, HELMFILE_STATE))).toEqual(
                renderedByTool("helmfile", args)
            )
        }
    )

    it.skipIf(!hasHelmfile)("for helmfile template with bases", async () => {
        const args = ["-f", HELMFILE_BASES, "template", "--skip-deps"]
        expect(await renderedByHelm(read(readHelmfile, HELMFILE_BASES))).toEqual(
            renderedByTool("helmfile", args)
        )
    })

    it.skipIf(!hasHelmfile)("for helmfile template with helmfiles", async () => {
        const specs = [HELMFILE_NESTED_APPS, HELMFILE_NESTED_WORKERS].flatMap((fsPath) =>
            read(readHelmfile, fsPath)
        )
        const args = ["-f", HELMFILE_NESTED, "template", "--skip-deps"]
        expect(await renderedByHelm(specs)).toEqual(renderedByTool("helmfile", args))
    })

    it.skipIf(!hasHelmfile)(
        "for helmfile template with helmfiles two levels deep, which inherit the selectors",
        async () => {
            const specs = [
                join(HELMFILE_CHAIN, "mid", "leaf", "helmfile.yaml.gotmpl"),
                join(HELMFILE_CHAIN, "mid", "all", "jobs.yaml")
            ].flatMap((fsPath) => read(readHelmfile, fsPath))
            const args = ["-f", join(HELMFILE_CHAIN, "helmfile.yaml"), "template", "--skip-deps"]
            expect(await renderedByHelm(specs)).toEqual(renderedByTool("helmfile", args))
        }
    )

    it.skipIf(!hasHelmfile)(
        "for helmfile template with helmfiles that inherit the environments",
        async () => {
            const specs = ["web.yaml.gotmpl", "jobs.yaml.gotmpl"].flatMap((name) =>
                read(readHelmfile, join(HELMFILE_INHERITS, name))
            )
            for (const environment of ["default", "prod"]) {
                const helmfile = join(HELMFILE_INHERITS, "helmfile.yaml")
                const args = ["-f", helmfile, "-e", environment, "template", "--skip-deps"]
                const ours = specs.filter((spec) => spec.id.endsWith(`:${environment}`))
                expect(await renderedByHelm(ours)).toEqual(renderedByTool("helmfile", args))
            }
        }
    )

    it.skipIf(!hasHelmfile)("for helmfile template with templates", async () => {
        const args = ["-f", HELMFILE_TEMPLATES, "template", "--skip-deps"]
        expect(await renderedByHelm(read(readHelmfile, HELMFILE_TEMPLATES))).toEqual(
            renderedByTool("helmfile", args)
        )
    })

    it.skipIf(!hasHelmfile)("for helmfile template with globs and valuesPathPrefix", async () => {
        const args = ["-f", HELMFILE_GLOBS, "template", "--skip-deps"]
        expect(await renderedByHelm(read(readHelmfile, HELMFILE_GLOBS))).toEqual(
            renderedByTool("helmfile", args)
        )
    })

    it.skipIf(!hasHelmfile)("for helmfile template with conditions", async () => {
        const args = ["-f", HELMFILE_CONDITIONS, "template", "--skip-deps"]
        expect(await renderedByHelm(read(readHelmfile, HELMFILE_CONDITIONS))).toEqual(
            renderedByTool("helmfile", args)
        )
    })

    it.skipIf(!hasKustomize)("for kustomize build --enable-helm", async () => {
        const args = [
            "build",
            "--enable-helm",
            "--load-restrictor",
            "LoadRestrictionsNone",
            join(FIXTURES, "kustomize")
        ]
        expect(await renderedByHelm(read(readKustomizeHelmCharts, KUSTOMIZATION))).toEqual(
            renderedByTool("kustomize", args)
        )
    })
})
