import { describe, expect, it } from "vitest"
import { coalesce, explain, type Layer, mergeMaps, valueAt } from "../src/coalesce"
import { parse } from "../src/yaml"
import { parametersData } from "../src/strvals"

describe("the value at a path", () => {
    it("finds no value under a key that an object inherits, such as toString", () => {
        expect(valueAt({}, ["toString"])).toBeUndefined()
        expect(valueAt({ web: {} }, ["web", "constructor"])).toBeUndefined()
    })

    it("finds a key of the values named like an inherited member", () => {
        expect(valueAt({ toString: { a: 1 } }, ["toString", "a"])).toBe(1)
    })
})

describe("a --set name that an object inherits", () => {
    it("writes constructor.a as a map, as Helm does", () => {
        const { data, refused } = parametersData([{ name: "constructor.a", value: "1" }], {})
        expect(refused).toEqual([])
        expect(data).toEqual({ constructor: { a: 1 } })
    })

    it("writes toString[0] as a list", () => {
        const { data, refused } = parametersData([{ name: "toString[0]", value: "x" }], {})
        expect(refused).toEqual([])
        expect(data).toEqual({ toString: ["x"] })
    })
})

describe("a key named __proto__", () => {
    const layer = (text: string): Layer => ({
        kind: "file",
        label: "values.yaml",
        fsPath: undefined,
        offset: undefined,
        data: parse(text, "goYamlV2"),
        sites: new Map()
    })

    it("merges as a key of the values and leaves every other object untouched", () => {
        const { final } = coalesce([layer("__proto__:\n  a: 1\n"), layer("__proto__:\n  b: 2\n")])
        expect(valueAt(final, ["__proto__"])).toEqual({ a: 1, b: 2 })
        expect(Object.getPrototypeOf(final)).toBe(Object.prototype)
        expect(({} as Record<string, unknown>).b).toBeUndefined()
    })

    it("merges as a key of the values in mergeMaps", () => {
        const merged = mergeMaps(
            parse("__proto__:\n  a: 1\n", "goYamlV2") as Record<string, unknown>,
            parse("__proto__:\n  b: 2\n", "goYamlV2") as Record<string, unknown>
        )
        expect(valueAt(merged, ["__proto__"])).toEqual({ a: 1, b: 2 })
    })

    it("writes a --set parameter as a key of the values", () => {
        const { data, refused } = parametersData([{ name: "__proto__.a", value: "1" }], {})
        expect(refused).toEqual([])
        expect(valueAt(data, ["__proto__", "a"])).toBe(1)
    })
})

describe("the status of a map", () => {
    const layer = (text: string): Layer => ({
        kind: "file",
        label: "values.yaml",
        fsPath: undefined,
        offset: undefined,
        data: parse(text, "goYamlV2"),
        sites: new Map()
    })
    const statuses = (texts: string[], path: string[]) =>
        explain(coalesce(texts.map(layer)), path).settings.map((setting) => [
            setting.status,
            setting.byLayerIndex
        ])

    it("marks each map merged where several layers add keys to the final map", () => {
        expect(statuses(["web:\n  a: 1\n", "web:\n  b: 2\n"], ["web"])).toEqual([
            ["merged", undefined],
            ["merged", undefined]
        ])
    })

    it("lets a map that one layer alone sets decide its path", () => {
        expect(statuses(["api: 1\n", "web:\n  a: 1\n"], ["web"])).toEqual([["wins", undefined]])
    })

    it("marks a map replaced by the scalar above it, though a later map fills the path again", () => {
        expect(statuses(["web:\n  a: 1\n", "web: off\n", "web:\n  b: 2\n"], ["web"])).toEqual([
            ["replaced", 1],
            ["replaced", 2],
            ["wins", undefined]
        ])
    })

    it("marks a null replaced by the map that fills the path after it", () => {
        expect(statuses(["web:\n  a: 1\n", "web: null\n", "web:\n  b: 2\n"], ["web"])).toEqual([
            ["replaced", 1],
            ["replaced", 2],
            ["wins", undefined]
        ])
    })
})
