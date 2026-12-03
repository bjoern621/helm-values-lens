import { describe, expect, it } from "vitest"
import { valueAt } from "../src/coalesce"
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
