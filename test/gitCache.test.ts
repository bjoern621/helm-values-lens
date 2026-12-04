import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { PULL_RETRY_DELAY_MS, safeName } from "../src/diskCache"
import { type GitCacheReads, normalizeRepoURL } from "../src/argo"
import {
    GIT_FETCH_INTERVAL_MS,
    GIT_LOCK_RETRY_DELAY_MS,
    GitCache,
    type GitAnswer,
    gitReason,
    isLockClash
} from "../src/gitCache"
import type { Log } from "../src/log"
import { ProgramMissingError, ProgramTimeoutError } from "../src/process"
import { type MirrorRefs, resolveRevision, revisionName } from "../src/revision"
import { discover } from "../src/workspace"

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

/** Writes the values of the chart in `dir`, commits them and hands back the commit. */
function commit(dir: string, replicas: number): string {
    writeFileSync(join(dir, "chart", "values.yaml"), `replicas: ${replicas}\n`)
    git(dir, "add", ".")
    git(dir, "commit", "-q", "-m", `replicas ${replicas}`)
    return git(dir, "rev-parse", "HEAD")
}

/** A log that keeps each line, to tell which git commands ran. */
function recording(): Log & { lines: string[] } {
    const lines: string[] = []
    const keep = (line: string) => void lines.push(line)
    return { lines, info: keep, warn: keep, debug: keep }
}

function replicasIn(answer: GitAnswer): string {
    if (answer.kind !== "ready") throw new Error(`expected a ready answer, got ${answer.kind}`)
    return readFileSync(join(answer.dir, "chart", "values.yaml"), "utf8").trim()
}

const A = "a".repeat(40)
const B = "b".repeat(40)
const C = "c".repeat(40)
const D = "d".repeat(40)

describe("resolveRevision", () => {
    const refs: MirrorRefs = {
        head: "refs/heads/main",
        commits: new Map([
            ["refs/heads/main", A],
            ["refs/heads/next", B],
            ["refs/tags/v1.0.0", C],
            ["refs/tags/v1.1.0", D]
        ])
    }
    const argo = (revision: string) => resolveRevision({ tool: "argo", revision }, refs)

    it("takes HEAD of the remote for an empty revision and HEAD", () => {
        expect(argo("")).toEqual({ commit: A })
        expect(argo("HEAD")).toEqual({ commit: A })
    })

    it("takes a branch or a tag by its short or full name", () => {
        expect(argo("next")).toEqual({ commit: B })
        expect(argo("refs/heads/next")).toEqual({ commit: B })
        expect(argo("v1.0.0")).toEqual({ commit: C })
    })

    it("takes the highest tag that a constraint matches", () => {
        expect(argo("^1.0.0")).toEqual({ commit: D })
        expect(argo("~1.0.0")).toEqual({ commit: C })
    })

    it("takes a full commit as written and the start of one for the mirror to complete", () => {
        expect(argo(A.toUpperCase())).toEqual({ commit: A })
        expect(argo("abc1234")).toEqual({ abbreviated: "abc1234" })
    })

    it("names nothing for a revision that matches no ref and no commit", () => {
        expect(argo("feature")).toBeUndefined()
        expect(argo("refs/next")).toBeUndefined()
    })

    it("takes the strongest field of a Flux spec.ref", () => {
        const flux = (ref: Record<string, string>) => resolveRevision({ tool: "flux", ref }, refs)
        expect(flux({ commit: B, tag: "v1.0.0" })).toEqual({ commit: B })
        expect(flux({ tag: "v1.0.0", semver: ">=1.0.0", branch: "next" })).toEqual({ commit: C })
        expect(flux({ semver: ">=1.0.0", branch: "next" })).toEqual({ commit: D })
        expect(flux({ name: "refs/heads/next" })).toEqual({ commit: B })
        expect(flux({ branch: "next" })).toEqual({ commit: B })
    })

    it("takes the branch master for a Flux spec.ref without a field", () => {
        expect(resolveRevision({ tool: "flux", ref: {} }, refs)).toBeUndefined()
        const withMaster = { ...refs, commits: new Map([["refs/heads/master", A]]) }
        expect(resolveRevision({ tool: "flux", ref: {} }, withMaster)).toEqual({ commit: A })
    })
})

