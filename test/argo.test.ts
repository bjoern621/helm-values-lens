import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { readApplications } from "../src/argo"
import { valueFileLinks } from "../src/navigation"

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

describe("an Application with several Helm sources", () => {
    const specs = readApplications(APP, TWO_CHARTS, checkoutOf)

    it("reads one release per Helm source", () => {
        expect(specs.map((spec) => spec.name)).toEqual(["web/web", "web/api"])
        expect(specs.map((spec) => spec.chart)).toEqual([
            { kind: "directory", dir: "/repos/web" },
            { kind: "directory", dir: "/repos/api" }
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
