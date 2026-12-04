import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type GitCacheReads, missingCheckoutReason, readApplications } from "../src/argo"
import { readApplicationSetsWithSkips } from "../src/sources/applicationSet"
import { readFluxHelmReleases } from "../src/sources/flux"
import { checkoutsOf, findReleases, loadRelease } from "../src/workspace"

const URL = "https://git.example.com/team/web.git"
const NO_HELM = "/nonexistent/helm"

/** Runs git in `dir` without the Git config of the machine. */
function git(dir: string, ...args: string[]): string {
    return execFileSync(
        "git",
        [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
            ...args
        ],
        {
            cwd: dir,
            encoding: "utf8",
            env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
        }
    ).trim()
}

/** Changes a file of the checkout and commits it. */
function commit(dir: string, text: string): string {
    writeFileSync(join(dir, "chart", "values.yaml"), `replicas: ${text}\n`)
    git(dir, "add", ".")
    git(dir, "commit", "-q", "-m", text)
    return git(dir, "rev-parse", "HEAD")
}

/** An Application that renders the chart of the checkout at `revision`. */
function application(revision: string): string {
    return `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: ${URL}
    path: chart
    targetRevision: "${revision}"
    helm:
      valueFiles:
        - values.yaml
`
}

/** A Flux GitRepository `web` of the checkout, with `ref` as its `spec.ref` where given. */
function gitRepository(ref: string | undefined): string {
    return `apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: web
  namespace: flux-system
spec:
  url: ${URL}
${ref === undefined ? "" : `  ref: ${ref}\n`}`
}

const helmRelease = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: flux-system
spec:
  chart:
    spec:
      chart: ./chart
      sourceRef:
        kind: GitRepository
        name: web
`

const helmChart = `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmChart
metadata:
  name: web
  namespace: flux-system
spec:
  chart: ./chart
  sourceRef:
    kind: GitRepository
    name: web
`

/** An ApplicationSet whose git generator lists the directories at `path` of the checkout at `revision`. */
function applicationSet(revision: string, path: string, targetRevision = "main"): string {
    return applicationSetOf(
        `    - git:
        repoURL: ${URL}
        revision: "${revision}"
        directories:
          - path: ${path}`,
        "{{path.basename}}",
        targetRevision
    )
}

/** An ApplicationSet with `generators` whose template renders the chart of each directory. */
function applicationSetOf(generators: string, name: string, targetRevision = "main"): string {
    return `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: web
spec:
  generators:
${generators}
  template:
    metadata:
      name: "${name}"
    spec:
      source:
        repoURL: ${URL}
        path: "{{path}}"
        targetRevision: ${targetRevision}
        helm:
          valueFiles:
            - values.yaml
`
}

const chartRefRelease = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: flux-system
spec:
  chartRef:
    kind: HelmChart
    name: web
`