describe("gitReason", () => {
    it("points a refused sign-in at the credential helper and the SSH agent", () => {
        const reason = gitReason({
            stderr: "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled\n"
        })
        expect(reason).toContain("credential helper")
        expect(reason).toContain("SSH agent")
    })

    it("names the first fatal line that git wrote for any other failure", () => {
        expect(
            gitReason({
                stderr: "Cloning into bare repository...\nfatal: 'x' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n"
            })
        ).toBe("'x' does not appear to be a git repository")
    })

    it("names the timeout of the command that got killed", () => {
        expect(gitReason(new ProgramTimeoutError(60_000, "", ""))).toBe("no answer within 60 s")
    })

    it("names a git that did not start without the name of the error", () => {
        expect(gitReason(new ProgramMissingError("git"))).toBe(
            "git did not start. Install it and put it on the PATH of VS Code."
        )
    })
})

describe("isLockClash", () => {
    const hint =
        "\n\nAnother git process seems to be running in this repository, or the lock file may be stale\n"

    it("tells a lock that another git process holds on the mirror, in each form that git fetch writes", () => {
        const refLock = {
            stderr: `error: cannot lock ref 'refs/heads/main': Unable to create '/cache/web/mirror.git/refs/heads/main.lock': File exists.${hint}`
        }
        const packedRefsLock = {
            stderr: `error: could not delete reference refs/heads/gone: Unable to create '/cache/web/mirror.git/packed-refs.lock': File exists.${hint}`
        }
        const movedRef = {
            stderr: `error: cannot lock ref 'refs/heads/main': is at ${A} but expected ${B}\n`
        }
        for (const error of [refLock, packedRefsLock, movedRef])
            expect(isLockClash(error)).toBe(true)
        expect(gitReason(refLock)).toContain("/cache/web/mirror.git/refs/heads/main.lock")
        expect(gitReason(movedRef)).toContain("refs/heads/main")
    })

    it("leaves every other failure to the remote", () => {
        expect(
            isLockClash({ stderr: "fatal: unable to access 'https://git.example.com/web.git/'\n" })
        ).toBe(false)
        expect(isLockClash(new Error("spawn git ENOENT"))).toBe(false)
    })
})

