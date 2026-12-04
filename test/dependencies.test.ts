import { execFile } from "node:child_process"
import {
    cpSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    utimesSync,
    writeFileSync
} from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
    buildDependencies,
    loadChart,
    onRangeRefreshed,
    type RangeRefresh,
    unpackedName
} from "../src/chart"
import { helmCall, linkChart, renderRelease } from "../src/render"
import { findReleases, loadRelease } from "../src/workspace"
import { hasHelm, oursAndHelms } from "./helmValues"

// The server of the repository runs in this process, so that a synchronous call of helm against it would never get an answer.
const run = promisify(execFile)

describe.skipIf(!hasHelm)("a workspace chart whose charts/ folder lacks its dependencies", () => {
    const home = mkdtempSync(join(tmpdir(), "helm-values-lens-dependencies-"))
    const repositoriesFile = join(home, "config", "repositories.yaml")
    const helmEnv: Record<string, string> = {
        HELM_CONFIG_HOME: join(home, "config"),
        HELM_CACHE_HOME: join(home, "cache"),
        HELM_DATA_HOME: join(home, "data"),
        HELM_REPOSITORY_CONFIG: repositoriesFile,
        HELM_REPOSITORY_CACHE: join(home, "cache", "repository")
    }
    const saved = Object.fromEntries(Object.keys(helmEnv).map((key) => [key, process.env[key]]))
    const packages = join(home, "packages")
    const workspace = join(home, "workspace")
    const common = join(workspace, "libs", "common")
    const cacheDir = join(home, "extension")
    let server: Server
    let repoURL: string
    /** The paths that reached the repository. */
    const requests: string[] = []
    let refusing = false

    const helm = async (...args: string[]) => (await run("helm", args)).stdout

    function write(path: string, text: string): void {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, text)
    }

    /** Writes a chart named after its folder that depends on `cache` from the repository and on `common` through a `file://` path. */
    function writeChart(name: string): string {
        const dir = join(workspace, "charts", name)
        write(
            join(dir, "Chart.yaml"),
            [
                "apiVersion: v2",
                `name: ${name}`,
                "version: 0.1.0",
                "dependencies:",
                "  - name: cache",
                "    version: 1.0.0",
                `    repository: ${repoURL}`,
                "  - name: common",
                "    version: 0.1.0",
                "    repository: file://../../libs/common",
                ""
            ].join("\n")
        )
        write(join(dir, "values.yaml"), "cache:\n  size: 2\n")
        write(
            join(dir, "templates", "config.yaml"),
            "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n  size: {{ .Values.cache.size | quote }}\n  greeting: {{ .Values.common.greeting | quote }}\n"
        )
        return dir
    }

    function listRepository(password: string): void {
        write(
            repositoriesFile,
            `repositories:\n- name: example\n  url: ${repoURL}\n  username: reader\n  password: ${password}\n`
        )
    }

    function files(dir: string): string[] {
        return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort()
    }

    async function load(dir: string) {
        const spec = findReleases([workspace]).find(
            (candidate) => candidate.chart.kind === "directory" && candidate.chart.dir === dir
        )
        if (spec === undefined) throw new Error(`no release for ${dir}`)
        return loadRelease(spec, cacheDir, "helm")
    }

    /** Renders the chart as a user would: `helm dependency build` in a copy of the workspace, then `helm template`. */
    async function helmsRender(dir: string, releaseName: string): Promise<string> {
        const copy = mkdtempSync(join(home, "reference-"))
        cpSync(workspace, copy, { recursive: true })
        const chart = join(copy, dir.slice(workspace.length))
        await helm("dependency", "build", chart)
        return helm("template", releaseName, chart)
    }

    beforeAll(async () => {
        const accepted = `Basic ${Buffer.from("reader:secret").toString("base64")}`
        server = createServer((request, response) => {
            requests.push(request.url ?? "")
            const file = join(packages, (request.url ?? "").replace(/^\/charts\//, ""))
            if (refusing && request.headers.authorization !== accepted) {
                response.writeHead(401, { "www-authenticate": 'Basic realm="charts"' })
                response.end("Unauthorized")
            } else if (!existsSync(file)) {
                response.writeHead(404)
                response.end()
            } else {
                response.writeHead(200)
                response.end(readFileSync(file))
            }
        })
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        repoURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/charts`
        Object.assign(process.env, helmEnv)
        const source = join(home, "source", "cache")
        write(join(source, "Chart.yaml"), "apiVersion: v2\nname: cache\nversion: 1.0.0\n")
        write(join(source, "values.yaml"), "size: 1\nttl: 60\n")
        write(
            join(source, "templates", "config.yaml"),
            "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}-cache\ndata:\n  ttl: {{ .Values.ttl | quote }}\n"
        )
        await helm("package", source, "-d", packages)
        await helm("repo", "index", packages, "--url", repoURL)
        write(join(common, "Chart.yaml"), "apiVersion: v2\nname: common\nversion: 0.1.0\n")
        write(join(common, "values.yaml"), "greeting: hello\n")
    })
    afterAll(() => {
        server.close()
        for (const [key, value] of Object.entries(saved))
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        rmSync(home, { recursive: true, force: true })
    })

    it("renders as helm template does after helm dependency build, leaving the workspace as it was", async () => {
        listRepository("secret")
        const web = writeChart("web")
        const before = files(workspace)
        const release = await load(web)
        expect(release.problems).toEqual([])
        expect(release.chart.dependencies.map((dependency) => dependency.key).sort()).toEqual([
            "cache",
            "common"
        ])
        const { ours, helm: helms } = oursAndHelms(release)
        expect(ours).toEqual(helms)
        expect((await renderRelease(release, "helm")).manifests).toBe(
            await helmsRender(web, release.spec.releaseName)
        )
        expect(files(workspace)).toEqual(before)
    })

    it("takes an edit of a template without building again", async () => {
        const web = join(workspace, "charts", "web")
        const first = await load(web)
        const downloads = requests.length
        write(
            join(web, "templates", "extra.yaml"),
            "apiVersion: v1\nkind: Secret\nmetadata:\n  name: extra\n"
        )
        const build = await buildDependencies(web, cacheDir, "helm")
        expect(build.folder).toBe(dirname(first.chart.built?.[0] ?? ""))
        expect(requests.length).toBe(downloads)
        const rendered = await renderRelease(await load(web), "helm")
        expect(rendered.resources.has("Secret/extra")).toBe(true)
    })

    it("links the files of the chart into the scratch folder in place of copying them", async () => {
        const web = join(workspace, "charts", "web")
        const release = await load(web)
        const scratch = mkdtempSync(join(home, "scratch-"))
        const call = helmCall(release, scratch)
        if (call.linked === undefined)
            throw new Error("the chart renders without built dependencies")
        await linkChart(call.linked)
        const chart = join(scratch, "chart")
        const entries = [
            ...readdirSync(chart).filter((name) => name !== "charts"),
            ...readdirSync(join(chart, "charts")).map((name) => join("charts", name))
        ]
        expect(entries.filter((entry) => !lstatSync(join(chart, entry)).isSymbolicLink())).toEqual(
            []
        )
        write(
            join(web, "templates", "late.yaml"),
            "apiVersion: v1\nkind: Secret\nmetadata:\n  name: late\n"
        )
        try {
            expect(await helm("template", ...call.args)).toBe(
                await helmsRender(web, release.spec.releaseName)
            )
        } finally {
            rmSync(join(web, "templates", "late.yaml"))
        }
    })

    it("copies each entry that a link fails for, and renders as helm does", async () => {
        const web = join(workspace, "charts", "web")
        const release = await load(web)
        const scratch = mkdtempSync(join(home, "scratch-"))
        const call = helmCall(release, scratch)
        if (call.linked === undefined)
            throw new Error("the chart renders without built dependencies")
        await linkChart(call.linked, () => Promise.reject(new Error("EPERM")))
        expect(lstatSync(join(scratch, "chart", "templates")).isDirectory()).toBe(true)
        expect(await helm("template", ...call.args)).toBe(
            await helmsRender(web, release.spec.releaseName)
        )
    })

    it("reads the files of the chart and its .helmignore as helm does", async () => {
        const site = writeChart("site")
        write(join(site, ".helmignore"), "files/secret.txt\n")
        write(join(site, "files", "motd.txt"), "hello")
        write(join(site, "files", "secret.txt"), "hidden")
        write(
            join(site, "templates", "files.yaml"),
            'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: files\ndata:\n  motd: {{ .Files.Get "files/motd.txt" | quote }}\n  secret: {{ .Files.Get "files/secret.txt" | quote }}\n  count: {{ len (.Files.Glob "files/*") | quote }}\n'
        )
        const release = await load(site)
        expect(release.problems).toEqual([])
        expect((await renderRelease(release, "helm")).manifests).toBe(
            await helmsRender(site, release.spec.releaseName)
        )
    })

    it("fails a broken template with the message of helm, free of the links", async () => {
        const broken = writeChart("broken")
        write(join(broken, "templates", "bad.yaml"), "{{ .Values.missing.key }}\n")
        const release = await load(broken)
        const ours = await renderRelease(release, "helm").catch((error: Error) => error.message)
        const helms = await helmsRender(broken, release.spec.releaseName).catch(
            (error: { stderr: string }) => error.stderr.trim()
        )
        expect(helms).toContain("missing")
        expect(ours).toBe(helms)
    })

    it("builds again after an edit of a file:// dependency", async () => {
        const web = join(workspace, "charts", "web")
        const before = await buildDependencies(web, cacheDir, "helm")
        write(join(common, "values.yaml"), "greeting: hi\n")
        const after = await buildDependencies(web, cacheDir, "helm")
        expect(after.folder).not.toBe(before.folder)
        const release = await load(web)
        expect(release.trace.final).toMatchObject({ common: { greeting: "hi" } })
    })

    it("builds from a Chart.lock", async () => {
        const api = writeChart("api")
        const locked = mkdtempSync(join(home, "lock-"))
        cpSync(workspace, locked, { recursive: true })
        await helm("dependency", "update", join(locked, "charts", "api"))
        cpSync(join(locked, "charts", "api", "Chart.lock"), join(api, "Chart.lock"))
        const before = files(workspace)
        const release = await load(api)
        expect(release.problems).toEqual([])
        expect((await renderRelease(release, "helm")).manifests).toBe(
            await helmsRender(api, release.spec.releaseName)
        )
        expect(files(workspace)).toEqual(before)
    })

    it.each([false, true])(
        "builds the dependencies of a requirements.yaml as helm does, with a requirements.lock: %s",
        async (locked) => {
            listRepository("secret")
            const name = locked ? "legacy-locked" : "legacy"
            const dir = join(workspace, "charts", name)
            write(join(dir, "Chart.yaml"), `apiVersion: v1\nname: ${name}\nversion: 0.1.0\n`)
            write(
                join(dir, "requirements.yaml"),
                `dependencies:\n  - name: cache\n    version: 1.0.0\n    repository: ${repoURL}\n`
            )
            write(join(dir, "values.yaml"), "cache:\n  size: 2\n")
            if (locked) {
                const copy = mkdtempSync(join(home, "lock-"))
                cpSync(workspace, copy, { recursive: true })
                await helm("dependency", "update", join(copy, "charts", name))
                cpSync(
                    join(copy, "charts", name, "requirements.lock"),
                    join(dir, "requirements.lock")
                )
            }
            const before = files(workspace)
            const release = await load(dir)
            expect(release.problems).toEqual([])
            expect(release.trace.final).toMatchObject({ cache: { size: 2, ttl: 60 } })
            expect((await renderRelease(release, "helm")).manifests).toBe(
                await helmsRender(dir, release.spec.releaseName)
            )
            expect(files(workspace)).toEqual(before)
        }
    )

    it.each([false, true])(
        "builds beside a dependency in charts/ that names no repository, with a lock: %s",
        async (locked) => {
            listRepository("secret")
            const name = locked ? "vendored-locked" : "vendored"
            const dir = join(workspace, "charts", name)
            write(
                join(dir, "Chart.yaml"),
                [
                    "apiVersion: v2",
                    `name: ${name}`,
                    "version: 0.1.0",
                    "dependencies:",
                    "  - name: cache",
                    "    version: 1.0.0",
                    `    repository: ${repoURL}`,
                    "  - name: common",
                    "    version: 0.1.0",
                    ""
                ].join("\n")
            )
            write(join(dir, "values.yaml"), "cache:\n  size: 2\n")
            cpSync(common, join(dir, "charts", "common"), { recursive: true })
            if (locked) {
                const copy = mkdtempSync(join(home, "lock-"))
                cpSync(workspace, copy, { recursive: true })
                await helm("dependency", "update", join(copy, "charts", name))
                cpSync(join(copy, "charts", name, "Chart.lock"), join(dir, "Chart.lock"))
            }
            const release = await load(dir)
            expect(release.problems).toEqual([])
            expect(release.trace.final).toMatchObject({
                cache: { size: 2, ttl: 60 },
                common: { greeting: expect.any(String) }
            })
            expect((await renderRelease(release, "helm")).manifests).toBe(
                await helmsRender(dir, release.spec.releaseName)
            )
        }
    )

    /** Writes a chart named `name` that asks for a version range of `cache`, which builds again once a day. */
    function writeRangeChart(name: string): string {
        const dir = join(workspace, "charts", name)
        write(
            join(dir, "Chart.yaml"),
            `apiVersion: v2\nname: ${name}\nversion: 0.1.0\ndependencies:\n  - name: cache\n    version: ^1.0.0\n    repository: ${repoURL}\n`
        )
        return dir
    }

    /** Sets the modification time of `dir` and of everything under it to `daysAgo` days back. */
    function age(dir: string, daysAgo: number): void {
        const then = new Date(Date.now() - daysAgo * 24 * 60 * 60_000)
        for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" }))
            utimesSync(join(dir, entry), then, then)
        utimesSync(dir, then, then)
    }

    /** The next build of a version range behind its last build. */
    const nextRefresh = () =>
        new Promise<RangeRefresh>((resolve) => {
            const stop = onRangeRefreshed((refresh) => {
                stop()
                resolve(refresh)
            })
        })

    it("builds a version range again a day after its build, however recent its last read, behind the last build", async () => {
        listRepository("secret")
        const ranged = writeRangeChart("ranged")
        const first = await buildDependencies(ranged, cacheDir, "helm")
        if (first.folder === undefined) throw new Error("the range did not build")
        age(first.folder, 2)
        const before = requests.length
        const refreshed = nextRefresh()
        expect((await buildDependencies(ranged, cacheDir, "helm")).folder).toBe(first.folder)
        expect(await refreshed).toEqual({ name: "ranged dependencies", moved: false })
        expect(requests.length).toBeGreaterThan(before)
        const after = requests.length
        await buildDependencies(ranged, cacheDir, "helm")
        expect(requests.length).toBe(after)
    })

    it("keeps the last build of a version range from the prune while a refresh fails", async () => {
        listRepository("secret")
        const ranged = writeRangeChart("ranged-old")
        const first = await buildDependencies(ranged, cacheDir, "helm")
        if (first.folder === undefined) throw new Error("the range did not build")
        age(first.folder, 31)
        listRepository("wrong")
        refusing = true
        try {
            const before = requests.length
            const refreshed = nextRefresh()
            const build = await buildDependencies(ranged, cacheDir, "helm")
            expect(await refreshed).toEqual({ name: "ranged-old dependencies", moved: false })
            expect(requests.length).toBeGreaterThan(before)
            expect(build.folder).toBe(first.folder)
            expect(existsSync(join(first.folder, "cache-1.0.0.tgz"))).toBe(true)
        } finally {
            refusing = false
        }
    })

    it("builds a newer version of a range into a folder of its own, while the reads keep the last build", async () => {
        listRepository("secret")
        const ranged = writeRangeChart("ranged-newer")
        const first = await buildDependencies(ranged, cacheDir, "helm")
        if (first.folder === undefined) throw new Error("the range did not build")
        age(first.folder, 2)
        const newer = join(home, "source-newer", "cache")
        write(join(newer, "Chart.yaml"), "apiVersion: v2\nname: cache\nversion: 1.1.0\n")
        write(join(newer, "values.yaml"), "size: 1\nttl: 90\n")
        await helm("package", newer, "-d", packages)
        await helm("repo", "index", packages, "--url", repoURL)
        const refreshed = nextRefresh()
        expect((await buildDependencies(ranged, cacheDir, "helm")).folder).toBe(first.folder)
        expect(await refreshed).toEqual({ name: "ranged-newer dependencies", moved: true })
        expect(existsSync(join(first.folder, "cache-1.0.0.tgz"))).toBe(true)
        const next = await buildDependencies(ranged, cacheDir, "helm")
        expect(next.folder).not.toBe(first.folder)
        expect(existsSync(join(next.folder ?? "", "cache-1.1.0.tgz"))).toBe(true)
    })

    it("builds from a repository that helm does not list", async () => {
        write(repositoriesFile, "repositories: []\n")
        const worker = writeChart("worker")
        const release = await load(worker)
        expect(release.problems).toEqual([])
        expect(release.trace.final).toMatchObject({ cache: { size: 2, ttl: 60 } })
    })

    it("names the entry whose credentials the repository refused, and loads the chart without its dependencies", async () => {
        listRepository("wrong")
        refusing = true
        try {
            const jobs = writeChart("jobs")
            const release = await load(jobs)
            expect(release.problems).toEqual([
                expect.stringContaining(
                    `the dependencies of jobs did not download: the repository refused the credentials that helm keeps for "example". To change them, run "helm repo add example ${repoURL} --force-update --username <user>"`
                )
            ])
            expect(release.chart.dependencies).toEqual([])
            expect(release.trace.final).toMatchObject({ cache: { size: 2 } })
        } finally {
            refusing = false
        }
    })
})

describe("a packaged dependency in charts/", () => {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-unpack-"))
    const web = join(scratch, "web")
    const cacheDir = join(scratch, "cache")
    const unpacked = join(cacheDir, "dependencies")

    beforeAll(async () => {
        const source = join(scratch, "source", "cache")
        mkdirSync(source, { recursive: true })
        writeFileSync(join(source, "Chart.yaml"), "apiVersion: v2\nname: cache\nversion: 1.0.0\n")
        writeFileSync(join(source, "values.yaml"), "size: 1\n")
        mkdirSync(join(web, "charts"), { recursive: true })
        writeFileSync(join(web, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 1.0.0\n")
        await run("tar", [
            "-czf",
            join(web, "charts", "cache-1.0.0.tgz"),
            "-C",
            dirname(source),
            "cache"
        ])
    })
    afterAll(() => {
        vi.doUnmock("../src/process")
        rmSync(scratch, { recursive: true, force: true })
    })

    it("puts the unpacked chart in place once tar has unpacked all of it, once for releases that load at once", async () => {
        /** The entries of the cache that a reader saw while tar ran. */
        const seen: string[][] = []
        vi.resetModules()
        vi.doMock("../src/process", async (original) => {
            const actual = await original<typeof import("../src/process")>()
            return {
                ...actual,
                runProgram: (...args: Parameters<typeof actual.runProgram>) => {
                    seen.push(readdirSync(unpacked).filter((name) => !name.endsWith(".partial")))
                    return actual.runProgram(...args)
                }
            }
        })
        const { loadChart } = await import("../src/chart")
        const charts = await Promise.all([loadChart(web, cacheDir), loadChart(web, cacheDir)])
        expect(seen).toEqual([[]])
        for (const chart of charts)
            expect(chart.dependencies.map((each) => each.key)).toEqual(["cache"])
        expect(readdirSync(unpacked).filter((name) => name.endsWith(".partial"))).toEqual([])
    })
})

describe("unpackedName", () => {
    it("keeps the name of an archive deep in the cache short, whatever the depth", () => {
        const deep = join(
            "/cache",
            ...Array.from({ length: 12 }, () => "dependencies_web-1.0.0_folder")
        )
        const name = unpackedName(join(deep, "charts", "cache-1.0.0.tgz"), 1)
        expect(name).toMatch(/^cache-1\.0\.0_[0-9a-f]{16}$/)
    })

    it("tells two archives of one file name apart, and one archive before and after a change", () => {
        const web = unpackedName("/web/charts/cache-1.0.0.tgz", 1)
        expect(unpackedName("/api/charts/cache-1.0.0.tgz", 1)).not.toBe(web)
        expect(unpackedName("/web/charts/cache-1.0.0.tgz", 2)).not.toBe(web)
        expect(unpackedName("/web/charts/cache-1.0.0.tgz", 1)).toBe(web)
    })
})

describe("loadChart", () => {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-load-"))
    const cacheDir = join(scratch, "cache")
    afterAll(() => rmSync(scratch, { recursive: true, force: true }))

    function chartAt(name: string): string {
        const dir = join(scratch, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "Chart.yaml"), `apiVersion: v2\nname: ${name}\nversion: 1.0.0\n`)
        return dir
    }

    it("reads no defaults, schema or dependencies from a folder or a file where helm expects the other, as helm does", async () => {
        const web = chartAt("web")
        writeFileSync(join(web, "charts"), "")
        mkdirSync(join(web, "values.yaml"))
        mkdirSync(join(web, "values.schema.json"))
        const chart = await loadChart(web, cacheDir)
        expect(chart.dependencies).toEqual([])
        expect(chart.schemas).toEqual([])
        expect(chart.layers.map((layer) => layer.data)).toEqual([{}])
    })

    it("reads a dependency that charts/ links to, as helm does", async () => {
        const cache = chartAt("cache")
        writeFileSync(join(cache, "values.yaml"), "size: 1\n")
        const api = chartAt("api")
        mkdirSync(join(api, "charts"))
        symlinkSync(cache, join(api, "charts", "cache"), "junction")
        const chart = await loadChart(api, cacheDir)
        expect(chart.dependencies.map((each) => each.key)).toEqual(["cache"])
    })
})
