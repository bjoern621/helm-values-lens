import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { busyText, STEP_HOLD_MS, STEP_SHOW_DELAY_MS, Steps } from "../src/editor/steps"
import type { Activity } from "../src/workspace"

const web: Activity = { kind: "download", name: "web 1.2.0" }
const api: Activity = { kind: "render", name: "api" }
const worker: Activity = { kind: "download", name: "worker 0.3.0" }

describe("the step that the status bar names", () => {
    let steps: Steps
    let changes: number

    beforeEach(() => {
        vi.useFakeTimers()
        changes = 0
        steps = new Steps(() => changes++)
    })
    afterEach(() => {
        steps.dispose()
        vi.useRealTimers()
    })

    it("names a step once it has run for a moment", () => {
        steps.start(web)
        expect(steps.label()).toBeUndefined()
        const before = changes
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS)
        expect(changes).toBeGreaterThan(before)
        expect(steps.label()).toBe("Downloading web 1.2.0")
    })

    it("never names a step that ends at once", () => {
        steps.start(web)
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS / 2)
        steps.end(web)
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS)
        expect(steps.label()).toBeUndefined()
    })

    it("names the newest step with the count of the others", () => {
        steps.start(web)
        vi.advanceTimersByTime(100)
        steps.start(worker)
        vi.advanceTimersByTime(100)
        steps.start(api)
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS)
        expect(steps.label()).toBe("Rendering api (+2)")
    })

    it("keeps a long step named while a newer one has run for less than a moment", () => {
        steps.start(web)
        vi.advanceTimersByTime(2000)
        steps.start(api)
        expect(steps.label()).toBe("Downloading web 1.2.0")
    })

    it("keeps the name of a step that ended until the next step shows", () => {
        steps.start(web)
        vi.advanceTimersByTime(1000)
        steps.end(web)
        vi.advanceTimersByTime(STEP_HOLD_MS - 100)
        steps.start(worker)
        for (let ms = 0; ms < STEP_SHOW_DELAY_MS; ms += 50) {
            expect(steps.label()).toBe("Downloading web 1.2.0")
            vi.advanceTimersByTime(50)
        }
        expect(steps.label()).toBe("Downloading worker 0.3.0")
    })

    it("lets go of the name of a step that ended once no step follows", () => {
        steps.start(web)
        vi.advanceTimersByTime(1000)
        steps.end(web)
        expect(steps.label()).toBe("Downloading web 1.2.0")
        const before = changes
        vi.advanceTimersByTime(STEP_HOLD_MS)
        expect(changes).toBeGreaterThan(before)
        expect(steps.label()).toBeUndefined()
    })

    it("cuts a long name short", () => {
        steps.start({ kind: "render", name: "a-release-whose-name-runs-on-and-on (cluster-a)" })
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS)
        expect(steps.label()).toBe("Rendering a-release-whose-name-runs-on-…")
    })

    it("lists every running step with its time and counts the finished ones", () => {
        steps.start(web)
        vi.advanceTimersByTime(3000)
        steps.start(api)
        vi.advanceTimersByTime(1000)
        expect(steps.tooltip()).toEqual([
            "web 1.2.0: downloading for 4 s",
            "api: rendering for 1 s"
        ])
        steps.end(web)
        expect(steps.tooltip()).toEqual([
            "api: rendering for 1 s",
            "Downloaded 1 chart and rendered 0 releases so far."
        ])
        steps.reset()
        expect(steps.tooltip()).toEqual(["api: rendering for 1 s"])
    })

    it("names a range that resolves and counts it as a downloaded chart", () => {
        const range: Activity = { kind: "resolve", name: "web ^1.2.0" }
        steps.start(range)
        vi.advanceTimersByTime(STEP_SHOW_DELAY_MS)
        expect(steps.label()).toBe("Resolving web ^1.2.0")
        expect(steps.tooltip()).toEqual(["web ^1.2.0: resolving for 1 s"])
        steps.end(range)
        expect(steps.tooltip()).toEqual(["Downloaded 1 chart and rendered 0 releases so far."])
    })

    it("moves the times in the tooltip on while a step runs", () => {
        steps.start(web)
        const before = changes
        vi.advanceTimersByTime(3000)
        expect(changes - before).toBeGreaterThanOrEqual(3)
        steps.end(web)
        const after = changes
        vi.advanceTimersByTime(5000)
        expect(changes - after).toBeLessThanOrEqual(1)
    })
})

describe("busyText", () => {
    it("adds the count of releases to a step", () => {
        expect(
            busyText({ kind: "reading", done: 12, total: 40 }, "Downloading web 1.2.0 (+2)")
        ).toBe("Downloading web 1.2.0 (+2) · 12/40 releases")
        expect(busyText({ kind: "reading", done: 0, total: 1 }, "Rendering api")).toBe(
            "Rendering api · 0/1 release"
        )
    })

    it("falls back to the progress without a step", () => {
        expect(busyText({ kind: "reading", done: 12, total: 40 }, undefined)).toBe(
            "Reading releases 12/40"
        )
        expect(busyText({ kind: "reading", done: 0, total: 0 }, undefined)).toBe("Finding releases")
        expect(busyText(undefined, undefined)).toBeUndefined()
    })

    it("names a step of a replaced discovery after its progress ended", () => {
        expect(busyText(undefined, "Rendering api")).toBe("Rendering api")
    })
})
