import {
    appendFileSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { normalizeRepoURL, type ReleaseSpec } from "../src/argo"
import {
    type Hint,
    releaseTitle,
    targetsAt,
    templateHints,
    templatePrefix,
    valueHints
} from "../src/hints"
import { type Release, readFromDisk } from "../src/release"
import {
    checkoutsOf,
    discover,
    findReleases,
    indexWorkspace,
    templateSkeleton
} from "../src/workspace"
import { applyInsteadOf, parseGitConfig, remoteURLs, shortCommit } from "../src/git"
import { publishedBy } from "../src/publisher"
import { RenderCache } from "../src/renderCache"
import type { SourceReader } from "../src/sources/types"
import { pathKey } from "../src/yamlPaths"
import { hasHelm, oursAndHelms } from "./helmValues"

/** A GitOps repository whose remote the workspace does not know: two clusters render a platform chart, which renders one Application per cluster. */
const GITOPS = join(__dirname, "workspaces", "gitops")
/** A chart whose dependency, packaged as `charts/apps-0.1.0.tgz` under the alias `argo`, renders an Application. */
const PACKAGED = join(__dirname, "workspaces", "packaged")
/** A chart whose dependencies hold dependencies of their own, as folders and as `.tgz`, turned on and off by conditions and tags. */
const NESTED = join(__dirname, "workspaces", "nested")
/** A platform chart that renders two ApplicationSets: one generates an Application per environment, the other reads pull requests. */
const RENDERED_SETS = join(__dirname, "workspaces", "rendered-sets")
const CACHE = join(homedir(), ".cache", "helm-values-lens")

describe("templateSkeleton", () => {
    it("keeps every line and blanks a line holding only actions", () => {
        const template = "{{- if .Values.on }}\nname: web-{{ .Values.name }}\n{{- end }}\n"
        const skeleton = templateSkeleton(template)
        expect(skeleton.split("\n")).toHaveLength(template.split("\n").length)
        expect(skeleton).toBe(`\nname: web-${"_".repeat("{{ .Values.name }}".length)}\n\n`)
    })
})

describe("checkoutsOf", () => {
    it("finds a checkout by the end of the URL path once no remote names the URL", () => {
        const checkoutOf = checkoutsOf(indexWorkspace([GITOPS]))
        expect(checkoutOf("https://git.example.com/acme/gitops.git")).toBe(GITOPS)
        expect(checkoutOf("git@git.example.com:acme/gitops.git")).toBe(GITOPS)
    })

    it("matches nothing where two folders end the same way", () => {
        const index = { files: [], charts: [], checkouts: [], dirs: ["/a/team/web", "/b/team/web"] }
        expect(checkoutsOf(index)("https://git.example.com/team/web.git")).toBeUndefined()
    })

    it("finds a checkout by a remote with a port for a URL without one", () => {
        expect(normalizeRepoURL("ssh://git@git.example.com:2222/team/web.git")).toBe(
            normalizeRepoURL("https://git.example.com/team/web.git")
        )
        expect(normalizeRepoURL("git@git.example.com:2222/web.git")).toBe(
            "git.example.com/2222/web"
        )
    })

    it("drops .git before a trailing slash", () => {
        expect(normalizeRepoURL("https://git.example.com/team/web.git/")).toBe(
            "git.example.com/team/web"
        )
    })

    it("matches a folder by its last name alone where it holds a checkout", () => {
        const index = {
            files: [],
            charts: [],
            checkouts: ["/w/web"],
            dirs: ["/w", "/w/other", "/w/other/env", "/w/other/env/api", "/w/web"]
        }
        expect(checkoutsOf(index)("https://git.example.com/team/web.git")).toBe("/w/web")
        expect(checkoutsOf(index)("https://git.example.com/team/api.git")).toBeUndefined()
    })

    it("takes the repositories setting first", () => {
        const checkoutOf = checkoutsOf(
            indexWorkspace([GITOPS]),
            {
                "https://git.example.com/acme/gitops.git": "charts"
            },
            [GITOPS]
        )
        expect(checkoutOf("https://git.example.com/acme/gitops.git")).toBe(join(GITOPS, "charts"))
    })
})

describe("findReleases", () => {
    it("guesses one release per values file beside a chart that nothing deploys", () => {
        const names = findReleases([GITOPS]).map((spec) => spec.name)
        expect(names).toEqual(
            expect.arrayContaining(["platform", "worker", "worker (dev)", "worker (prod)"])
        )
        expect(names.filter((name) => name === "platform")).toHaveLength(2)
        expect(names).not.toContain("platform (production)")
    })

    it("guesses no release for a chart that another chart of the workspace lists as a dependency", () => {
        const dir = mkdtempSync(join(tmpdir(), "dependency-defaults-"))
        const chart = (folder: string, text: string) => {
            mkdirSync(join(dir, folder), { recursive: true })
            writeFileSync(join(dir, folder, "Chart.yaml"), text)
        }
        try {
            chart(
                "web",
                [
                    "apiVersion: v2",
                    "name: web",
                    "version: 1.0.0",
                    "dependencies:",
                    "  - name: cache",
                    "    version: 1.0.0",
                    "    repository: oci://registry.example.com/charts",
                    "  - name: shared",
                    "    version: 1.0.0",
                    "    repository: file://../libs/common",
                    ""
                ].join("\n")
            )
            chart("cache", "apiVersion: v2\nname: cache\nversion: 1.0.0\n")
            chart("libs/common", "apiVersion: v2\nname: common\nversion: 1.0.0\n")
            chart("api", "apiVersion: v2\nname: api\nversion: 1.0.0\n")
            const names = findReleases([dir]).map((spec) => spec.name)
            expect(names.sort()).toEqual(["api", "web"])
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe.skipIf(!hasHelm)("discover", () => {
    let releases: Release[] = []
    const named = (name: string) => releases.find((release) => release.spec.name === name)!

    it("renders the platform chart of each cluster and reads the Applications in the output", async () => {
        const progress: [number, number][] = []
        const discovery = await discover([GITOPS], CACHE, "helm", {
            onProgress: (done, total) => progress.push([done, total])
        })
        releases = discovery.releases
        expect(discovery.failures).toEqual([])
        expect(progress.at(-1)).toEqual([7, 7])
        expect(progress.every(([done, total]) => done <= total)).toBe(true)
        expect(releases.map((release) => release.spec.name).sort()).toEqual([
            "platform",
            "platform",
            "web-production",
            "web-staging",
            "worker",
            "worker (dev)",
            "worker (prod)"
        ])
    })

    it("reports each render that the render cache holds no render for, by the folder that tells two platform releases apart", async () => {
        const dir = mkdtempSync(join(tmpdir(), "activity-renders-"))
        const cache = new RenderCache(dir)
        const reported = async () => {
            const events: string[] = []
            await discover([GITOPS], CACHE, "helm", {
                cache,
                onActivity: (activity, phase) =>
                    events.push(`${phase} ${activity.kind} ${activity.name}`)
            })
            return events
        }
        try {
            expect((await reported()).sort()).toEqual([
                "end render platform (production)",
                "end render platform (staging)",
                "start render platform (production)",
                "start render platform (staging)"
            ])
            expect(await reported()).toEqual([])
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it("tells releases of one title apart by the folder that holds their description", () => {
        const titles = releases.map((release) => releaseTitle(release.spec))
        expect(titles).toContain("platform (production)")
        expect(titles).toContain("platform (staging)")
        expect(titles).toContain("platform (staging) > web-staging")
        expect(titles).toContain("worker")
    })

    it("hands an Application in the output the values of its cluster", () => {
        const staging = named("web-staging")
        expect(staging.spec.parent?.name).toBe("platform")
        expect(staging.trace.layers.map((layer) => layer.label)).toEqual([
            "chart values.yaml",
            "values-staging.yaml",
            "helm.valuesObject"
        ])
        expect(staging.trace.final).toMatchObject({
            replicas: 1,
            image: { tag: "1.27-rc" },
            ingress: { host: "web.staging.example.com" }
        })
        expect(named("web-production").trace.final).toMatchObject({
            replicas: 3,
            ingress: { host: "web.example.com" }
        })
    })

    it("points the keys of an Application in the output at the lines of its template", () => {
        const staging = named("web-staging")
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        expect(staging.spec.appFile).toBe(template)
        expect(staging.spec.appLine).toBe(4)
        const layer = staging.spec.layers.find((source) => source.label === "helm.valuesObject")!
        expect(layer.fsPath).toBe(template)
        expect(
            layer.kind === "object" && layer.sites.get(pathKey(["ingress", "host"]))?.key
        ).toEqual({ line: 18, column: 10 })
    })

    it("places an Application in the output at the release that renders it where the template does not parse", async () => {
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        const readText = (fsPath: string) =>
            fsPath === template ? "spec: [\n" : readFromDisk(fsPath)
        const discovery = await discover([GITOPS], CACHE, "helm", { readText })
        const staging = discovery.releases.find((release) => release.spec.name === "web-staging")!
        expect(staging.spec.appFile).toBe(staging.spec.parent?.appFile)
        expect(staging.spec.appLine).toBe(staging.spec.parent?.appLine)
    })

    it("shows the value that a template action prints into a key of an Application in the output", () => {
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        const text = readFileSync(template, "utf8")
        const labels = valueHints(template, [named("web-staging")], undefined, text).map((hint) => [
            hint.path.join("."),
            hint.kind,
            hint.label
        ])
        expect(labels).toContainEqual(["image.repository", "final", "nginx (= chart default)"])
        expect(labels).toContainEqual(["image.tag", "final", "1.27-rc"])
        expect(labels.filter(([, kind]) => kind === "final")).toHaveLength(2)
    })

    it("says that a later layer sets the same value again", () => {
        const values = join(GITOPS, "charts", "web", "values.yaml")
        const labels = valueHints(values, [named("web-production")]).map((hint) => hint.label)
        expect(labels).toContain("also set by values-production.yaml")
        expect(labels).toContain("overridden: 3 by helm.valuesObject")
    })

    it("prefixes the hints of two releases of one name with the titles that tell them apart", () => {
        const platforms = releases.filter((release) => release.spec.name === "platform")
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        const values = join(GITOPS, "charts", "platform", "values.yaml")
        const prefixes = (hints: Hint[]) => new Set(hints.map((hint) => hint.label.split(": ")[0]))
        const titles = new Set(["platform (production)", "platform (staging)"])
        expect(
            prefixes(templateHints(template, readFileSync(template, "utf8"), platforms))
        ).toEqual(titles)
        expect(prefixes(valueHints(values, platforms))).toEqual(titles)
    })

    it("names the .Values read under the cursor, not the key whose value holds it", () => {
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        const lines = readFileSync(template, "utf8").split("\n")
        const line = lines.findIndex((text) => text.includes("replicas: {{"))
        const text = lines[line]!
        const pathsAt = (column: number) =>
            targetsAt(template, text, { line, column }, releases).map((target) =>
                target.path.join(".")
            )
        expect(new Set(pathsAt(text.indexOf(".Values")))).toEqual(new Set(["web.replicas"]))
        expect(new Set(pathsAt(text.indexOf("replicas")))).toEqual(new Set(["replicas"]))
    })

    it("tells a .Values read of the outer release from a key of the child release on one line", () => {
        const template = join(GITOPS, "charts", "platform", "templates", "web.yaml")
        const lines = readFileSync(template, "utf8").split("\n")
        const line = lines.findIndex((text) => text.includes("replicas: {{"))
        const text = lines[line]!
        const spotsAt = (column: number) =>
            targetsAt(template, text, { line, column }, releases).map((target) => [
                target.on,
                target.release.spec.parent === undefined ? "outer" : "child"
            ])
        expect(new Set(spotsAt(text.indexOf(".Values")).map(String))).toEqual(
            new Set(["read,outer"])
        )
        expect(new Set(spotsAt(text.indexOf("replicas")).map(String))).toEqual(
            new Set(["key,child"])
        )
    })

    it("agrees with the COMPUTED VALUES of helm for every release", () => {
        for (const release of releases) {
            const { ours, helm } = oursAndHelms(release)
            expect(ours, release.spec.id).toEqual(helm)
        }
    })
})

describe.skipIf(!hasHelm)("discover with a packaged dependency", () => {
    it("points the keys of an Application from charts/*.tgz at the lines of its unpacked template", async () => {
        const discovery = await discover([PACKAGED], CACHE, "helm")
        expect(discovery.failures).toEqual([])
        const platform = discovery.releases.find((release) => release.spec.name === "platform")!
        const web = discovery.releases.find((release) => release.spec.name === "web-staging")
        expect(web?.spec.parent?.name).toBe("platform")
        const template = join(platform.chart.dependencies[0]!.dir, "templates", "web.yaml")
        expect(web!.spec.appFile).toBe(template)
        expect(web!.spec.appLine).toBe(3)
        const layer = web!.spec.layers.find((source) => source.label === "helm.valuesObject")!
        expect(layer.kind === "object" && layer.sites.get(pathKey(["replicas"]))?.key).toEqual({
            line: 13,
            column: 8
        })
    })
})

describe.skipIf(!hasHelm)("discover with dependencies of dependencies", () => {
    let releases: Release[]
    const stack = (environment: string) =>
        releases.find((release) => release.spec.name === `stack (${environment})`)!
    beforeAll(async () => {
        const discovery = await discover([NESTED], CACHE, "helm")
        expect(discovery.failures).toEqual([])
        releases = discovery.releases
    })

    it("agrees with the COMPUTED VALUES of helm for every release that the schemas accept", () => {
        const accepted = releases.filter((release) => release.schemaErrors.length === 0)
        expect(accepted.length).toBe(releases.length - 1)
        for (const release of accepted) {
            const { ours, helm } = oursAndHelms(release)
            expect(ours, release.spec.id).toEqual(helm)
        }
    })

    it("turns a dependency of a dependency off through its condition, a tag or its parent", () => {
        const disabled = (release: Release) => [...release.disabled].sort()
        const defaults = releases.find((release) => release.spec.name === "stack")!
        expect(disabled(defaults)).toEqual(["api.db"])
        expect(disabled(stack("cache-off"))).toEqual(["api.db", "web.cache"])
        expect(disabled(stack("queue-off"))).toEqual(["api.db", "web.queue"])
        expect(disabled(stack("web-off"))).toEqual(["api.db", "web", "web.cache", "web.queue"])
        expect(disabled(stack("db-on"))).toEqual([])
    })

    it("checks the values of a dependency of a dependency against its values.schema.json", () => {
        expect(
            stack("broken")
                .schemaErrors.map((error) => error.path.join("."))
                .sort()
        ).toEqual(["api.db.port", "web.cache.size"])
    })

    it("reads the templates of a dependency of a dependency under its key path", () => {
        const release = releases.find((each) => each.spec.name === "stack")!
        const cache = release.chart.dependencies.find((each) => each.key === "web.cache")!
        expect(templatePrefix(join(cache.dir, "templates", "configmap.yaml"), release)).toEqual([
            "web",
            "cache"
        ])
        expect(release.readPaths.has(pathKey(["web", "cache", "ttl"]))).toBe(true)
    })

    it("finds an Application in a packaged dependency of a dependency", () => {
        const site = releases.find(
            (release) => release.spec.name === "site" && release.spec.parent?.name === "stack"
        )!
        const parent = releases.find((release) => release.spec.id === site.spec.parent!.id)!
        const dependency = parent.chart.dependencies.find((each) => each.key === "web.queue")!
        expect(site.spec.appFile).toBe(join(dependency.dir, "templates", "site.yaml"))
        expect(site.trace.final).toEqual({ replicas: 2 })
    })
})

describe("the remotes of a checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "remotes-test-"))
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("reads the url and pushurl of each remote from the Git config", () => {
        expect(
            remoteURLs(`[core]
\tbare = false
[remote "origin"]
\turl = ssh://git@git.example.com:2222/team/web.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
[remote "mirror"]
\tpushurl = "https://git.example.com/team/web.git"
[branch "main"]
\tremote = origin
`)
        ).toEqual([
            "ssh://git@git.example.com:2222/team/web.git",
            "https://git.example.com/team/web.git"
        ])
    })

    it("finds the checkout of a worktree through the config of its main checkout", () => {
        const main = join(root, "web")
        const worktree = join(root, "web-feature")
        mkdirSync(join(main, ".git", "worktrees", "feature"), { recursive: true })
        mkdirSync(worktree)
        writeFileSync(
            join(main, ".git", "config"),
            '[remote "origin"]\n\turl = https://git.example.com/team/web.git\n'
        )
        writeFileSync(join(main, ".git", "worktrees", "feature", "commondir"), "../..\n")
        writeFileSync(
            join(worktree, ".git"),
            `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`
        )
        const index = { files: [], charts: [], checkouts: [worktree], dirs: [root, worktree] }
        expect(checkoutsOf(index)("https://git.example.com/team/web.git")).toBe(worktree)
    })
})

describe("insteadOf rules of the global Git config", () => {
    const root = mkdtempSync(join(tmpdir(), "insteadof-test-"))
    const home = join(root, "home")
    const saved = { ...process.env }
    beforeAll(() => {
        delete process.env.GIT_CONFIG_GLOBAL
        delete process.env.XDG_CONFIG_HOME
        process.env.HOME = home
        mkdirSync(home)
    })
    afterAll(() => {
        process.env = saved
        rmSync(root, { recursive: true, force: true })
    })

    /** A workspace of one checkout whose remote `origin` has the URL `url`. */
    const checkout = (name: string, url: string) => {
        const dir = join(root, name)
        mkdirSync(join(dir, ".git"), { recursive: true })
        writeFileSync(join(dir, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`)
        return { files: [], charts: [], checkouts: [dir], dirs: [root, dir] }
    }

    it("rewrites a remote by the longest prefix of ~/.gitconfig and the files it includes", () => {
        writeFileSync(
            join(home, ".gitconfig"),
            '[url "ssh://git@mirror.example.com/"]\n\tinsteadOf = ex:\n[include]\n\tpath = ~/.gitconfig-team\n'
        )
        writeFileSync(
            join(home, ".gitconfig-team"),
            '[url "https://git.example.com/team/"]\n\tinsteadOf = ex:team/\n'
        )
        const index = checkout("first", "ex:team/web.git")
        expect(checkoutsOf(index)("https://git.example.com/team/web.git")).toBe(index.checkouts[0])
    })

    it("reads the rules of $XDG_CONFIG_HOME/git/config", () => {
        const xdg = join(root, "xdg")
        mkdirSync(join(xdg, "git"), { recursive: true })
        writeFileSync(
            join(xdg, "git", "config"),
            '[url "https://git.example.com/"]\n\tinsteadOf = xdg:\n'
        )
        process.env.XDG_CONFIG_HOME = xdg
        try {
            const index = checkout("second", "xdg:team/api.git")
            expect(checkoutsOf(index)("https://git.example.com/team/api.git")).toBe(
                index.checkouts[0]
            )
        } finally {
            delete process.env.XDG_CONFIG_HOME
        }
    })

    it("takes a rule added to ~/.gitconfig after the first read", () => {
        const index = checkout("third", "later:team/worker.git")
        expect(checkoutsOf(index)("https://git.example.com/team/worker.git")).toBeUndefined()
        const file = join(home, ".gitconfig")
        appendFileSync(file, '[url "https://git.example.com/"]\n\tinsteadOf = later:\n')
        utimesSync(file, new Date(), new Date(Date.now() + 5000))
        expect(checkoutsOf(index)("https://git.example.com/team/worker.git")).toBe(
            index.checkouts[0]
        )
    })
})

describe("applyInsteadOf", () => {
    it("takes the longest matching prefix and leaves a URL without a match alone", () => {
        const rules = [
            { base: "https://git.example.com/", prefix: "ex:" },
            { base: "https://mirror.example.com/team/", prefix: "ex:team/" }
        ]
        expect(applyInsteadOf("ex:team/web.git", rules)).toBe(
            "https://mirror.example.com/team/web.git"
        )
        expect(applyInsteadOf("ex:ops/api.git", rules)).toBe("https://git.example.com/ops/api.git")
        expect(applyInsteadOf("https://example.com/web.git", rules)).toBe(
            "https://example.com/web.git"
        )
    })
})

describe("shortCommit", () => {
    it("keeps the first seven characters, as git log --oneline does", () => {
        expect(shortCommit("4f9c1d2e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d")).toBe("4f9c1d2")
    })
})

describe("parseGitConfig", () => {
    it("reads quotes, escapes, comments and the old section form", () => {
        expect(
            parseGitConfig(
                '[URL "https://git.example.com/"]\n\tInsteadOf = "ex:" # short form\n[remote.origin]\n\turl = a\\\\b ; comment\n\tbare\n'
            )
        ).toEqual([
            {
                section: "url",
                subsection: "https://git.example.com/",
                key: "insteadof",
                value: "ex:"
            },
            { section: "remote", subsection: "origin", key: "url", value: "a\\b" },
            { section: "remote", subsection: "origin", key: "bare", value: "true" }
        ])
    })
})

describe("a workspace chart in place of a chart repository", () => {
    const root = mkdtempSync(join(tmpdir(), "publisher-test-"))
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    /**
     * A workspace with an Application that takes `web` at `version` from `repoURL` and a checkout `web` with a chart `web` 1.0.0.
     * `remote` sets the remote of the checkout.
     * `chartYaml` adds lines to its Chart.yaml.
     */
    const workspace = (
        name: string,
        repoURL: string,
        remote: string,
        chartYaml = "",
        version = "1.0.0"
    ) => {
        const dir = join(root, name)
        const checkout = join(dir, "web")
        mkdirSync(join(checkout, ".git"), { recursive: true })
        mkdirSync(join(checkout, "chart", "templates"), { recursive: true })
        mkdirSync(join(dir, "apps"))
        writeFileSync(join(checkout, ".git", "config"), `[remote "origin"]\n\turl = ${remote}\n`)
        writeFileSync(
            join(checkout, "chart", "Chart.yaml"),
            `apiVersion: v2\nname: web\nversion: 1.0.0\n${chartYaml}`
        )
        writeFileSync(
            join(dir, "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: ${repoURL}
    chart: web
    targetRevision: ${version}
`
        )
        return { dir, chart: join(checkout, "chart") }
    }
    const application = (dir: string, repositories: Record<string, string> = {}) =>
        findReleases([dir], readFromDisk, undefined, { repositories }).find(
            (spec) => spec.name === "web" && spec.origin.startsWith("Argo CD")
        )!

    it("downloads a chart of the same name and version from another project", () => {
        const { dir } = workspace(
            "other",
            "https://charts.example.com",
            "https://git.example.com/team/web.git"
        )
        expect(application(dir).chart.kind).toBe("repository")
        expect(application(dir).origin).toBe("Argo CD Application")
    })

    it("takes the chart whose Chart.yaml names the repository as its home", () => {
        const { dir, chart } = workspace(
            "home",
            "https://charts.example.com",
            "https://git.example.com/team/web.git",
            "home: https://charts.example.com\n"
        )
        expect(application(dir).chart).toEqual({ kind: "directory", dir: chart })
        expect(application(dir).origin).toBe("Argo CD Application (chart from the workspace)")
    })

    it("takes the chart of a GitHub checkout for its registry on ghcr.io", () => {
        const { dir, chart } = workspace(
            "ghcr",
            "ghcr.io/example/charts",
            "git@github.com:example/web.git"
        )
        expect(application(dir).chart).toEqual({ kind: "directory", dir: chart })
    })

    it("takes the chart of the checkout that the repositories setting names", () => {
        const { dir, chart } = workspace(
            "setting",
            "https://charts.example.com",
            "https://git.example.com/team/web.git"
        )
        expect(application(dir, { "https://charts.example.com": join(dir, "web") }).chart).toEqual({
            kind: "directory",
            dir: chart
        })
    })

    it("fails a release whose download fails, whatever chart of that name the workspace holds", async () => {
        const loaded = async (dir: string) => {
            const discovery = await discover([dir], join(dir, "cache"), "/nonexistent/helm")
            const byOrigin = ({ spec }: { spec: ReleaseSpec }) => spec.origin.startsWith("Argo CD")
            return {
                release: discovery.releases.find(byOrigin),
                failure: discovery.failures.find(byOrigin)
            }
        }
        const other = await loaded(
            workspace(
                "other-fallback",
                "https://charts.example.com",
                "https://git.example.com/team/web.git",
                "",
                "2.0.0"
            ).dir
        )
        expect(other.release).toBeUndefined()
        expect(other.failure).toBeDefined()

        const home = workspace(
            "home-fallback",
            "https://charts.example.com",
            "https://git.example.com/team/web.git",
            "home: https://charts.example.com\n",
            "2.0.0"
        )
        const published = await loaded(home.dir)
        expect(published.release).toBeUndefined()
        expect(published.failure).toBeDefined()
    })

    describe("the downloads that discovery reports", () => {
        /** A helm whose `pull` writes a chart `web` 1.0.0 into the folder after `--untardir`. */
        const pullingHelm = join(root, "pulling-helm")
        writeFileSync(
            pullingHelm,
            [
                "#!/usr/bin/env bash",
                'while [ $# -gt 0 ]; do [ "$1" = --untardir ] && dir="$2"; shift; done',
                'mkdir -p "$dir/web"',
                "printf 'apiVersion: v2\\nname: web\\nversion: 1.0.0\\n' > \"$dir/web/Chart.yaml\"",
                ""
            ].join("\n"),
            { mode: 0o755 }
        )
        const reported = async (dir: string, helmPath: string) => {
            const events: string[] = []
            await discover([dir], join(dir, "cache"), helmPath, {
                onActivity: (activity, phase) =>
                    events.push(`${phase} ${activity.kind} ${activity.name}`)
            })
            return events
        }

        it("reports a download around the pull and nothing once the chart sits in the cache", async () => {
            const { dir } = workspace(
                "download-reported",
                "registry.example.com/charts",
                "https://git.example.com/team/web.git"
            )
            expect(await reported(dir, pullingHelm)).toEqual([
                "start download web 1.0.0",
                "end download web 1.0.0"
            ])
            expect(await reported(dir, pullingHelm)).toEqual([])
        })

        it("reports a failed download once and nothing while the failure holds", async () => {
            const { dir } = workspace(
                "download-failed",
                "registry.example.com/charts",
                "https://git.example.com/team/web.git"
            )
            expect(await reported(dir, "false")).toEqual([
                "start download web 1.0.0",
                "end download web 1.0.0"
            ])
            expect(await reported(dir, "false")).toEqual([])
        })

        it("reports a range as resolving under the range as written, since helm names the version once the pull ends", async () => {
            const { dir } = workspace(
                "range-reported",
                "registry.example.com/charts",
                "https://git.example.com/team/web.git",
                "",
                "^1.0.0"
            )
            expect(await reported(dir, pullingHelm)).toEqual([
                "start resolve web ^1.0.0",
                "end resolve web ^1.0.0"
            ])
            expect(await reported(dir, pullingHelm)).toEqual([])
        })

        it("reports a chart without a version as resolving its latest version", async () => {
            const { dir } = workspace(
                "latest-reported",
                "registry.example.com/charts",
                "https://git.example.com/team/web.git",
                "",
                '""'
            )
            expect(await reported(dir, pullingHelm)).toEqual([
                "start resolve web (latest)",
                "end resolve web (latest)"
            ])
        })
    })
})

describe("publishedBy", () => {
    it("matches the pages and registries of a forge to its projects", () => {
        expect(
            publishedBy("https://example.github.io/charts", "https://github.com/example/charts.git")
        ).toBe(true)
        expect(
            publishedBy(
                "https://raw.githubusercontent.com/example/web/gh-pages",
                "git@github.com:example/web.git"
            )
        ).toBe(true)
        expect(publishedBy("oci://ghcr.io/example/charts", "https://github.com/example/web")).toBe(
            true
        )
        expect(publishedBy("https://team.gitlab.io/web", "https://gitlab.com/team/web.git")).toBe(
            true
        )
        expect(
            publishedBy("registry.gitlab.com/team/web/charts", "https://gitlab.com/team/web")
        ).toBe(true)
        expect(
            publishedBy(
                "https://git.example.com/team/charts",
                "ssh://git@git.example.com:2222/team/web.git"
            )
        ).toBe(true)
    })

    it("matches no other owner and no sibling host", () => {
        expect(publishedBy("oci://ghcr.io/example/charts", "https://github.com/other/web")).toBe(
            false
        )
        expect(publishedBy("https://charts.example.com", "https://git.example.com/team/web")).toBe(
            false
        )
        expect(publishedBy("https://github.com/example", "https://gitlab.com/example/web")).toBe(
            false
        )
    })
})

describe.skipIf(!hasHelm)("discover with a chart that renders ApplicationSets", () => {
    const template = join(RENDERED_SETS, "charts", "platform", "templates", "sets.yaml")

    it("reads the Applications of a rendered ApplicationSet at template.metadata.name", async () => {
        const discovery = await discover([RENDERED_SETS], CACHE, "helm")
        const generated = discovery.releases.filter(
            (release) => release.spec.origin === "Argo CD ApplicationSet rendered by a chart"
        )
        expect(generated.map((release) => release.spec.name).sort()).toEqual([
            "web-dev",
            "web-prod"
        ])
        const prod = generated.find((release) => release.spec.name === "web-prod")!
        expect(prod.spec.appFile).toBe(template)
        expect(prod.spec.appLine).toBe(15)
        expect(prod.spec.parent?.name).toBe("platform")
        expect(prod.trace.layers.map((layer) => layer.label)).toContain("values-prod.yaml")
    })

    it("names why a rendered ApplicationSet yields no Application on the release that renders it", async () => {
        const discovery = await discover([RENDERED_SETS], CACHE, "helm")
        const platform = discovery.releases.find((release) => release.spec.name === "platform")!
        expect(platform.problems).toEqual([
            "ApplicationSet previews, generator 0: the pullRequest generator reads state outside the workspace (templates/sets.yaml)"
        ])
    })

    it("places the Applications of a rendered ApplicationSet at the release that renders it where the template does not parse", async () => {
        const readText = (fsPath: string) =>
            fsPath === template ? "spec: [\n" : readFromDisk(fsPath)
        const discovery = await discover([RENDERED_SETS], CACHE, "helm", { readText })
        const platform = discovery.releases.find((release) => release.spec.name === "platform")!
        const prod = discovery.releases.find((release) => release.spec.name === "web-prod")!
        expect(prod.spec.appFile).toBe(platform.spec.appFile)
        expect(prod.spec.appLine).toBe(platform.spec.appLine)
    })
})

describe("the notes of the readers", () => {
    const root = mkdtempSync(join(tmpdir(), "notes-test-"))
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("hands back each ApplicationSet generator that yields no release with its file and line", async () => {
        const fsPath = join(root, "set.yaml")
        writeFileSync(
            fsPath,
            `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: previews
spec:
  generators:
    - pullRequest:
        github:
          owner: example
  template:
    metadata:
      name: "preview-{{number}}"
    spec:
      source:
        repoURL: https://example.com/web.git
        path: chart
        helm:
          releaseName: web
`
        )
        const discovery = await discover([root], join(root, "cache"), "/nonexistent/helm")
        expect(
            discovery.notes.map(({ fsPath, start, message }) => ({
                fsPath,
                line: start.line,
                message
            }))
        ).toEqual([
            {
                fsPath,
                line: 6,
                message:
                    "ApplicationSet previews, generator 0: the pullRequest generator reads state outside the workspace"
            }
        ])
    })

    it.each([
        ["gitops", GITOPS],
        ["packaged", PACKAGED],
        ["nested", NESTED]
    ])(
        "hands back no note and no log for the %s workspace, whose releases all read",
        async (_, dir) => {
            const discovery = await discover([dir], join(root, "cache"), "/nonexistent/helm")
            expect(discovery.notes).toEqual([])
            expect(discovery.logs).toEqual([])
        }
    )

    it("logs a reader that fails with its file and name, and goes on with the other readers", async () => {
        const failingReader: SourceReader = () => {
            throw new Error("unexpected node")
        }
        const discovery = await discover([GITOPS], join(root, "cache"), "/nonexistent/helm", {
            readers: [failingReader]
        })
        expect(discovery.releases.length).toBeGreaterThan(0)
        expect(discovery.logs.length).toBeGreaterThan(0)
        for (const { fsPath, message } of discovery.logs) {
            expect(fsPath.startsWith(GITOPS)).toBe(true)
            expect(message).toBe("failingReader failed: unexpected node")
        }
    })

    it("hands back a YAML error of a HelmRelease as a log, without a note", async () => {
        const dir = join(root, "broken")
        mkdirSync(dir)
        const fsPath = join(dir, "release.yaml")
        writeFileSync(
            fsPath,
            "apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata:\n  name: web\nspec:\n  values:\n    replicas: 1\n     image: web\n"
        )
        const discovery = await discover([dir], join(root, "cache"), "/nonexistent/helm")
        expect(discovery.notes).toEqual([])
        expect(discovery.logs.map(({ fsPath, start }) => ({ fsPath, line: start.line }))).toEqual([
            { fsPath, line: 6 }
        ])
    })

    it.each(["Application", "ApplicationSet"])(
        "hands back a YAML error of an Argo CD %s as a log, without a note",
        async (kind) => {
            const dir = join(root, `broken-${kind}`)
            mkdirSync(dir)
            const fsPath = join(dir, "app.yaml")
            writeFileSync(
                fsPath,
                `apiVersion: argoproj.io/v1alpha1\nkind: ${kind}\nmetadata:\n  name: web\nspec:\n  destination:\n    namespace: web\n     server: https://kubernetes.default.svc\n`
            )
            const discovery = await discover([dir], join(root, "cache"), "/nonexistent/helm")
            expect(discovery.notes).toEqual([])
            expect(
                discovery.logs.map(({ fsPath, start, message }) => ({
                    fsPath,
                    line: start.line,
                    message
                }))
            ).toEqual([
                {
                    fsPath,
                    line: 6,
                    message: expect.stringMatching(`^the ${kind} holds a YAML error: `)
                }
            ])
        }
    )
})

describe("a chart that does not load", () => {
    const root = mkdtempSync(join(tmpdir(), "helm-values-lens-unloaded-"))
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    /** Writes the chart `web` with the file `name` in its `charts/` folder and reads the workspace, which holds `web` alone. */
    async function failureWith(name: string, text: string) {
        const dir = mkdtempSync(join(root, "workspace-"))
        const web = join(dir, "web")
        mkdirSync(join(web, "charts", "cache"), { recursive: true })
        writeFileSync(join(web, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
        writeFileSync(join(web, "charts", name), text)
        const discovery = await discover([dir], join(dir, "cache"), "/nonexistent/helm")
        expect(discovery.failures).toHaveLength(1)
        return {
            chartsDir: join(web, "charts"),
            unpacked: join(dir, "cache", "dependencies"),
            failure: discovery.failures[0]!
        }
    }

    it("names the Chart.yaml that does not parse, and keeps the lines below the error", async () => {
        const { chartsDir, failure } = await failureWith(
            "cache/Chart.yaml",
            "apiVersion: v2\nname: cache\nname: store\nversion: 1.0.0\n"
        )
        expect(failure.reason).toBe(
            `${join(chartsDir, "cache", "Chart.yaml")} does not parse: Map keys must be unique at line 3, column 1:`
        )
        expect(failure.details).toEqual(["name: cache", "name: store", "^"])
    })

    it("names the archive that did not unpack and keeps the cause that tar prints below it", async () => {
        const { failure, unpacked } = await failureWith("cache-1.0.0.tgz", "not an archive")
        expect(failure.reason).toMatch(/cache-1\.0\.0\.tgz did not unpack:$/)
        expect(failure.details.join("\n")).toMatch(/not in gzip format/)
        expect(readdirSync(unpacked)).toEqual([])
    })

    it("names a missing tar and leaves no folder that would count as unpacked", async () => {
        const path = process.env.PATH
        process.env.PATH = ""
        try {
            const { failure, unpacked } = await failureWith("cache-1.0.0.tgz", "not an archive")
            expect(failure.reason).toMatch(/^tar did not start/)
            expect(readdirSync(unpacked)).toEqual([])
        } finally {
            process.env.PATH = path
        }
    })
})
