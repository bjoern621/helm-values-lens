import {
    appendFileSync,
    cpSync,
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
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { PARTIAL_LIFETIME_MS } from "../src/move"
import type { Release } from "../src/release"
import { resourcesOf } from "../src/render"
import {
    cachedRender,
    RENDER_CACHE_SCHEMA,
    RENDER_UNREAD_LIFETIME_MS,
    RenderCache
} from "../src/renderCache"
import { findReleases, loadRelease } from "../src/workspace"
import { FIXTURES } from "./fixtures"

const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-cache-"))
const copy = join(scratch, "repo")
const cacheDir = join(scratch, "renders")
const manifests = "kind: ConfigMap\nmetadata:\n  name: web\n"
const rendered = { manifests, resources: resourcesOf(manifests) }

let release: Release

/** Reads the demo Application of the copy of the fixtures, from a workspace of `roots`. */
async function demoRelease(roots = [copy]): Promise<Release> {
    const [spec] = findReleases(roots, undefined, (url) =>
        url === "https://example.com/fixtures.git" ? copy : undefined
    )
    return loadRelease(spec!, join(homedir(), ".cache", "helm-values-lens"), "helm")
}

beforeEach(async () => {
    rmSync(cacheDir, { recursive: true, force: true })
    // Each test gets a fresh copy, since a test may change its files.
    rmSync(copy, { recursive: true, force: true })
    cpSync(FIXTURES, copy, { recursive: true })
    release = await demoRelease()
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe("RenderCache", () => {
    it("hands back a render while the inputs of helm stay the same", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "helm", rendered)
        const kept = await new RenderCache(cacheDir).get(await demoRelease(), "helm")
        expect(kept?.manifests).toBe(rendered.manifests)
        expect([...kept!.resources.keys()]).toEqual(["ConfigMap/web"])
    })

    it("names the resources of an entry that an older version kept without them, and keeps them", async () => {
        await new RenderCache(cacheDir).put(release, "helm", rendered)
        const [name] = readdirSync(cacheDir)
        const file = join(cacheDir, name!)
        const { resources: _, ...older } = JSON.parse(readFileSync(file, "utf8"))
        writeFileSync(file, JSON.stringify(older))
        const kept = await new RenderCache(cacheDir).get(release, "helm")
        expect([...kept!.resources.keys()]).toEqual(["ConfigMap/web"])
        expect(JSON.parse(readFileSync(file, "utf8")).resources).toEqual([...rendered.resources])
    })

    it("drops a render once a values file of the release changes on disk", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "helm", rendered)
        appendFileSync(join(copy, "charts/app/values-base.yaml"), "\nextra: 1\n")
        expect(await cache.get(release, "helm")).toBeUndefined()
    })

    it("tells a render of other inputs apart from no render", async () => {
        const cache = new RenderCache(cacheDir)
        expect((await cache.lookUp(release, "helm")).outcome).toBe("missing")
        await cache.put(release, "helm", rendered)
        expect((await cache.lookUp(release, "helm")).outcome).toBe("taken")
        appendFileSync(join(copy, "charts/app/values-base.yaml"), "\nextra: 1\n")
        expect((await cache.lookUp(release, "helm")).outcome).toBe(
            "with changed values and chart files"
        )
    })

    it("names the chart files as the input that changed after an edit of a template", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "helm", rendered)
        writeFileSync(join(copy, "charts/app/templates/extra.yaml"), "kind: Secret\n")
        expect((await cache.lookUp(release, "helm")).outcome).toBe("with changed chart files")
    })

    it("keeps the hash of an entry without named inputs, and names the inputs of the next change", async () => {
        await new RenderCache(cacheDir).put(release, "helm", rendered)
        const [name] = readdirSync(cacheDir)
        const file = join(cacheDir, name!)
        const { inputs: _, ...older } = JSON.parse(readFileSync(file, "utf8"))
        writeFileSync(file, JSON.stringify(older))
        const cache = new RenderCache(cacheDir)
        expect((await cache.lookUp(release, "helm")).outcome).toBe("taken")
        appendFileSync(join(copy, "charts/app/values-base.yaml"), "\nextra: 1\n")
        expect((await cache.lookUp(release, "helm")).outcome).toBe(
            "with changed values and chart files"
        )
    })

    it("drops a render once a template of the chart changes", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "helm", rendered)
        writeFileSync(join(copy, "charts/app/templates/extra.yaml"), "kind: Secret\n")
        expect(await cache.get(release, "helm")).toBeUndefined()
    })

    it("keeps a render across an update of the extension that leaves the schema alone", async () => {
        await new RenderCache(cacheDir, RENDER_CACHE_SCHEMA).put(release, "helm", rendered)
        expect((await new RenderCache(cacheDir).get(release, "helm"))?.manifests).toBe(
            rendered.manifests
        )
        expect(
            await new RenderCache(cacheDir, RENDER_CACHE_SCHEMA + 1).get(release, "helm")
        ).toBeUndefined()
    })

    it("drops a render once an argument of helm changes", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "helm", rendered)
        const moved = { ...release, spec: { ...release.spec, namespace: "api" } }
        expect(await cache.get(moved, "helm")).toBeUndefined()
    })

    it("drops a render from another helm or an upgraded one", async () => {
        const helm = join(scratch, "helm")
        writeFileSync(helm, "")
        const cache = new RenderCache(cacheDir)
        await cache.put(release, helm, rendered)
        expect((await cache.get(release, helm))?.manifests).toBe(rendered.manifests)
        expect(await cache.get(release, "/opt/helm")).toBeUndefined()
        utimesSync(helm, new Date(2030, 0, 1), new Date(2030, 0, 1))
        expect(await cache.get(release, helm)).toBeUndefined()
    })

    it("shares a render between two windows that hold the same release", async () => {
        await new RenderCache(cacheDir).put(release, "helm", rendered)
        expect((await new RenderCache(cacheDir).get(release, "helm"))?.manifests).toBe(
            rendered.manifests
        )
        expect(readdirSync(cacheDir)).toHaveLength(1)
    })

    it("shares a render between a folder opened alone and in a workspace of several folders", async () => {
        const api = join(scratch, "api")
        mkdirSync(api, { recursive: true })
        await new RenderCache(cacheDir).put(release, "helm", rendered)
        const kept = await new RenderCache(cacheDir).get(await demoRelease([api, copy]), "helm")
        expect(kept?.manifests).toBe(rendered.manifests)
        expect(readdirSync(cacheDir)).toHaveLength(1)
    })

    it("keeps apart two releases of one id from two workspaces", async () => {
        const cache = new RenderCache(cacheDir)
        const other = { ...release, chart: { ...release.chart, dir: join(scratch, "api") } }
        await cache.put(release, "helm", rendered)
        await new RenderCache(cacheDir).put(other, "helm", {
            ...rendered,
            manifests: "kind: Secret\n"
        })
        expect(readdirSync(cacheDir)).toHaveLength(2)
        expect((await cache.get(release, "helm"))?.manifests).toBe(rendered.manifests)
    })

    it("deletes the render of a release whose line moved, and keeps the render of another window", async () => {
        const window = new RenderCache(cacheDir)
        const other = new RenderCache(cacheDir)
        const api = { ...release, spec: { ...release.spec, id: "api" } }
        const moved = { ...release, spec: { ...release.spec, id: `${release.spec.id}:moved` } }
        await other.put(api, "helm", rendered)
        await window.put(release, "helm", rendered)
        await window.put(moved, "helm", rendered)
        window.dropReplaced([moved.spec.id])
        expect(await window.get(release, "helm")).toBeUndefined()
        expect(await window.get(moved, "helm")).toBeDefined()
        expect(other.get(api, "helm")).toBeDefined()
        expect(readdirSync(cacheDir)).toHaveLength(2)
    })

    it("deletes the render that a release used before its chart folder changed", async () => {
        const cache = new RenderCache(cacheDir)
        const other = { ...release, chart: { ...release.chart, dir: join(scratch, "api") } }
        await cache.put(release, "helm", rendered)
        await cache.put(other, "helm", rendered)
        expect(readdirSync(cacheDir)).toHaveLength(1)
        expect(await cache.get(other, "helm")).toBeDefined()
    })

    it("deletes the renders that no window read for a while", async () => {
        const cache = new RenderCache(cacheDir)
        const read = { ...release, spec: { ...release.spec, id: "read" } }
        const unread = { ...release, spec: { ...release.spec, id: "unread" } }
        const fresh = { ...release, spec: { ...release.spec, id: "fresh" } }
        await cache.put(read, "helm", rendered)
        await cache.put(unread, "helm", rendered)
        const old = new Date(Date.now() - RENDER_UNREAD_LIFETIME_MS - 60_000)
        for (const name of readdirSync(cacheDir)) utimesSync(join(cacheDir, name), old, old)
        await cache.put(fresh, "helm", rendered)
        expect(await cache.get(read, "helm")).toBeDefined()
        await cache.prune()
        expect(await cache.get(read, "helm")).toBeDefined()
        expect(await cache.get(fresh, "helm")).toBeDefined()
        expect(await cache.get(unread, "helm")).toBeUndefined()
        expect(readdirSync(cacheDir)).toHaveLength(2)
    })

    it("removes the partial write that a closed window left behind", async () => {
        const cache = new RenderCache(cacheDir)
        mkdirSync(cacheDir, { recursive: true })
        const left = join(cacheDir, "0123.json.4242-1.partial")
        writeFileSync(left, "{")
        const old = new Date(Date.now() - PARTIAL_LIFETIME_MS - 60_000)
        utimesSync(left, old, old)
        await cache.put(release, "helm", rendered)
        expect(readdirSync(cacheDir)).toHaveLength(1)
        expect(await cache.get(release, "helm")).toBeDefined()
    })
})

describe("cachedRender", () => {
    it("takes the render on disk without calling helm", async () => {
        const cache = new RenderCache(cacheDir)
        await cache.put(release, "no-such-helm", rendered)
        const kept = await cachedRender(release, "no-such-helm", cache)
        expect(kept.manifests).toBe(rendered.manifests)
    })
})

describe("resourcesOf", () => {
    it("reads a manifest with go-yaml v2, as kubectl and Argo CD do", () => {
        const manifests = "kind: ConfigMap\nmetadata:\n  name: on"
        expect([...resourcesOf(manifests).keys()]).toEqual(["ConfigMap/true"])
    })
})
