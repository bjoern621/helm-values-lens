import { describe, expect, it } from "vitest"
import { sha256 } from "../src/hash"

describe("sha256", () => {
    const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    it("gives the whole digest in hex without a length", () => {
        expect(sha256("abc")).toBe(digest)
    })

    it("keeps the first characters of the digest up to the length", () => {
        expect(sha256("abc", 16)).toBe(digest.slice(0, 16))
        expect(sha256("abc", 32)).toBe(digest.slice(0, 32))
    })
})