describe("targetRevision against the checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "revision-test-"))
    const web = join(root, "web")
    const index = { files: [], charts: [], dirs: [], checkouts: [] }
    let first = ""
    let second = ""
    beforeAll(() => {
        mkdirSync(join(web, "chart"), { recursive: true })
        writeFileSync(
            join(web, "chart", "Chart.yaml"),
            "apiVersion: v2\nname: web\nversion: 1.0.0\n"
        )
        git(web, "init", "-q", "-b", "main")
        first = commit(web, "1")
        git(web, "tag", "-a", "v1.0.0", "-m", "v1.0.0")
        git(web, "tag", "v1.0.1")
        second = commit(web, "2")
    })
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    const problems = (text: string, checkout = web) =>
        readApplications(join(root, "app.yaml"), text, checkoutsOf(index, { [URL]: checkout }))[0]!
            .problems ?? []

    it("names the setting for the Git cache only where the cache does not read that source", () => {
        const reading = (gitCache: GitCacheReads) =>
            Object.assign(checkoutsOf(index, { [URL]: web }), { gitCache })
        expect(
            readApplications(join(root, "app.yaml"), application("v1.0.0"), reading("cache"))[0]!
                .problems
        ).toEqual(["targetRevision v1.0.0 differs from the branch main checked out in web"])
        expect(
            readApplications(join(root, "app.yaml"), application("v1.0.0"), reading("missing"))[0]!
                .problems
        ).toEqual([
            "targetRevision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        for (const gitCache of ["missing", "cache"] as const)
            expect(
                missingCheckoutReason(reading(gitCache), "https://example.com/api.git", {
                    tool: "argo",
                    revision: ""
                })
            ).toBe("https://example.com/api.git is not checked out in the workspace")
    })

    it("names no problem where the revision names what the checkout holds", () => {
        expect(problems(application("main"))).toEqual([])
        expect(problems(application("refs/heads/main"))).toEqual([])
        expect(problems(application(""))).toEqual([])
        expect(problems(application("HEAD"))).toEqual([])
        expect(problems(application(second))).toEqual([])
        expect(problems(application(second.slice(0, 8)))).toEqual([])
    })

    it("names the tag, the commit or the constraint that differs from the branch", () => {
        expect(problems(application("v1.0.0"))).toEqual([
            "targetRevision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        expect(problems(application(first))).toEqual([
            `targetRevision ${first} differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache.`
        ])
        expect(problems(application("v1.0.*"))).toEqual([
            "targetRevision v1.0.* (v1.0.1) differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
    })

    it("names no problem with the revision check turned off", () => {
        const unchecked = checkoutsOf(index, { [URL]: web }, [], false)
        const [spec] = readApplications(join(root, "app.yaml"), application("v1.0.0"), unchecked)
        expect(spec!.problems ?? []).toEqual([])
    })

    it("stays silent about a branch that the checkout never fetched", () => {
        expect(problems(application("release-2"))).toEqual([])
    })

    it("reads a new commit on the branch in the next discovery", () => {
        const text = application(second)
        expect(problems(text)).toEqual([])
        commit(web, "3")
        expect(problems(text)).toEqual([
            `targetRevision ${second} differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache.`
        ])
        git(web, "reset", "-q", "--hard", second)
    })

    it("names the tag of a detached HEAD, with its refs packed", () => {
        git(web, "checkout", "-q", "v1.0.0")
        try {
            git(web, "gc", "-q")
            expect(problems(application("v1.0.0"))).toEqual([])
            expect(problems(application("main"))).toEqual([
                "targetRevision main differs from the tag v1.0.0 checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ])
        } finally {
            git(web, "checkout", "-q", "main")
        }
    })

    it("reads the branch of a worktree and the refs it shares", () => {
        const feature = join(root, "web-feature")
        git(web, "worktree", "add", "-q", "-b", "feature", feature)
        commit(feature, "feature")
        expect(problems(application("feature"), feature)).toEqual([])
        expect(problems(application("main"), feature)).toEqual([
            "targetRevision main differs from the branch feature checked out in web-feature. To render that revision, set helmValuesLens.gitSources to cache."
        ])
    })

    it("compares the revision of a ref source that a values file reads", () => {
        const text = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  sources:
    - repoURL: https://charts.example.com
      chart: web
      targetRevision: 1.0.0
      helm:
        valueFiles:
          - $values/chart/values.yaml
    - repoURL: ${URL}
      targetRevision: v1.0.0
      ref: values
`
        expect(problems(text)).toEqual([
            "$values: targetRevision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
    })

    /** The problems of a Flux HelmRelease whose chart comes from the GitRepository `web` with `ref` as its `spec.ref`. */
    const fluxProblems = (ref: string | undefined, release = helmRelease, checkRevisions = true) =>
        readFluxHelmReleases(
            { fsPath: join(root, "release.yaml"), text: release },
            {
                files: [
                    { fsPath: join(root, "repository.yaml"), text: gitRepository(ref) },
                    { fsPath: join(root, "chart.yaml"), text: helmChart }
                ],
                checkoutOf: checkoutsOf(index, { [URL]: web }, [], checkRevisions)
            }
        )[0]!.problems ?? []

    it("compares spec.ref of a Flux GitRepository, the strongest field first", () => {
        expect(fluxProblems("{ branch: main }")).toEqual([])
        expect(fluxProblems("{ name: refs/heads/main }")).toEqual([])
        expect(fluxProblems(`{ branch: release-2, commit: ${second} }`)).toEqual([])
        expect(fluxProblems("{ tag: v1.0.0 }")).toEqual([
            "spec.ref.tag v1.0.0 of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        expect(fluxProblems("{ name: refs/tags/v1.0.0 }")).toEqual([
            "spec.ref.name refs/tags/v1.0.0 of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        expect(fluxProblems(`{ branch: main, commit: ${first} }`)).toEqual([
            `spec.ref.commit ${first} of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache.`
        ])
        expect(fluxProblems("{ branch: main, semver: 1.0.x }")).toEqual([
            "spec.ref.semver 1.0.x (v1.0.1) of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
        expect(fluxProblems("{ tag: v1.0.0, semver: 1.0.x }")).toEqual([
            "spec.ref.tag v1.0.0 of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
    })

    it("names no problem through findReleases with the revision check turned off", () => {
        const apps = join(root, "apps")
        mkdirSync(apps, { recursive: true })
        writeFileSync(join(apps, "web.yaml"), application("v1.0.0"))
        const problemsOf = (checkRevisions: boolean) =>
            findReleases([apps], undefined, undefined, {
                repositories: { [URL]: web },
                checkRevisions
            }).find((spec) => spec.origin.startsWith("Argo CD"))!.problems ?? []
        expect(problemsOf(true)).toHaveLength(1)
        expect(problemsOf(false)).toEqual([])
    })

    it("takes a Flux tag from the tags alone and a version from the tags of three parts", () => {
        git(web, "branch", "v2", first)
        git(web, "tag", "v1.1", second)
        try {
            expect(fluxProblems("{ tag: v2 }")).toEqual([])
            expect(fluxProblems("{ branch: v2 }")).toEqual([
                "spec.ref.branch v2 of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ])
            expect(fluxProblems('{ semver: ">=1.0.0" }')).toEqual([
                "spec.ref.semver >=1.0.0 (v1.0.1) of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ])
        } finally {
            git(web, "branch", "-D", "v2")
            git(web, "tag", "-d", "v1.1")
        }
    })

    it("compares a GitRepository without spec.ref with the branch master", () => {
        expect(fluxProblems(undefined)).toEqual([])
        git(web, "branch", "master", first)
        try {
            expect(fluxProblems(undefined)).toEqual([
                "the default branch master of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ])
        } finally {
            git(web, "branch", "-D", "master")
        }
    })

    it("compares the GitRepository of a HelmChart that chartRef names", () => {
        expect(fluxProblems("{ tag: v1.0.0 }", chartRefRelease)).toEqual([
            "spec.ref.tag v1.0.0 of the GitRepository web differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        ])
    })

    it("names no Flux problem with the revision check turned off", () => {
        expect(fluxProblems("{ tag: v1.0.0 }", helmRelease, false)).toEqual([])
    })

    const setReadingOf = (text: string, checkRevisions = true) =>
        readApplicationSetsWithSkips(
            { fsPath: join(root, "set.yaml"), text },
            { files: [], checkoutOf: checkoutsOf(index, { [URL]: web }, [], checkRevisions) }
        )
    const setReading = (revision: string, path = "chart", checkRevisions = true) =>
        setReadingOf(applicationSet(revision, path), checkRevisions)

    it("compares the revision of an ApplicationSet git generator on each Application", () => {
        expect(setReading("v1.0.0").releases.map((spec) => spec.problems)).toEqual([
            [
                "git generator revision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ]
        ])
        expect(setReading("main").releases.map((spec) => spec.problems)).toEqual([undefined])
        expect(setReading("v1.0.0", "chart", false).releases.map((spec) => spec.problems)).toEqual([
            undefined
        ])
    })

    it("puts the revision problem of a matrix on the Applications of that revision alone", () => {
        const matrix = applicationSetOf(
            `    - matrix:
        generators:
          - list:
              elements:
                - rev: v1.0.0
                - rev: main
          - git:
              repoURL: ${URL}
              revision: "{{rev}}"
              directories:
                - path: chart`,
            "{{rev}}-{{path.basename}}"
        )
        const releases = setReadingOf(matrix).releases
        expect(releases.map((spec) => [spec.name, spec.problems])).toEqual([
            [
                "v1.0.0-chart",
                [
                    "git generator revision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
                ]
            ],
            ["main-chart", undefined]
        ])
    })

    it("names a revision once where the generator and targetRevision agree", () => {
        const text = applicationSet("v1.0.0", "chart", "v1.0.0")
        expect(setReadingOf(text).releases.map((spec) => spec.problems)).toEqual([
            [
                "targetRevision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
            ]
        ])
    })

    it("logs the revision of a git generator that yields no Application", () => {
        expect(setReading("v1.0.0", "missing").skips.map((skip) => skip.message)).toEqual([
            `ApplicationSet web, generator 0: git generator revision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache.`
        ])
    })

    it("puts the problem into the release", async () => {
        const [spec] = readApplications(
            join(root, "app.yaml"),
            application("v1.0.0"),
            checkoutsOf(index, { [URL]: web })
        )
        const release = await loadRelease(spec!, join(root, "cache"), NO_HELM)
        expect(release.problems).toContain(
            "targetRevision v1.0.0 differs from the branch main checked out in web. To render that revision, set helmValuesLens.gitSources to cache."
        )
    })
})
