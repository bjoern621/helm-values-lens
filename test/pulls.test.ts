import { execFileSync } from "node:child_process"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync
} from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ChartRef } from "../src/argo"
import type { RangeRefresh } from "../src/chart"
import { hasHelm } from "./helmValues"

const cacheDir = mkdtempSync(join(tmpdir(), "helm-values-lens-pulls-"))
const ref: ChartRef = {
    kind: "repository",
    repoURL: "registry.example.com/charts",
    chart: "web",
    version: "1.0.0"
}
/** A helm that fails every command at once, as a registry out of reach does after its timeout. */
const FAILING_HELM = "false"

afterAll(() => rmSync(cacheDir, { recursive: true, force: true }))

/** Loads the chart module afresh, the way a restart of VS Code does. */
async function freshChartModule() {
    vi.resetModules()
    return import("../src/chart")
}

describe("a failed chart download", () => {
    it("fails at once after a restart, without calling helm", async () => {
        const first = await freshChartModule()
        await expect(first.chartDir(ref, cacheDir, FAILING_HELM)).rejects.toThrow(
            "web 1.0.0 did not download from registry.example.com/charts"
        )
        expect(existsSync(join(cacheDir, "failed-pulls.json"))).toBe(true)

        const restarted = await freshChartModule()
        await expect(restarted.chartDir(ref, cacheDir, "no-such-helm")).rejects.toThrow(
            "Reload Releases tries again"
        )
    })

    it("downloads again once forgotten", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        expect(existsSync(join(cacheDir, "failed-pulls.json"))).toBe(false)
        const error = await chart.chartDir(ref, cacheDir, FAILING_HELM).catch((e: Error) => e)
        expect(String(error)).toContain("did not download")
        expect(String(error)).not.toContain("Last try")
    })

    it("keeps no failure where helm is missing, so that installing it helps at once", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        await expect(chart.chartDir(ref, cacheDir, "no-such-helm")).rejects.toThrow(
            'No helm binary at "no-such-helm"'
        )
        expect(existsSync(join(cacheDir, "failed-pulls.json"))).toBe(false)
    })

    it("writes the start and the failure of the download to the log", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const lines: string[] = []
        const log = {
            info: (m: string) => lines.push(m),
            warn: (m: string) => lines.push(m),
            debug() {}
        }
        await expect(chart.chartDir(ref, cacheDir, FAILING_HELM, log)).rejects.toThrow()
        expect(lines[0]).toBe("Pulling web 1.0.0 from registry.example.com/charts")
        expect(lines[1]).toMatch(
            /did not download .* \(after \d+(\.\d)? m?s\)\. The next try waits until \d\d:\d\d/
        )
    })

    it("holds for each way of writing the repository, with or without a trailing slash or oci://", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { ...ref, repoURL: "https://charts.example.com" }
        await expect(chart.chartDir(web, cacheDir, FAILING_HELM)).rejects.toThrow(
            "did not download"
        )
        await expect(
            chart.chartDir(
                { ...web, repoURL: "https://charts.example.com/" },
                cacheDir,
                "no-such-helm"
            )
        ).rejects.toThrow("Reload Releases tries again")

        await expect(chart.chartDir(ref, cacheDir, FAILING_HELM)).rejects.toThrow(
            "did not download"
        )
        await expect(
            chart.chartDir(
                { ...ref, repoURL: "oci://registry.example.com/charts/" },
                cacheDir,
                "no-such-helm"
            )
        ).rejects.toThrow("Reload Releases tries again")
    })

    it("names the repository without the password that its URL carries", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const signed: ChartRef = { ...ref, repoURL: "https://user:secret@charts.example.com" }
        const error = await chart.chartDir(signed, cacheDir, FAILING_HELM).catch((e: Error) => e)
        expect(String(error)).toContain("did not download from https://charts.example.com")
        expect(String(error)).not.toContain("secret")
        expect(readFileSync(join(cacheDir, "failed-pulls.json"), "utf8")).not.toContain("secret")
    })
})