describe("GitCache", () => {
    let root: string
    let remote: string
    let url: string
    const commits: Record<string, string> = {}
    let now = Date.now()
    const clock = () => now

    beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), "git-cache-"))
        const work = join(root, "work")
        mkdirSync(join(work, "chart"), { recursive: true })
        git(work, "init", "-q", "-b", "main")
        writeFileSync(
            join(work, "chart", "Chart.yaml"),
            "apiVersion: v2\nname: web\nversion: 1.0.0\n"
        )
        commits.v1 = commit(work, 1)
        git(work, "tag", "-a", "v1.0.0", "-m", "v1.0.0")
        commits.main = commit(work, 2)
        git(work, "switch", "-q", "-c", "next")
        commits.next = commit(work, 3)
        git(work, "switch", "-q", "main")
        remote = join(root, "remote.git")
        git(root, "clone", "-q", "--bare", work, remote)
        url = `file://${remote}`
    })

    afterAll(() => rmSync(root, { recursive: true, force: true }))

    it("clones once and writes out a tag, a branch and a commit, each into the folder of its commit", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const log = recording()
        const tag = { tool: "argo", revision: "v1.0.0" } as const
        const branch = { tool: "argo", revision: "next" } as const
        const sha = { tool: "argo", revision: commits.main! } as const
        for (const revision of [tag, branch, sha])
            expect(cache.lookup(url, revision).kind).toBe("pending")
        await cache.fetchPending(log)
        expect(replicasIn(cache.lookup(url, tag))).toBe("replicas: 1")
        expect(replicasIn(cache.lookup(url, branch))).toBe("replicas: 3")
        expect(replicasIn(cache.lookup(url, sha))).toBe("replicas: 2")
        expect(log.lines.filter((line) => line.startsWith("Cloning"))).toHaveLength(1)
        expect(log.lines).toContain(`remote: v1.0.0 resolved to ${commits.v1}`)
        const answer = cache.lookup(url, tag)
        expect(answer.kind === "ready" && cache.commitOf(join(answer.dir, "chart"))).toMatchObject({
            url,
            commit: commits.v1
        })
        expect(cache.commitOf(join(root, "cache"))).toBeUndefined()
        expect(cache.commitOf(join(root, "remote", "chart"))).toBeUndefined()
    })

    it("reuses the mirror and the commit folders after a restart, without fetching within the interval", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const log = recording()
        const tag = { tool: "argo", revision: "v1.0.0" } as const
        expect(cache.lookup(url, tag).kind).toBe("pending")
        await cache.fetchPending(log)
        expect(replicasIn(cache.lookup(url, tag))).toBe("replicas: 1")
        expect(log.lines.filter((line) => /^(Cloning|Fetching)/.test(line))).toEqual([])
    })

    it("fetches a revision that the mirror lacks, within the interval as well", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const work = join(root, "work")
        git(work, "tag", "v2.0.0", commits.next!)
        git(work, "push", "-q", remote, "v2.0.0")
        const log = recording()
        const revision = { tool: "argo", revision: "v2.0.0" } as const
        expect(cache.lookup(url, revision).kind).toBe("pending")
        await cache.fetchPending(log)
        expect(replicasIn(cache.lookup(url, revision))).toBe("replicas: 3")
        expect(log.lines.filter((line) => line.startsWith("Fetching"))).toHaveLength(1)
    })

    it("moves a branch on once the interval has passed and a discovery asks for a refresh", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const branch = { tool: "argo", revision: "next" } as const
        cache.lookup(url, branch)
        await cache.fetchPending()
        expect(replicasIn(cache.lookup(url, branch))).toBe("replicas: 3")
        const work = join(root, "work")
        git(work, "switch", "-q", "next")
        commit(work, 4)
        git(work, "push", "-q", remote, "next")
        git(work, "switch", "-q", "main")
        // Within the interval and without a refresh, the answer stays.
        expect(replicasIn(cache.lookup(url, branch, true))).toBe("replicas: 3")
        now += GIT_FETCH_INTERVAL_MS
        expect(replicasIn(cache.lookup(url, branch))).toBe("replicas: 3")
        expect(cache.lookup(url, branch, true).kind).toBe("pending")
        await cache.fetchPending()
        expect(replicasIn(cache.lookup(url, branch))).toBe("replicas: 4")
    })

    it("names a revision that the remote lacks", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const revision = { tool: "argo", revision: "v9.0.0" } as const
        cache.lookup(url, revision)
        await cache.fetchPending()
        expect(cache.lookup(url, revision)).toEqual({
            kind: "failed",
            reason: `${url} has no branch, tag or commit that v9.0.0 names`
        })
    })

    it("clones no URL that carries a password", () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const answer = cache.lookup("https://ci:secret@git.example.com/team/web.git", {
            tool: "argo",
            revision: "main"
        })
        expect(answer.kind).toBe("failed")
        expect(answer.kind === "failed" && answer.reason).not.toContain("secret")
        expect(cache.hasPending()).toBe(false)
    })

    it("tries a remote out of reach once per retry delay, and again after forget", async () => {
        const cache = new GitCache(join(root, "cache"), clock)
        const missing = `file://${join(root, "missing.git")}`
        const revision = { tool: "argo", revision: "main" } as const
        const log = recording()
        expect(cache.lookup(missing, revision).kind).toBe("pending")
        await cache.fetchPending(log)
        const failed = cache.lookup(missing, revision)
        expect(failed.kind).toBe("failed")
        expect(failed.kind === "failed" && failed.reason).toMatch(
            /did not clone: .*Last try at \d\d:\d\d\. Reload Releases tries again\.$/
        )
        expect(log.lines.filter((line) => line.startsWith("Cloning"))).toHaveLength(1)

        // A new window reads the failure from disk and waits as well.
        const restarted = new GitCache(join(root, "cache"), clock)
        now += PULL_RETRY_DELAY_MS / 2
        expect(restarted.lookup(missing, revision).kind).toBe("failed")

        restarted.forget()
        expect(restarted.lookup(missing, revision).kind).toBe("pending")
    })
})

