import type { IntervalHistogram } from "node:perf_hooks"
import { duration } from "./log"

const NANOSECONDS_PER_MS = 1_000_000

type Span = [startMs: number, endMs: number]

/** The runs of one step. */
interface Step {
    spans: Span[]
    longestMs: number
    /** Names the run that took longest, such as a release. Called once the breakdown gets written, since the title of a release may change while discovery runs. */
    longestName: () => string
}

/** What the breakdown says of one step. */
export interface StepTime {
    step: string
    count: number
    /** How long at least one run of the step ran. */
    coveredMs: number
    longestMs: number
    longestName: string
}

/**
 * Collects how long each step of one read of the releases took, for the breakdown that the output channel shows after the read.
 * Runs of one step overlap while they wait on helm, git or the disk. A moment that several runs share counts once.
 * The time that no step covered shows up as the rest, so that a step without a timer stands out.
 */
export class Timings {
    private readonly steps = new Map<string, Step>()
    private readonly tallies = new Map<string, Map<string, number>>()
    readonly startedMs: number

    constructor(private readonly now: () => number = () => performance.now()) {
        this.startedMs = now()
    }

    /** Runs `work` and adds its time to `step`. */
    async time<T>(step: string, name: string | (() => string), work: () => Promise<T>): Promise<T> {
        const start = this.now()
        try {
            return await work()
        } finally {
            this.add(step, name, [start, this.now()])
        }
    }

    /** Like `time`, for work that never waits. */
    timeSync<T>(step: string, name: string | (() => string), work: () => T): T {
        const start = this.now()
        try {
            return work()
        } finally {
            this.add(step, name, [start, this.now()])
        }
    }

    /** Adds a run of `step`. */
    add(step: string, name: string | (() => string), span: Span): void {
        const ms = span[1] - span[0]
        const longestName = typeof name === "string" ? () => name : name
        const known = this.steps.get(step)
        if (known === undefined) {
            this.steps.set(step, { spans: [span], longestMs: ms, longestName })
            return
        }
        known.spans.push(span)
        if (ms > known.longestMs) {
            known.longestMs = ms
            known.longestName = longestName
        }
    }

    /** Counts one `outcome` of `group`, such as a render that the cache held. */
    tally(group: string, outcome: string): void {
        let counts = this.tallies.get(group)
        if (counts === undefined) {
            counts = new Map()
            this.tallies.set(group, counts)
        }
        counts.set(outcome, (counts.get(outcome) ?? 0) + 1)
    }

    /** The time of each step, in the order that each step first ran. */
    stepTimes(): StepTime[] {
        return [...this.steps].map(([step, { spans, longestMs, longestName }]) => ({
            step,
            count: spans.length,
            coveredMs: covered(spans),
            longestMs,
            longestName: longestName()
        }))
    }

    /** The time up to `endMs` that no run of any step covered. */
    restMs(endMs = this.now()): number {
        const spans = [...this.steps.values()].flatMap((step) => step.spans)
        return Math.max(0, endMs - this.startedMs - covered(spans))
    }

    /**
     * The lines of the breakdown, such as `Chart loads: 12 in 1.4 s, longest 0.3 s for web`.
     * A line per group of outcomes follows. The last line names the time that no step covered.
     */
    lines(endMs = this.now()): string[] {
        const steps = this.stepTimes().map(({ step, count, coveredMs, longestMs, longestName }) => {
            const of = longestName === "" ? "" : ` for ${longestName}`
            if (count === 1) return `${step}: ${duration(coveredMs)}${of}`
            return `${step}: ${count} in ${duration(coveredMs)}, longest ${duration(longestMs)}${of}`
        })
        const tallies = [...this.tallies].map(([group, counts]) => `${group}: ${tallyText(counts)}`)
        return [...steps, ...tallies, `Other work: ${duration(this.restMs(endMs))}`]
    }
}

/** Names each outcome with its count, such as `9 taken, 2 with changed values`. */
export function tallyText(counts: ReadonlyMap<string, number>): string {
    return [...counts].map(([outcome, count]) => `${count} ${outcome}`).join(", ")
}

/** How long at least one of `spans` ran. */
function covered(spans: readonly Span[]): number {
    let total = 0
    let reach = -Infinity
    for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
        if (end <= reach) continue
        total += end - Math.max(start, reach)
        reach = end
    }
    return total
}

/**
 * How long work held the event loop, in all and at the longest, from the samples of `monitorEventLoopDelay`.
 * Each step that waits for the disk or a process waits as well while other work, such as another extension, holds the thread.
 * `delays` samples every `resolutionMs` and counts that interval in each sample. Undefined where it took no sample.
 */
export function blockedTime(
    delays: Pick<IntervalHistogram, "count" | "mean" | "max">,
    resolutionMs: number
): { totalMs: number; longestMs: number } | undefined {
    if (delays.count === 0) return undefined
    const meanMs = Math.max(0, delays.mean / NANOSECONDS_PER_MS - resolutionMs)
    return {
        totalMs: meanMs * delays.count,
        longestMs: Math.max(0, delays.max / NANOSECONDS_PER_MS - resolutionMs)
    }
}

/** The line of the breakdown on `blockedTime`, such as `Event loop blocked: 9.0 s in all, longest 290 ms`. */
export function loopDelayLine(delays: IntervalHistogram, resolutionMs: number): string | undefined {
    const blocked = blockedTime(delays, resolutionMs)
    if (blocked === undefined) return undefined
    return `Event loop blocked: ${duration(blocked.totalMs)} in all, longest ${duration(blocked.longestMs)}`
}

/** Runs `work`, adding its time to `step` of `timings` where a caller collects them. */
export function timed<T>(
    timings: Timings | undefined,
    step: string,
    name: string | (() => string),
    work: () => Promise<T>
): Promise<T> {
    return timings === undefined ? work() : timings.time(step, name, work)
}

/** Like `timed`, for work that never waits. */
export function timedSync<T>(
    timings: Timings | undefined,
    step: string,
    name: string | (() => string),
    work: () => T
): T {
    return timings === undefined ? work() : timings.timeSync(step, name, work)
}