describe("helmRepository", () => {
    it("reads a repoURL without http:// or https:// as an OCI registry, with or without oci://", async () => {
        const { helmRepository } = await import("../src/chart")
        expect(helmRepository("registry.example.com/charts")).toEqual(
            helmRepository("oci://registry.example.com/charts/")
        )
        expect(helmRepository("oci://registry.example.com/charts").oci).toBe(true)
    })

    it("gives a Helm repository one key with or without trailing slashes, and keeps the password for helm alone", async () => {
        const { helmRepository } = await import("../src/chart")
        expect(helmRepository("https://charts.example.com//")).toEqual({
            oci: false,
            url: "https://charts.example.com",
            key: "https://charts.example.com"
        })
        expect(helmRepository("https://user:secret@charts.example.com/")).toEqual({
            oci: false,
            url: "https://user:secret@charts.example.com",
            key: "https://charts.example.com"
        })
    })

    it("splits an OCI chart URL into the registry path that helmRepository reads and the chart", async () => {
        const { helmRepository, splitOciChart } = await import("../src/chart")
        const split = splitOciChart("oci://registry.example.com/charts/web//")
        expect(split).toEqual({ repoURL: "registry.example.com/charts", chart: "web" })
        expect(helmRepository(split.repoURL).oci).toBe(true)
    })
})

describe("a server that sends a web page in place of a chart", () => {
    let server: Server
    let base: string

    beforeAll(async () => {
        server = createServer((request, response) => {
            if (request.url === "/sign-in") {
                response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
                response.end("<html><body>Sign in</body></html>")
            } else if (request.url === "/untyped-page") {
                response.writeHead(200)
                response.end("\n<!DOCTYPE html><html></html>")
            } else if (request.url === "/charts/index.yaml") {
                response.writeHead(200, { "content-type": "text/yaml" })
                response.end("apiVersion: v1\nentries: {}\n")
            } else {
                response.writeHead(302, { location: "/sign-in" })
                response.end()
            }
        })
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })
    afterAll(() => server.close())

    it("counts a redirect to a page and a page without a content type", async () => {
        const { servesWebPage } = await import("../src/chart")
        expect(await servesWebPage(`${base}/gated/index.yaml`)).toBe(true)
        expect(await servesWebPage(`${base}/untyped-page`)).toBe(true)
    })

    it("counts neither a repository index nor a server out of reach", async () => {
        const { servesWebPage } = await import("../src/chart")
        expect(await servesWebPage(`${base}/charts/index.yaml`)).toBe(false)
        expect(await servesWebPage("http://127.0.0.1:1/index.yaml")).toBe(false)
    })

    it("names the web page in place of the error of helm", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const gated: ChartRef = { ...ref, repoURL: `${base}/gated` }
        await expect(chart.chartDir(gated, cacheDir, FAILING_HELM)).rejects.toThrow(
            `web 1.0.0 did not download from ${base}/gated: the server sent a web page in place of the chart`
        )
    })
})

