import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { setOwn } from "../src/coalesce"
import { RELEASE_SNAPSHOT_SCHEMA, ReleaseSnapshots } from "../src/releaseSnapshot"
import { discover, type Discovery } from "../src/workspace"

const GITOPS = join(__dirname, "workspaces", "gitops")
const CACHE = join(homedir(), ".cache", "helm-values-lens")
const scratch = mkdtempSync(join(tmpdir(), "helm-values-lens-snapshots-"))
const dir = join(scratch, "releases")

let discovery: Discovery

beforeEach(async () => {
    rmSync(dir, { recursive: true, force: true })
    discovery ??= await discover([GITOPS], CACHE, "helm")
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe("ReleaseSnapshots", () => {
    it("hands back the releases of a workspace as the read found them", async () => {
        await new ReleaseSnapshots(dir).write([GITOPS], discovery)
        const snapshot = await new ReleaseSnapshots(dir).read([GITOPS])
        expect(snapshot?.releases).toEqual(discovery.releases)
        expect(snapshot?.failures).toEqual(discovery.failures)
        expect(snapshot?.index).toEqual(discovery.index)
    })

    it("keeps a chart that several releases share as one object", async () => {
        const [first, second] = discovery.releases.filter(
            (release, _, all) => all.filter((other) => other.chart === release.chart).length > 1
        )
        expect(second).toBeDefined()
        await new ReleaseSnapshots(dir).write([GITOPS], discovery)
        const snapshot = await new ReleaseSnapshots(dir).read([GITOPS])
        const restored = (id: string) => snapshot!.releases.find((each) => each.spec.id === id)!
        expect(restored(first!.spec.id).chart).toBe(restored(second!.spec.id).chart)
    })

    it("keeps a key named __proto__ as a key of the values", async () => {
        const values: Record<string, unknown> = {}
        setOwn(values, "__proto__", { polluted: true })
        const release = { ...discovery.releases[0]!, defaults: values }
        await new ReleaseSnapshots(dir).write([GITOPS], { ...discovery, releases: [release] })
        const snapshot = await new ReleaseSnapshots(dir).read([GITOPS])
        expect(Object.hasOwn(snapshot!.releases[0]!.defaults, "__proto__")).toBe(true)
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })

    it("hands back nothing for another set of workspace folders", async () => {
        await new ReleaseSnapshots(dir).write([GITOPS], discovery)
        expect(await new ReleaseSnapshots(dir).read([GITOPS, scratch])).toBeUndefined()
    })

    it("hands back nothing for a snapshot of another schema", async () => {
        await new ReleaseSnapshots(dir, RELEASE_SNAPSHOT_SCHEMA + 1).write([GITOPS], discovery)
        expect(await new ReleaseSnapshots(dir).read([GITOPS])).toBeUndefined()
    })

    it("hands back nothing for a file that does not hold a snapshot", async () => {
        await new ReleaseSnapshots(dir).write([GITOPS], discovery)
        const [name] = readdirSync(dir)
        writeFileSync(join(dir, name!), "not a snapshot")
        expect(await new ReleaseSnapshots(dir).read([GITOPS])).toBeUndefined()
    })
})
