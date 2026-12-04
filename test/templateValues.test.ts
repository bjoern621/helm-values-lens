import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { renderedDocuments } from "../src/manifests"
import { actionValues } from "../src/templateValues"
import { hasHelm } from "./helmValues"

const HELPERS = `{{- define "web.fullname" -}}
{{ .Release.Name }}-web
{{- end }}
{{- define "web.pullPolicy" -}}
IfNotPresent
{{- end }}
`

const TEMPLATE = `{{ $name := include "web.fullname" . }}
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ $name }}
  namespace: {{ .Release.Namespace }}
  labels:
    release: {{ .Release.Name }}
data:
  policy: {{ include "web.pullPolicy" . | quote }}
  replicas: {{ .Values.replicas | quote }}
  path: tenants/{{ .Values.replicas }}/{{ .Release.Name }}/token
  joined: {{ "a" }}-{{ "b" }}
  {{- range list "one" "two" }}
  item: {{ . }}
  {{- end }}
  {{- if false }}
  hidden: {{ "never" }}
  {{- end }}
  plain: text
  same: {{ "text" }}
`

const dir = mkdtempSync(join(tmpdir(), "template-values-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Renders the template with helm and hands back the documents that it rendered. */
function render(namespace?: string): string[] {
    const chart = join(dir, "web")
    mkdirSync(join(chart, "templates"), { recursive: true })
    writeFileSync(join(chart, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 0.1.0\n")
    writeFileSync(join(chart, "values.yaml"), "replicas: 2\n")
    writeFileSync(join(chart, "templates", "_helpers.tpl"), HELPERS)
    writeFileSync(join(chart, "templates", "configmap.yaml"), TEMPLATE)
    const args = ["template", "api", chart, ...(namespace ? ["--namespace", namespace] : [])]
    const output = execFileSync("helm", args, { encoding: "utf8" })
    return renderedDocuments(output)
        .filter((document) => document.templatePath === "templates/configmap.yaml")
        .map((document) => document.text)
}

/** The value found on the line that holds `text`, or each value of that line. */
function valuesOn(found: ReturnType<typeof actionValues>, text: string): string[] {
    const line = TEMPLATE.split("\n").findIndex((each) => each.includes(text))
    return found
        .filter((value) => value.line === line)
        .map((value) =>
            value.variable === undefined ? value.value : `${value.variable} = ${value.value}`
        )
}

describe.skipIf(!hasHelm)("the values of template actions", () => {
    const found = hasHelm
        ? actionValues(TEMPLATE, render(), { name: "api", namespace: undefined })
        : []

    it("finds what an action wrote, from the rendered line that its line matches", () => {
        expect(valuesOn(found, "name: {{ $name }}")).toEqual(["api-web"])
        expect(valuesOn(found, "policy:")).toEqual(['"IfNotPresent"'])
        expect(valuesOn(found, "joined:")).toEqual(["a", "b"])
    })

    it("names the value of a variable at its assignment, from its first use", () => {
        expect(valuesOn(found, "$name := include")).toEqual(["$name = api-web"])
    })

    it("takes the namespace that helm used where the release names none", () => {
        expect(valuesOn(found, "namespace:")).toEqual(["default"])
    })

    it("finds the value of an action beside a .Values read on its line, and none for the read", () => {
        expect(valuesOn(found, "path: tenants/")).toEqual(["api"])
    })

    it("takes the release name and the namespace of the release", () => {
        const named = actionValues(TEMPLATE, render("apps"), { name: "api", namespace: "apps" })
        expect(valuesOn(named, "release:")).toEqual(["api"])
        expect(valuesOn(named, "namespace:")).toEqual(["apps"])
    })

    it("finds no value for a line in a range of differing items, in an if that rendered nothing or with a .Values read", () => {
        expect(valuesOn(found, "item:")).toEqual([])
        expect(valuesOn(found, "hidden:")).toEqual([])
        expect(valuesOn(found, "replicas:")).toEqual([])
    })

    it("leaves a rendered line equal to a line of plain text to that text", () => {
        expect(valuesOn(found, "same:")).toEqual(["text"])
        const clash = TEMPLATE.replace("same: {{", "plain: {{")
        expect(
            actionValues(clash, render(), { name: "api", namespace: undefined }).filter(
                (value) => value.value === "text"
            )
        ).toEqual([])
    })
})

describe("the values of template actions in a define", () => {
    it("finds no value inside a define, whose text renders where a template includes it", () => {
        const text = `{{ define "web.name" }}\nname: {{ "web" }}\n{{ end }}\nname: {{ "web" }}\n`
        const found = actionValues(text, ["name: web\n"], { name: "api", namespace: undefined })
        expect(found.map((value) => value.line)).toEqual([3])
    })

    it("finds no value for a line after an action that trims the line break", () => {
        const text = `{{ if true -}}\nname: {{ "web" }}\n{{ end }}\n`
        expect(actionValues(text, ["name: web\n"], { name: "api", namespace: undefined })).toEqual(
            []
        )
    })
})