describe.skipIf(!hasHelm)("a Helm repository that asks for credentials", () => {
    const home = mkdtempSync(join(tmpdir(), "helm-values-lens-credentials-"))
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
    let server: Server
    let repoURL: string
    /** The requests that reached the repository, to tell whether a resolved range asked it again. */
    let requests = 0

    /** Adds a version of the chart `web` to the repository and to its index. */
    function publish(version: string): void {
        const chart = join(home, "web")
        mkdirSync(chart, { recursive: true })
        writeFileSync(join(chart, "Chart.yaml"), `apiVersion: v2\nname: web\nversion: ${version}\n`)
        writeFileSync(join(chart, "values.yaml"), "replicas: 1\n")
        execFileSync("helm", ["package", chart, "-d", packages], { stdio: "ignore" })
        execFileSync("helm", ["repo", "index", packages, "--url", repoURL])
    }

    beforeAll(async () => {
        const accepted = `Basic ${Buffer.from("reader:secret").toString("base64")}`
        server = createServer((request, response) => {
            requests++
            const file = join(packages, (request.url ?? "").replace(/^\/charts\//, ""))
            if (request.headers.authorization !== accepted) {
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
        for (const version of ["1.0.0", "1.1.0", "1.2.0"]) publish(version)
        Object.assign(process.env, helmEnv)
    })
    afterAll(() => {
        server.close()
        for (const [key, value] of Object.entries(saved))
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        rmSync(home, { recursive: true, force: true })
    })

    function listRepository(password: string): void {
        mkdirSync(dirname(repositoriesFile), { recursive: true })
        writeFileSync(
            repositoriesFile,
            `repositories:\n- name: example\n  url: ${repoURL}/\n  username: reader\n  password: ${password}\n`
        )
    }

    it("names the login step where helm lists no entry for the repository", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { kind: "repository", repoURL, chart: "web", version: "1.0.0" }
        await expect(chart.chartDir(web, cacheDir, "helm")).rejects.toThrow(
            `web 1.0.0 did not download from ${repoURL}: the repository refused the download. To give helm your credentials, run "helm repo add <name> ${repoURL} --username <user>"`
        )
    })

    it("downloads with the credentials of the entry that helm lists for the repository", async () => {
        listRepository("secret")
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { kind: "repository", repoURL, chart: "web", version: "1.1.0" }
        const dir = await chart.chartDir(web, cacheDir, "helm")
        expect(readFileSync(join(dir, "Chart.yaml"), "utf8")).toContain("version: 1.1.0")
    })

    it("names the entry whose credentials the repository refused", async () => {
        listRepository("wrong")
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { kind: "repository", repoURL, chart: "web", version: "1.2.0" }
        await expect(chart.chartDir(web, cacheDir, "helm")).rejects.toThrow(
            `web 1.2.0 did not download from ${repoURL}: the repository refused the credentials that helm keeps for "example". To change them, run "helm repo add example ${repoURL} --force-update --username <user>"`
        )
    })

    describe("a version range", () => {
        const range = (version: string): ChartRef => ({
            kind: "repository",
            repoURL,
            chart: "web",
            version
        })
        const versionIn = (dir: string) =>
            /version: (\S+)/.exec(readFileSync(join(dir, "Chart.yaml"), "utf8"))?.[1]
        afterAll(() => vi.useRealTimers())

        it("downloads the newest version that the range allows, as an empty version does", async () => {
            listRepository("secret")
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.2.0")
            expect(versionIn(await chart.chartDir(range(""), cacheDir, "helm"))).toBe("1.2.0")
        })

        it("keeps the resolved version across a restart without asking the repository", async () => {
            publish("1.3.0")
            const before = requests
            const chart = await freshChartModule()
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.2.0")
            expect(requests).toBe(before)
        })

        /** The next refresh of a range behind its old version. */
        const nextRefresh = (chart: typeof import("../src/chart")) =>
            new Promise<RangeRefresh>((resolve) => {
                const stop = chart.onRangeRefreshed((refresh) => {
                    stop()
                    resolve(refresh)
                })
            })

        it("resolves again a day later, behind the version that it resolved to before", async () => {
            vi.useFakeTimers({ toFake: ["Date"] })
            vi.setSystemTime(Date.now() + 25 * 60 * 60_000)
            const chart = await freshChartModule()
            const refreshed = nextRefresh(chart)
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.2.0")
            expect(await refreshed).toEqual({ name: "web 1.*", moved: true })
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.3.0")
            vi.useRealTimers()
        })

        it("resolves again after Reload Releases, behind the version that it resolved to before", async () => {
            publish("1.4.0")
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const refreshed = nextRefresh(chart)
            expect(versionIn(await chart.chartDir(range(""), cacheDir, "helm"))).toBe("1.2.0")
            expect(await refreshed).toEqual({ name: "web (latest)", moved: true })
            expect(versionIn(await chart.chartDir(range(""), cacheDir, "helm"))).toBe("1.4.0")
        })

        it("tells a refresh that found the version that the range resolved to before", async () => {
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const refreshed = nextRefresh(chart)
            expect(versionIn(await chart.chartDir(range(""), cacheDir, "helm"))).toBe("1.4.0")
            expect(await refreshed).toEqual({ name: "web (latest)", moved: false })
        })

        it("refreshes a range once where several reads find it due at once", async () => {
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const refreshes: RangeRefresh[] = []
            const stop = chart.onRangeRefreshed((refresh) => refreshes.push(refresh))
            const refreshed = nextRefresh(chart)
            const dirs = await Promise.all([
                chart.chartDir(range(""), cacheDir, "helm"),
                chart.chartDir(range(""), cacheDir, "helm")
            ])
            expect(dirs.map(versionIn)).toEqual(["1.4.0", "1.4.0"])
            await refreshed
            await new Promise((resolve) => setTimeout(resolve, 100))
            stop()
            expect(refreshes).toEqual([{ name: "web (latest)", moved: false }])
        })

        it("keeps the last resolved version where the repository refuses the download", async () => {
            listRepository("wrong")
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const refreshed = nextRefresh(chart)
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.3.0")
            expect(await refreshed).toEqual({ name: "web 1.*", moved: false })
            const before = requests
            expect(versionIn(await chart.chartDir(range("1.*"), cacheDir, "helm"))).toBe("1.3.0")
            expect(requests).toBe(before)
        })

        it("falls back to the download that a cache from before ranges resolved holds under the range", async () => {
            const old = join(
                cacheDir,
                `${repoURL.replace(/^http:\/\//, "")}_web_2.*`.replace(/[^\w.-]+/g, "_"),
                "web"
            )
            mkdirSync(old, { recursive: true })
            writeFileSync(join(old, "Chart.yaml"), "apiVersion: v2\nname: web\nversion: 2.0.0\n")
            const chart = await freshChartModule()
            expect(versionIn(await chart.chartDir(range("2.*"), cacheDir, "helm"))).toBe("2.0.0")
        })
    })
})

describe("an OCI registry that asks for credentials", () => {
    const bin = mkdtempSync(join(tmpdir(), "helm-values-lens-registry-"))
    afterAll(() => rmSync(bin, { recursive: true, force: true }))

    /** A helm that answers each pull with `stderr`, as helm does for a registry that turns the download away. */
    function refusingHelm(stderr: string): string {
        const path = join(bin, `helm-${Math.random().toString(36).slice(2)}`)
        writeFileSync(path, `#!/usr/bin/env bash\necho '${stderr}' >&2\nexit 1\n`, { mode: 0o755 })
        return path
    }

    it.each([
        'Error: failed to perform "FetchReference" on source: GET "https://registry.example.com:5000/v2/charts/web/manifests/1.0.0": basic credential not found',
        'Error: failed to perform "FetchReference" on source: GET "https://registry.example.com:5000/v2/charts/web/manifests/1.0.0": response status code 401: Unauthorized'
    ])("names helm registry login for %s", async (stderr) => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { ...ref, repoURL: "oci://registry.example.com:5000/charts" }
        await expect(chart.chartDir(web, cacheDir, refusingHelm(stderr))).rejects.toThrow(
            'the registry refused the download. To sign in, run "helm registry login registry.example.com:5000"'
        )
    })
})

describe("helm 3, whose repo update exits with 0 where the index did not download", () => {
    const home = mkdtempSync(join(tmpdir(), "helm-values-lens-helm3-"))
    afterAll(() => rmSync(home, { recursive: true, force: true }))

    it("names the entry whose credentials the repository refused", async () => {
        const repositories = join(home, "repositories.yaml")
        writeFileSync(
            repositories,
            "repositories:\n- name: example\n  url: https://charts.example.com\n  username: reader\n"
        )
        const helm = join(home, "helm")
        writeFileSync(
            helm,
            [
                "#!/usr/bin/env bash",
                `case "$1" in`,
                `    env) echo '${repositories}' ;;`,
                `    repo) printf '%s\\n' '...Unable to get an update from the "example" chart repository (https://charts.example.com):' '\tfailed to fetch https://charts.example.com/index.yaml : 401 Unauthorized' ;;`,
                `    *) echo "Error: no cached repo found. (try 'helm repo update')" >&2; exit 1 ;;`,
                "esac",
                ""
            ].join("\n"),
            { mode: 0o755 }
        )
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { ...ref, repoURL: "https://charts.example.com" }
        await expect(chart.chartDir(web, cacheDir, helm)).rejects.toThrow(
            'the repository refused the credentials that helm keeps for "example"'
        )
    })
})

describe("a chart whose cache folder name would run past the limit of the file system", () => {
    it("downloads into a shortened folder", async () => {
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const long: ChartRef = {
            ...ref,
            repoURL: `registry.example.com/${"team/".repeat(60)}charts`
        }
        await expect(chart.chartDir(long, cacheDir, FAILING_HELM)).rejects.toThrow(
            "web 1.0.0 did not download"
        )
    })
})

describe("a download that does not move into the cache", () => {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-move-"))
    const cache = join(scratch, "charts")
    const calls = join(scratch, "calls")
    /** A helm that unpacks the chart `web` into the folder of `--untardir` and counts its calls. */
    const helm = join(scratch, "helm")
    writeFileSync(
        helm,
        `#!/usr/bin/env bash\necho pull >> '${calls}'\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = --untardir ]; then mkdir -p "$2/web" && printf 'apiVersion: v2\\nname: web\\nversion: 1.0.0\\n' > "$2/web/Chart.yaml"; fi\n  shift\ndone\n`,
        { mode: 0o755 }
    )
    afterAll(() => {
        vi.doUnmock("../src/move")
        rmSync(scratch, { recursive: true, force: true })
    })

    it("keeps no failure, so that the next read of the releases downloads again", async () => {
        vi.resetModules()
        const refused = () =>
            Promise.reject(
                Object.assign(new Error("EPERM: operation not permitted, rename"), {
                    code: "EPERM"
                })
            )
        vi.doMock("../src/move", async (original) => ({
            ...(await original<typeof import("../src/move")>()),
            moveIntoPlace: refused,
            moveIfFree: refused
        }))
        const chart = await import("../src/chart")
        await expect(chart.chartDir(ref, cache, helm)).rejects.toThrow("EPERM")
        expect(existsSync(join(cache, "failed-pulls.json"))).toBe(false)
        await expect(chart.chartDir(ref, cache, helm)).rejects.toThrow("EPERM")
        expect(readFileSync(calls, "utf8")).toBe("pull\npull\n")

        vi.doUnmock("../src/move")
        const fixed = await freshChartModule()
        const dir = await fixed.chartDir(ref, cache, helm)
        expect(existsSync(join(dir, "Chart.yaml"))).toBe(true)
        expect(readdirSync(cache).filter((name) => name.endsWith(".partial"))).toEqual([])
    })
})

describe("two windows that download one chart at once", () => {
    const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-race-"))
    const cache = join(scratch, "charts")
    /** A helm that unpacks the chart `web` into the folder of `--untardir`, slow enough for two calls to overlap. */
    const slowHelm = join(scratch, "slow-helm")
    writeFileSync(
        slowHelm,
        `#!/usr/bin/env bash\nsleep 0.3\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = --untardir ]; then mkdir -p "$2/web" && printf 'apiVersion: v2\\nname: web\\nversion: 1.0.0\\n' > "$2/web/Chart.yaml"; fi\n  shift\ndone\n`,
        { mode: 0o755 }
    )
    /** A helm that, while it downloads, sees another window put the whole chart in place first. */
    const overtakenHelm = join(scratch, "overtaken-helm")
    writeFileSync(
        overtakenHelm,
        `#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = --untardir ]; then\n    target="\${2%.*.partial}"\n    mkdir -p "$target/web" "$2/web"\n    printf 'apiVersion: v2\\nname: web\\nversion: 1.0.0\\ndescription: other window\\n' > "$target/web/Chart.yaml"\n    printf 'apiVersion: v2\\nname: web\\nversion: 1.0.0\\n' > "$2/web/Chart.yaml"\n  fi\n  shift\ndone\n`,
        { mode: 0o755 }
    )
    afterAll(() => rmSync(scratch, { recursive: true, force: true }))

    /** Loads the chart module once per window. */
    async function windows(): Promise<
        [typeof import("../src/chart"), typeof import("../src/chart")]
    > {
        const first = await freshChartModule()
        const second = await freshChartModule()
        return [first, second]
    }

    it("keeps the download of the window that finished first and records no failure", async () => {
        const [first, second] = await windows()
        const target = join(cache, "exact")
        const [a, b] = await Promise.all([
            first.chartDir(ref, target, slowHelm),
            second.chartDir(ref, target, slowHelm)
        ])
        expect(a).toBe(b)
        expect(existsSync(join(a, "Chart.yaml"))).toBe(true)
        expect(existsSync(join(target, "failed-pulls.json"))).toBe(false)
        expect(readdirSync(target).filter((name) => name.endsWith(".partial"))).toEqual([])
    })

    it("leaves the chart that another window put in place during the download as it is", async () => {
        const chart = await freshChartModule()
        const target = join(cache, "overtaken")
        const dir = await chart.chartDir(ref, target, overtakenHelm)
        expect(readFileSync(join(dir, "Chart.yaml"), "utf8")).toContain("other window")
        expect(existsSync(join(target, "failed-pulls.json"))).toBe(false)
        expect(readdirSync(target).filter((name) => name.endsWith(".partial"))).toEqual([])
    })

    it("resolves one range in both windows to one folder of its version", async () => {
        const [first, second] = await windows()
        const target = join(cache, "range")
        const range: ChartRef = { ...ref, version: "1.*" }
        const [a, b] = await Promise.all([
            first.chartDir(range, target, slowHelm),
            second.chartDir(range, target, slowHelm)
        ])
        expect(a).toBe(b)
        expect(readFileSync(join(a, "Chart.yaml"), "utf8")).toContain("version: 1.0.0")
        expect(existsSync(join(target, "failed-pulls.json"))).toBe(false)
        expect(readdirSync(target).filter((name) => name.endsWith(".partial"))).toEqual([])
    })
})

describe("an error of helm whose cause sits on another line", () => {
    const home = mkdtempSync(join(tmpdir(), "helm-values-lens-lines-"))
    afterAll(() => rmSync(home, { recursive: true, force: true }))

    /** A helm that answers `helm repo update` as helm 3 does for an index that did not download: with exit code 0 and the reason on stdout. */
    const helm3 = join(home, "helm")
    writeFileSync(
        helm3,
        [
            "#!/usr/bin/env bash",
            `case "$1" in`,
            `    env) echo '${join(home, "repositories.yaml")}' ;;`,
            `    repo) printf '%s\\n' '...Unable to get an update from the "example" chart repository (https://charts.example.com):' '\tGet "https://charts.example.com/index.yaml": tls: failed to verify certificate: x509: certificate signed by unknown authority' ;;`,
            `    *) echo "Error: no cached repo found. (try 'helm repo update')" >&2; exit 1 ;;`,
            "esac",
            ""
        ].join("\n"),
        { mode: 0o755 }
    )

    it("names why helm 3 did not download the index of the repository", async () => {
        writeFileSync(
            join(home, "repositories.yaml"),
            "repositories:\n- name: example\n  url: https://charts.example.com\n"
        )
        const chart = await freshChartModule()
        chart.forgetFailedPulls(cacheDir)
        const web: ChartRef = { ...ref, repoURL: "https://charts.example.com" }
        await expect(chart.chartDir(web, cacheDir, helm3)).rejects.toThrow(
            'web 1.0.0 did not download from https://charts.example.com: Get "https://charts.example.com/index.yaml": tls: failed to verify certificate: x509: certificate signed by unknown authority'
        )
    })

    describe.skipIf(!hasHelm)("with helm itself", () => {
        const helmEnv: Record<string, string> = {
            HELM_CONFIG_HOME: join(home, "config"),
            HELM_CACHE_HOME: join(home, "cache"),
            HELM_DATA_HOME: join(home, "data"),
            HELM_REPOSITORY_CONFIG: join(home, "config", "repositories.yaml"),
            HELM_REPOSITORY_CACHE: join(home, "cache", "repository")
        }
        const saved = Object.fromEntries(Object.keys(helmEnv).map((key) => [key, process.env[key]]))
        let server: Server
        let repoURL: string

        beforeAll(async () => {
            server = createServer((_request, response) => {
                response.writeHead(200, { "content-type": "text/yaml" })
                response.end(
                    "apiVersion: v1\nentries:\n  web:\n  - name: web\n    version: 1.0.0\n    version: 1.0.1\n    urls: [web-1.0.0.tgz]\n"
                )
            })
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
            repoURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/charts`
            Object.assign(process.env, helmEnv)
        })
        afterAll(() => {
            server.close()
            for (const [key, value] of Object.entries(saved))
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
        })

        it("keeps the line under the error that names the broken key of the index", async () => {
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const web: ChartRef = { kind: "repository", repoURL, chart: "web", version: "1.0.0" }
            await expect(chart.chartDir(web, cacheDir, "helm")).rejects.toThrow(
                'yaml: unmarshal errors: line 6: key "version" already set in map'
            )
        })

        it("names each repository of a dependency that helm could not reach, in place of the index that it then missed", async () => {
            const dir = join(home, "api")
            mkdirSync(dir, { recursive: true })
            writeFileSync(
                join(dir, "Chart.yaml"),
                [
                    "apiVersion: v2",
                    "name: api",
                    "version: 0.1.0",
                    "dependencies:",
                    "  - name: web",
                    "    version: 1.0.0",
                    "    repository: http://127.0.0.1:1/web",
                    "  - name: cache",
                    "    version: 1.0.0",
                    "    repository: http://127.0.0.1:1/cache",
                    ""
                ].join("\n")
            )
            const chart = await freshChartModule()
            chart.forgetFailedPulls(cacheDir)
            const message = (await chart.buildDependencies(dir, cacheDir, "helm")).failure?.message
            expect(message).toContain(
                'Get "http://127.0.0.1:1/web/index.yaml": dial tcp 127.0.0.1:1: connect: connection refused'
            )
            expect(message).toContain(
                'Get "http://127.0.0.1:1/cache/index.yaml": dial tcp 127.0.0.1:1: connect: connection refused'
            )
            expect(message).not.toContain("helm-manager")
        })
    })
})
