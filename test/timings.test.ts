import { describe, expect, it } from "vitest"
import { blockedTime, Timings } from "../src/timings"

/** Timings on a clock that reads 0 at the start and `state.at` after it. */
function clocked() {
    const state = { at: 0 }
    return { state, timings: new Timings(() => state.at) }
}

describe("Timings", () => {
    it("counts a moment that overlapping runs of one step share once", () => {
        const { timings } = clocked()
        timings.add("helm", "web", [0, 100])
        timings.add("helm", "api", [50, 120])
        timings.add("helm", "db", [200, 210])
        expect(timings.stepTimes()[0]).toMatchObject({ count: 3, coveredMs: 130 })
    })

    it("names the run that took longest", () => {
        const { timings } = clocked()
        timings.add("loads", "web", [0, 10])
        timings.add("loads", () => "api", [10, 40])
        timings.add("loads", "db", [40, 50])
        expect(timings.stepTimes()[0]).toMatchObject({ longestMs: 30, longestName: "api" })
    })

    it("leaves the time that no step covered as the rest, a run inside another counted once", () => {
        const { timings } = clocked()
        timings.add("lookups", "web", [0, 60])
        timings.add("loads", "web", [10, 20])
        timings.add("loads", "api", [80, 90])
        expect(timings.restMs(100)).toBe(30)
    })

    it("adds the run of work that throws", () => {
        const { state, timings } = clocked()
        expect(() =>
            timings.timeSync("loads", "web", () => {
                state.at = 5
                throw new Error("broken chart")
            })
        ).toThrow("broken chart")
        expect(timings.stepTimes()[0]).toMatchObject({ count: 1, coveredMs: 5 })
    })
})

describe("blockedTime", () => {
    it("leaves out the interval between two samples", () => {
        const ms = 1_000_000
        expect(blockedTime({ count: 3, mean: 120 * ms, max: 300 * ms }, 20)).toEqual({
            totalMs: 300,
            longestMs: 280
        })
    })

    it("counts an idle loop as blocked for no time", () => {
        expect(blockedTime({ count: 50, mean: 19_900_000, max: 20_100_000 }, 20)?.totalMs).toBe(0)
    })

    it("gives nothing without a sample", () => {
        expect(blockedTime({ count: 0, mean: NaN, max: 0 }, 20)).toBeUndefined()
    })
})