describe("GitCache against a remote that changes", () => {
    let root: string
    let work: string
    let remote: string
    let url: string
    let now = Date.now()
    const clock = () => now

    /** A remote whose branch `main` holds 1 replica and `trunk` 2, each in its own commit, with HEAD at `main`. */
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "git-cache-remote-"))
        work = join(root, "work")
        mkdirSync(join(work, "chart"), { recursive: true })
        git(work, "init", "-q", "-b", "main")
        writeFileSync(
            join(work, "chart", "Chart.yaml"),
            "apiVersion: v2\nname: web\nversion: 1.0.0\n"
        )
        commit(work, 1)
        git(work, "switch", "-q", "-c", "trunk")
        commit(work, 2)
        git(work, "switch", "-q", "main")
        remote = join(root, "remote.git")
        git(root, "clone", "-q", "--bare", work, remote)
        url = `file://${remote}`
    })

    afterEach(() => rmSync(root, { recursive: true, force: true }))

    /** Clones the remote into a cache at `cacheRoot`, then moves `main` of the remote on to 5 replicas and the clock past the fetch interval. */
    async function mirrorBehind(cacheRoot: string): Promise<void> {
        const cache = new GitCache(cacheRoot, clock)
        cache.lookup(url, { tool: "argo", revision: "main" })
        await cache.fetchPending()
        commit(work, 5)
        git(work, "push", "-q", remote, "main")
        now += GIT_FETCH_INTERVAL_MS
    }

    /** The lock that git takes on `main` of the mirror while it moves the branch. */
    const mainLock = (cacheRoot: string) =>
        join(cacheRoot, safeName(normalizeRepoURL(url)), "mirror.git", "refs", "heads", "main.lock")

    it("fetches once another git process lets go of its lock on the mirror", async () => {
        const cacheRoot = join(root, "cache")
        await mirrorBehind(cacheRoot)
        writeFileSync(mainLock(cacheRoot), "")
        let waits = 0
        const cache = new GitCache(cacheRoot, clock, async () => {
            waits++
            rmSync(mainLock(cacheRoot))
        })
        const main = { tool: "argo", revision: "main" } as const
        expect(cache.lookup(url, main, true).kind).toBe("pending")
        await cache.fetchPending()
        expect(replicasIn(cache.lookup(url, main))).toBe("replicas: 5")
        expect(waits).toBe(1)
    })

    it("tries a mirror whose lock stays again after a short delay, reading the mirror as it stands meanwhile", async () => {
        const cacheRoot = join(root, "cache")
        await mirrorBehind(cacheRoot)
        writeFileSync(mainLock(cacheRoot), "")
        const main = { tool: "argo", revision: "main" } as const
        const cache = new GitCache(cacheRoot, clock, async () => undefined)
        cache.lookup(url, main, true)
        await cache.fetchPending()
        expect(replicasIn(cache.lookup(url, main, true))).toBe("replicas: 1")
        expect(cache.hasPending()).toBe(false)

        // A new window reads the delay from disk.
        const log = recording()
        const restarted = new GitCache(cacheRoot, clock, async () => undefined)
        restarted.lookup(url, main, true)
        await restarted.fetchPending(log)
        expect(log.lines.filter((line) => line.startsWith("Fetching"))).toEqual([])

        rmSync(mainLock(cacheRoot))
        now += GIT_LOCK_RETRY_DELAY_MS
        expect(GIT_LOCK_RETRY_DELAY_MS).toBeLessThan(PULL_RETRY_DELAY_MS)
        expect(restarted.lookup(url, main, true).kind).toBe("pending")
        await restarted.fetchPending()
        expect(replicasIn(restarted.lookup(url, main))).toBe("replicas: 5")
    })

    it("tries a clone that this machine refused to move into the cache again after a short delay", async () => {
        vi.resetModules()
        vi.doMock("../src/move", async (original) => ({
            ...(await original<typeof import("../src/move")>()),
            moveIfFree: () =>
                Promise.reject(
                    Object.assign(new Error("EPERM: operation not permitted, rename"), {
                        code: "EPERM"
                    })
                )
        }))
        try {
            const refusing = await import("../src/gitCache")
            const cacheRoot = join(root, "cache")
            const main = { tool: "argo", revision: "main" } as const
            const cache = new refusing.GitCache(cacheRoot, clock)
            cache.lookup(url, main)
            await cache.fetchPending()
            expect(cache.lookup(url, main).kind).toBe("failed")
            now += GIT_LOCK_RETRY_DELAY_MS
            const restarted = new refusing.GitCache(cacheRoot, clock)
            expect(restarted.lookup(url, main).kind).toBe("pending")
        } finally {
            vi.doUnmock("../src/move")
            vi.resetModules()
        }
    })

    describe("with a git that leaves the HEAD of a mirror as cloned", () => {
        // git 2.50 moves HEAD of a mirror on fetch. git 2.47 leaves it as cloned.
        beforeEach(() => {
            vi.stubEnv("GIT_CONFIG_COUNT", "1")
            vi.stubEnv("GIT_CONFIG_KEY_0", "remote.origin.followRemoteHEAD")
            vi.stubEnv("GIT_CONFIG_VALUE_0", "never")
        })

        afterEach(() => vi.unstubAllEnvs())

        it("follows a remote that makes another branch its default, for an empty revision and HEAD", async () => {
            const cache = new GitCache(join(root, "cache"), clock)
            const revisions = [
                { tool: "argo", revision: "" },
                { tool: "argo", revision: "HEAD" }
            ] as const
            for (const revision of revisions) cache.lookup(url, revision)
            await cache.fetchPending()
            for (const revision of revisions)
                expect(replicasIn(cache.lookup(url, revision))).toBe("replicas: 1")

            git(root, "--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/trunk")
            now += GIT_FETCH_INTERVAL_MS
            for (const revision of revisions)
                expect(cache.lookup(url, revision, true).kind).toBe("pending")
            await cache.fetchPending()
            for (const revision of revisions)
                expect(replicasIn(cache.lookup(url, revision))).toBe("replicas: 2")
        })
    })
})

