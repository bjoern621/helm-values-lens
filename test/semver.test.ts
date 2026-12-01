import { describe, expect, it } from "vitest"
import { maxVersion, parseConstraints, parseVersion, satisfies } from "../src/semver"

/** The rows of Masterminds semver's own docs and tests: constraint, version, whether it meets the constraint. */
const ROWS: [string, string, boolean][] = [
    ["1.2.3", "1.2.3", true],
    ["1.2.3", "1.2.4", false],
    ["v1.2", "1.2.0", true],
    ["1.2.x", "1.2.9", true],
    ["1.2.x", "1.3.0", false],
    ["*", "4.5.6", true],
    ["*", "1.0.0-rc.1", false],
    ["~1.2.3", "1.2.4", true],
    ["~1.2.3", "1.3.0", false],
    ["~1", "1.9.0", true],
    ["~1", "2.0.0", false],
    ["~0.0.0", "3.0.0", true],
    ["^1.2.3", "1.9.0", true],
    ["^1.2.3", "1.2.2", false],
    ["^1.2.3", "2.0.0", false],
    ["^0.2.3", "0.2.9", true],
    ["^0.2.3", "0.3.0", false],
    ["^0.0.3", "0.0.3", true],
    ["^0.0.3", "0.0.4", false],
    ["^0", "0.9.0", true],
    ["^0", "1.0.0", false],
    [">1", "1.5.0", false],
    [">1", "2.0.0", true],
    [">1.1", "1.1.5", false],
    [">1.1", "1.2.0", true],
    ["<=1.4", "1.4.1", true],
    ["<=1.4", "1.5.0", false],
    ["!=1.2.x", "1.2.5", false],
    ["!=1.2.x", "1.3.0", true],
    [">= 1.0, < 2.0 || 3.x", "1.5.0", true],
    [">= 1.0, < 2.0 || 3.x", "2.1.0", false],
    [">= 1.0, < 2.0 || 3.x", "3.4.0", true],
    [">=1.0 <2.0", "1.9.9", true],
    ["1.0 - 1.4", "1.4.1", true],
    ["1.0 - 1.4", "1.5.0", false],
    ["^1.2", "1.3.0-rc.1", false],
    [">=1.3.0-rc.0", "1.3.0-rc.1", true],
    [">=1.3.0-rc.2", "1.3.0-rc.10", true],
    [">=1.3.0-beta", "1.3.0-alpha", false]
]

describe("semver constraints", () => {
    it.each(ROWS)("%s holds for %s: %s", (constraint, version, holds) => {
        const constraints = parseConstraints(constraint)!
        expect(constraints).toBeDefined()
        expect(satisfies(parseVersion(version)!, constraints)).toBe(holds)
    })

    it("refuses a branch name as a constraint", () => {
        expect(parseConstraints("main")).toBeUndefined()
        expect(parseConstraints("release-1.2")).toBeUndefined()
        expect(parseConstraints("HEAD")).toBeUndefined()
    })
})

describe("maxVersion", () => {
    const tags = ["v1.2.0", "v1.2.4", "v1.3.0", "v1.2.5-rc.1", "web-1.2.7", "latest"]

    it("takes the highest tag that meets a constraint", () => {
        expect(maxVersion("1.2.*", tags)).toBe("v1.2.4")
        expect(maxVersion("~1.2", tags)).toBe("v1.2.4")
        expect(maxVersion("^1", tags)).toBe("v1.3.0")
    })

    it("takes a version as written", () => {
        expect(maxVersion("v1.2.0", tags)).toBe("v1.2.0")
        expect(maxVersion("1.2", tags)).toBe("1.2")
    })

    it("compares the tags that start with the prefix, without it", () => {
        expect(maxVersion("^1", tags, "web-")).toBe("web-1.2.7")
        expect(maxVersion("1.2.0", tags, "web-")).toBe("web-1.2.0")
    })

    it("names nothing for a branch or a constraint that no tag meets", () => {
        expect(maxVersion("main", tags)).toBeUndefined()
        expect(maxVersion(">5", tags)).toBeUndefined()
    })
})
