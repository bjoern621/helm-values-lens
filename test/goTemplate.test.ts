import { describe, expect, it } from "vitest"
import { renderTemplate, type TemplateData } from "../src/sources/goTemplate"

const DATA: TemplateData = {
    fields: {
        Values: {
            name: "web",
            replicas: 3,
            ratio: 0.5,
            big: 10000000,
            hosts: ["web.example.com", "api.example.com"],
            labels: { tier: "frontend", app: "web" },
            empty: ""
        }
    }
}

function rendered(text: string): string {
    return renderTemplate(text, DATA, (action) => `<${action.reason ?? "unread"}>`).text
}

describe("renderTemplate", () => {
    it("prints a value as Go's %v prints it", () => {
        expect(rendered("{{ .Values.replicas }} {{ .Values.ratio }} {{ .Values.big }}")).toBe(
            "3 0.5 10000000"
        )
        expect(rendered("{{ .Values.hosts }}")).toBe("[web.example.com api.example.com]")
        expect(rendered("{{ .Values.labels }}")).toBe("map[app:web tier:frontend]")
        expect(rendered("{{ .Values.empty | default nil }}")).toBe("<no value>")
    })

    it("trims the blanks next to a dash and drops a comment", () => {
        expect(rendered("a  {{- .Values.name -}}  b {{/* note */}}c")).toBe("awebb c")
    })

    it("pipes a value into the last argument of a function", () => {
        expect(rendered('{{ .Values.empty | default "none" | quote }}')).toBe('"none"')
        expect(rendered('{{ get "tier" .Values.labels }}')).toBe("frontend")
        expect(rendered('{{ .Values.labels | get "owner" "nobody" }}')).toBe("nobody")
        expect(rendered("{{ .Values.labels | toJson }}")).toBe('{"app":"web","tier":"frontend"}')
    })

    it("leaves an action unread with the reason that helmfile would fail or differ", () => {
        expect(rendered("{{ .Values.missing }}")).toBe(
            "<which fails, since nothing sets .Values.missing>"
        )
        expect(rendered("{{ .Values.name.first }}")).toBe(
            "<which fails, since .Values.name holds the string web>"
        )
        expect(rendered('{{ required "name the owner" .Values.empty }}')).toBe(
            '<which fails with "name the owner">'
        )
        expect(rendered('{{ exec "date" (list "+%Y") }}')).toBe("<which runs the command date>")
        expect(rendered("{{ if .Values.name }}x{{ end }}")).toBe("<unread>x<unread>")
    })
})