describe("discovery with the Git cache", () => {
    let root: string
    let remote: string
    let url: string
    let v1: string
    let next: string

    beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), "git-sources-"))
        const work = join(root, "work")
        mkdirSync(join(work, "chart"), { recursive: true })
        git(work, "init", "-q", "-b", "main")
        writeFileSync(
            join(work, "chart", "Chart.yaml"),
            "apiVersion: v2\nname: web\nversion: 1.0.0\n"
        )
        v1 = commit(work, 1)
        git(work, "tag", "v1.0.0")
        commit(work, 2)
        git(work, "switch", "-q", "-c", "next")
        next = commit(work, 3)
        git(work, "switch", "-q", "main")
        remote = join(root, "remote.git")
        git(root, "clone", "-q", "--bare", work, remote)
        url = `file://${remote}`
        mkdirSync(join(root, "workspace", "apps"), { recursive: true })
    })

    afterAll(() => rmSync(root, { recursive: true, force: true }))

    /** An Application that renders the chart of the remote at `revision` with the values of `valuesRevision` from a ref source. */
    function writeApplication(revision: string, valuesRevision: string): void {
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  sources:
    - repoURL: ${url}
      path: chart
      targetRevision: ${revision}
      helm:
        valueFiles:
          - $values/chart/values.yaml
    - repoURL: ${url}
      targetRevision: ${valuesRevision}
      ref: values
`
        )
    }

    const run = (gitCache: GitCache | undefined, gitCacheReads: GitCacheReads = "cache") =>
        discover([join(root, "workspace")], join(root, "helm-cache"), NO_HELM, {
            ...(gitCache === undefined ? {} : { gitCache, gitCacheReads })
        })

    it("leaves a repository outside the workspace unloaded without the Git cache", async () => {
        writeApplication("v1.0.0", "next")
        const discovery = await run(undefined)
        expect(discovery.failures.map((failure) => failure.reason)).toEqual([
            `${url} is not checked out in the workspace. Open its checkout in the workspace, or set helmValuesLens.gitSources to missing.`
        ])
    })

    it("reads a repository outside the workspace from the cache under missing", async () => {
        writeApplication("v1.0.0", "next")
        const gitCache = new GitCache(join(root, "git"))
        const discovery = await run(gitCache, "missing")
        expect(discovery.failures).toEqual([])
        expect(gitCache.commitOf(discovery.releases[0]!.chart.dir)?.commit).toBe(v1)
    })

    it("keeps reading a checkout on another revision under missing, and names the setting that reads the revision", async () => {
        const checkout = join(root, "workspace", "web")
        git(root, "clone", "-q", url, checkout)
        try {
            writeApplication("v1.0.0", "main")
            const discovery = await run(new GitCache(join(root, "git")), "missing")
            const [release] = discovery.releases
            expect(release!.chart.dir).toBe(join(checkout, "chart"))
            expect(release!.spec.problems).toContainEqual(
                expect.stringMatching(
                    /^targetRevision v1\.0\.0 differs from .*\. To render that revision, set helmValuesLens\.gitSources to cache\.$/
                )
            )
        } finally {
            rmSync(checkout, { recursive: true, force: true })
        }
    })

    it("reads the chart and a ref source of a repository outside the workspace, each at its own revision", async () => {
        writeApplication("v1.0.0", "next")
        const gitCache = new GitCache(join(root, "git"))
        const discovery = await run(gitCache)
        expect(discovery.failures).toEqual([])
        const [release] = discovery.releases
        expect(gitCache.commitOf(release!.chart.dir)?.commit).toBe(v1)
        const valuesLayer = release!.spec.layers[0]!
        expect(valuesLayer.kind === "file" && gitCache.commitOf(valuesLayer.fsPath!)?.commit).toBe(
            next
        )
        expect(release!.spec.origin).toBe(
            `Argo CD Application (files of commit ${v1.slice(0, 7)} and ${next.slice(0, 7)} from the Git cache)`
        )
    })

    it("finds the chart of a source without a type field once the cache holds its folder", async () => {
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: ${url}
    path: chart
    targetRevision: next
`
        )
        const gitCache = new GitCache(join(root, "git"))
        const discovery = await run(gitCache)
        expect(
            discovery.releases.map((release) => gitCache.commitOf(release.chart.dir)?.commit)
        ).toEqual([next])
    })

    it("keeps reading a checkout that holds the revision, and reads another revision from the cache", async () => {
        const checkout = join(root, "workspace", "web")
        git(root, "clone", "-q", url, checkout)
        try {
            writeApplication("main", "main")
            const gitCache = new GitCache(join(root, "git"))
            let discovery = await run(gitCache)
            expect(discovery.releases[0]!.chart.dir).toBe(join(checkout, "chart"))

            writeApplication("v1.0.0", "main")
            discovery = await run(gitCache)
            const [release] = discovery.releases
            expect(gitCache.commitOf(release!.chart.dir)?.commit).toBe(v1)
            expect(release!.spec.layers[0]).toMatchObject({
                fsPath: join(checkout, "chart", "values.yaml")
            })
            // The chart in the checkout gets no guessed release of its own, since the Application deploys it at another revision.
            expect(discovery.releases).toHaveLength(1)
        } finally {
            rmSync(checkout, { recursive: true, force: true })
        }
    })

    it("names why the Git cache holds no files where the remote is out of reach", async () => {
        const missing = `file://${join(root, "missing.git")}`
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: ${missing}
    path: chart
    targetRevision: main
    helm:
      releaseName: web
`
        )
        const discovery = await run(new GitCache(join(root, "git")))
        expect(discovery.failures.map((failure) => failure.reason)).toEqual([
            expect.stringMatching(/did not clone: .*Reload Releases tries again\.$/)
        ])
    })

    it("puts the failed clone on the repoURL of a source without a type field", async () => {
        const missing = `file://${join(root, "missing.git")}`
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
spec:
  source:
    repoURL: ${missing}
    path: chart
    targetRevision: main
`
        )
        const discovery = await run(new GitCache(join(root, "git")))
        expect(discovery.releases).toEqual([])
        expect(discovery.notes).toEqual([
            expect.objectContaining({
                start: { line: 6, column: 13 },
                message: expect.stringMatching(/did not clone: .*Reload Releases tries again\.$/)
            })
        ])
    })

    it("reads the chart of a Flux GitRepository at its spec.ref", async () => {
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: web
  namespace: flux-system
spec:
  url: ${url}
  ref:
    tag: v1.0.0
---
apiVersion: helm.toolkit.fluxcd.io/v2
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
        )
        const gitCache = new GitCache(join(root, "git"))
        const discovery = await run(gitCache)
        expect(discovery.failures).toEqual([])
        expect(
            discovery.releases.map((release) => gitCache.commitOf(release.chart.dir)?.commit)
        ).toEqual([v1])
    })

    it("lists the folders of a git generator at its revision and renders each at the targetRevision of the template", async () => {
        writeFileSync(
            join(root, "workspace", "apps", "web.yaml"),
            `apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: web
spec:
  generators:
    - git:
        repoURL: ${url}
        revision: v1.0.0
        directories:
          - path: "*"
  template:
    metadata:
      name: "{{path.basename}}"
    spec:
      source:
        repoURL: ${url}
        path: "{{path}}"
        targetRevision: next
        helm:
          valueFiles:
            - values.yaml
`
        )
        const gitCache = new GitCache(join(root, "git"))
        const discovery = await run(gitCache)
        expect(discovery.failures).toEqual([])
        expect(
            discovery.releases.map((release) => [
                release.spec.name,
                gitCache.commitOf(release.chart.dir)?.commit
            ])
        ).toEqual([["chart", next]])
    })
})

describe("the name of a revision", () => {
    it("names the first field of a Flux ref that Flux checks out by, a commit cut short", () => {
        expect(revisionName({ tool: "flux", ref: { branch: "main", tag: "v1.0.0" } })).toBe(
            "v1.0.0"
        )
        expect(revisionName({ tool: "flux", ref: { commit: "0123456789abcdef" } })).toBe("0123456")
    })

    it("names nothing for a ref or a targetRevision that names nothing", () => {
        expect(revisionName({ tool: "flux", ref: { tag: " " } })).toBeUndefined()
        expect(revisionName({ tool: "argo", revision: "" })).toBeUndefined()
    })
})
