import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"
import {
    agreeing,
    countOf,
    helmError,
    inOneLine,
    listed,
    loggedHelmError,
    messageOf
} from "../src/text"
import { hasHelm } from "./helmValues"
import { codeBlock, codeSpan, markdownText, schemaMarkdown } from "../src/markdown"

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

    it("fences a block whose text holds a fence with a longer one", () => {
        expect(codeBlock("a: ```x```", "yaml")).toBe("````yaml\na: ```x```\n````")
        expect(codeBlock("a: 1", "yaml")).toBe("```yaml\na: 1\n```")
    })
})

describe("the message of a thrown value", () => {
    it("leaves out the name of the error class", () => {
        let thrown: unknown
        try {
            parse("key: [unclosed")
        } catch (error) {
            thrown = error
        }
        expect(String(thrown)).toMatch(/^YAMLParseError: /)
        expect(messageOf(thrown)).toBe((thrown as Error).message)
    })

    it("takes a value thrown in place of an Error as text", () => {
        expect(messageOf("no route")).toBe("no route")
        expect(messageOf(null)).toBe("null")
        expect(messageOf(undefined)).toBe("undefined")
    })
})

describe("an error of helm", () => {
    const schemaError = [
        "Error: values don't meet the specifications of the schema(s) in the following chart(s):",
        "web:",
        "- at '/maps': minProperties: got 0, want 1",
        "- at '/image': minLength: got 0, want 1",
        ""
    ].join("\n")

    it("names the error line and keeps the lines after it", () => {
        expect(helmError(schemaError)).toEqual({
            headline:
                "values don't meet the specifications of the schema(s) in the following chart(s):",
            details: [
                "web:",
                "- at '/maps': minProperties: got 0, want 1",
                "- at '/image': minLength: got 0, want 1"
            ],
            logged: []
        })
    })

    it.each([
        'level=INFO msg="warning: destination for web.nested.a is a table. Ignoring non-table value (1)"',
        "coalesce.go:289: warning: destination for web.nested.a is a table. Ignoring non-table value (1)"
    ])("skips what helm logged before the error: %s", (logLine) => {
        const error = helmError(
            new Error(
                `${logLine}\nError: execution error at (web/templates/cm.yaml:2:3): boom\n\nUse --debug flag to render out invalid YAML`
            )
        )
        expect(error.headline).toBe("execution error at (web/templates/cm.yaml:2:3): boom")
        expect(error.details).toEqual(["Use --debug flag to render out invalid YAML"])
        expect(error.logged).toEqual([logLine])
    })

    it("takes the first line of an error without an Error line", () => {
        expect(helmError("spawn helm ETIMEDOUT\nmore").headline).toBe("spawn helm ETIMEDOUT")
    })

    it("runs a line that ends on a colon into the next in one line, and parts the others with semicolons", () => {
        expect(
            inOneLine([
                "error converting YAML to JSON: yaml: unmarshal errors:",
                '  line 6: key "version" already set in map',
                '  line 9: key "urls" already set in map',
                ""
            ])
        ).toBe(
            'error converting YAML to JSON: yaml: unmarshal errors: line 6: key "version" already set in map; line 9: key "urls" already set in map'
        )
    })

    it("indents every line under the headline in the output channel", () => {
        expect(loggedHelmError(`level=INFO msg="note"\n${schemaError}`)).toBe(
            [
                "values don't meet the specifications of the schema(s) in the following chart(s):",
                "    web:",
                "    - at '/maps': minProperties: got 0, want 1",
                "    - at '/image': minLength: got 0, want 1",
                '    level=INFO msg="note"'
            ].join("\n")
        )
    })

    it.skipIf(!hasHelm)(
        "names the values that the schema of a chart refuses, as helm prints them",
        () => {
            const chart = mkdtempSync(join(tmpdir(), "helm-values-lens-schema-"))
            try {
                writeFileSync(
                    join(chart, "Chart.yaml"),
                    "apiVersion: v2\nname: web\nversion: 1.0.0\n"
                )
                writeFileSync(join(chart, "values.yaml"), 'image: ""\n')
                writeFileSync(
                    join(chart, "values.schema.json"),
                    '{"properties":{"image":{"type":"string","minLength":1}}}'
                )
                let stderr = ""
                try {
                    execFileSync("helm", ["template", "web", chart], { stdio: "pipe" })
                } catch (error) {
                    stderr = String((error as { stderr: Buffer }).stderr)
                }
                const { headline, details } = helmError(stderr)
                expect(headline).toMatch(/^values don't meet the specifications of the schema/)
                expect(details).toContain("- at '/image': minLength: got 0, want 1")
            } finally {
                rmSync(chart, { recursive: true, force: true })
            }
        }
    )
})
