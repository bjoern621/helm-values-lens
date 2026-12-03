import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { forgetDiskTexts, readFromDisk } from "../src/release"
import { mapDocuments } from "../src/sources/yamlNodes"
import { clearParsedTexts, parsedText } from "../src/yaml"

describe("the caches of a discovery pass", () => {
    const dir = mkdtempSync(join(tmpdir(), "caches-test-"))
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    it("parses a text once while it stays the same", () => {
        const text = "kind: HelmRelease\nmetadata: { name: web }\n"
        expect(mapDocuments(text, "goYamlV2")).toBe(mapDocuments(text, "goYamlV2"))
        expect(mapDocuments(`${text}# changed\n`, "goYamlV2")).not.toBe(
            mapDocuments(text, "goYamlV2")
        )
    })

    it("shares one parse per text and dialect between the readers until Reload Releases", () => {
        const text = "kind: Application\nmetadata: { name: web }\n"
        const parsed = parsedText(text, "goYamlV2")
        expect(parsedText(text, "goYamlV2")).toBe(parsed)
        expect(parsedText(text, "goYamlV3")).not.toBe(parsed)
        expect(mapDocuments(text, "goYamlV2").at).toBe(parsed.at)
        clearParsedTexts()
        expect(parsedText(text, "goYamlV2")).not.toBe(parsed)
    })

    it("reads a file again once its modification time changes", () => {
        const file = join(dir, "values.yaml")
        writeFileSync(file, "replicas: 1\n")
        utimesSync(file, 1000, 1000)
        expect(readFromDisk(file)).toBe("replicas: 1\n")
        writeFileSync(file, "replicas: 2\n")
        utimesSync(file, 1000, 1000)
        expect(readFromDisk(file)).toBe("replicas: 1\n")
        utimesSync(file, 2000, 2000)
        expect(readFromDisk(file)).toBe("replicas: 2\n")
    })

    it("reads every file again after Reload Releases", () => {
        const file = join(dir, "api.yaml")
        writeFileSync(file, "a: 1\n")
        utimesSync(file, 1000, 1000)
        readFromDisk(file)
        writeFileSync(file, "a: 2\n")
        utimesSync(file, 1000, 1000)
        forgetDiskTexts()
        expect(readFromDisk(file)).toBe("a: 2\n")
    })
})
