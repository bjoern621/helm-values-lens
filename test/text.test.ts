import { describe, expect, it } from "vitest"
import { agreeing, countOf, listed } from "../src/text"
import { codeSpan, markdownText, schemaMarkdown } from "../src/markdown"

describe("a list of names", () => {
    it("joins the last two names with and", () => {
        expect(listed(["web"], 3)).toBe("web")
        expect(listed(["web", "api"], 3)).toBe("web and api")
        expect(listed(["web", "api", "db"], 3)).toBe("web, api and db")
    })

    it("counts the names past the shown ones", () => {
        expect(listed(["web", "api", "db", "cache"], 2)).toBe("web, api and 2 more")
    })
})

describe("a count", () => {
    it("takes the plural unless it equals one", () => {
        expect(countOf(1, "resource")).toBe("1 resource")
        expect(countOf(0, "resource")).toBe("0 resources")
    })

    it("takes the verb form that agrees with it", () => {
        expect(`${countOf(1, "release")} ${agreeing(1, "reads", "read")}`).toBe("1 release reads")
        expect(`${countOf(2, "release")} ${agreeing(2, "reads", "read")}`).toBe("2 releases read")
    })
})

describe("text from a chart in a hover", () => {
    it("shows a schema description as written, without a link, HTML or a theme icon", () => {
        const [description] = schemaMarkdown({
            description:
                '<img src="https://example.com/a.png"> [click](https://example.com) $(trash) *x*',
            type: undefined,
            enum: undefined
        })
        expect(description).toBe(
            '\\<img src="https\\://example.com/a.png"\\> \\[click\\](https\\://example.com) \\$(trash) \\*x\\*'
        )
    })

    it("keeps a bare URL, a www name and a mail address from turning into links", () => {
        expect(markdownText("see https://example.com, www.example.com or ops@example.com")).toBe(
            "see https\\://example.com, www\\.example.com or ops\\@example.com"
        )
    })

    it("keeps a line of a description from turning into a heading or a list", () => {
        expect(markdownText("first\n# second\n- third")).toBe("first\n\\# second\n\\- third")
    })

    it("fences a value that holds backticks with a longer run of them", () => {
        expect(codeSpan("a`b")).toBe("``a`b``")
        expect(codeSpan("`x`")).toBe("`` `x` ``")
        expect(codeSpan("plain")).toBe("`plain`")
    })
})
