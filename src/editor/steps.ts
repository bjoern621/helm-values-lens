import { countOf } from "../text"
import type { Activity } from "../workspace"
import type { Progress } from "./state"

/** How long a step runs before the status bar names it. A download or a render that ends sooner would flicker by. */
export const STEP_SHOW_DELAY_MS = 500

/**
 * How long the status bar keeps naming a step after it ends.
 * A step that starts meanwhile keeps the name up until the status bar names that step, which spares a flash of the progress between two downloads.
 */
export const STEP_HOLD_MS = 300

/** How many characters of a name the status bar shows, so that a long name never pushes the other items away. */
export const STEP_NAME_MAX_CHARS = 30

/** How often the times in the tooltip move on while a step runs. */
const STEP_TICK_MS = 1000

interface Running {
    activity: Activity
    started: number
}

/**
 * Keeps the downloads, renders and Git fetches of the current discovery and picks the one that the status bar names.
 * `changed` fires whenever the text or the tooltip would read differently.
 */
export class Steps {
    private readonly running: Running[] = []
    private held: { label: string; ended: number } | undefined
    private downloaded = 0
    private rendered = 0
    private readonly timers = new Set<ReturnType<typeof setTimeout>>()
    private ticker: ReturnType<typeof setInterval> | undefined

    constructor(private readonly changed: () => void) {}

    dispose(): void {
        for (const timer of this.timers) clearTimeout(timer)
        this.timers.clear()
        clearInterval(this.ticker)
        this.ticker = undefined
    }

    /** Starts counting the downloads and renders of a new discovery. Steps of the discovery before keep running. */
    reset(): void {
        this.downloaded = 0
        this.rendered = 0
        this.changed()
    }

    start(activity: Activity): void {
        this.running.push({ activity, started: Date.now() })
        this.later(STEP_SHOW_DELAY_MS)
        this.ticker ??= setInterval(() => this.changed(), STEP_TICK_MS)
        this.changed()
    }

    /** Ends a step that `start` got with the same object. Nothing happens for another object. */
    end(activity: Activity): void {
        const index = this.running.findIndex((step) => step.activity === activity)
        if (index === -1) return
        const now = Date.now()
        const [step] = this.running.splice(index, 1)
        if (activity.kind === "render") this.rendered++
        else if (activity.kind !== "fetch") this.downloaded++
        if (now - step!.started >= STEP_SHOW_DELAY_MS) {
            this.held = { label: stepLabel(activity), ended: now }
            this.later(STEP_HOLD_MS)
        }
        if (this.running.length === 0) {
            clearInterval(this.ticker)
            this.ticker = undefined
        }
        this.changed()
    }

    /**
     * Names the newest step that has run for `STEP_SHOW_DELAY_MS`, with the count of the others that have, such as "Downloading web 1.2.0 (+2)".
     * Undefined while no step has run that long and no step ended within `STEP_HOLD_MS`.
     */
    label(): string | undefined {
        const now = Date.now()
        const shown = this.running.filter((step) => now - step.started >= STEP_SHOW_DELAY_MS)
        const newest = shown.reduce<Running | undefined>(
            (found, step) => (found === undefined || step.started >= found.started ? step : found),
            undefined
        )
        if (newest !== undefined) {
            const others = shown.length - 1
            return others > 0
                ? `${stepLabel(newest.activity)} (+${others})`
                : stepLabel(newest.activity)
        }
        const held = this.held
        if (held === undefined) return undefined
        const holdEnds = held.ended + STEP_HOLD_MS
        if (now < holdEnds || this.running.some((step) => step.started <= holdEnds))
            return held.label
        return undefined
    }

    /** One line per running step with how long it has run, such as "web 1.2.0: downloading for 4 s", and the count of finished steps. */
    tooltip(): string[] {
        const now = Date.now()
        const lines = this.running.map(
            ({ activity, started }) =>
                `${activity.name}: ${STEP_VERBS[activity.kind].toLowerCase()} for ${seconds(now - started)}`
        )
        if (this.downloaded + this.rendered > 0)
            lines.push(
                `Downloaded ${countOf(this.downloaded, "chart")} and rendered ${countOf(this.rendered, "release")} so far.`
            )
        return lines
    }

    private later(ms: number): void {
        const timer = setTimeout(() => {
            this.timers.delete(timer)
            this.changed()
        }, ms)
        this.timers.add(timer)
    }
}

/** The text of the status bar while the extension works in the background, or undefined while it rests. */
export function busyText(
    progress: Progress | undefined,
    step: string | undefined
): string | undefined {
    if (step === undefined) return progress === undefined ? undefined : progressText(progress)
    if (progress?.kind !== "reading" || progress.total === 0) return step
    return `${step} · ${progress.done}/${countOf(progress.total, "release")}`
}

function progressText({ kind, done, total }: Progress): string {
    if (kind === "reading" && total === 0) return "Finding releases"
    return `${kind === "reading" ? "Reading" : "Rendering"} releases ${done}/${total}`
}

export function progressTooltip({ kind, done, total }: Progress): string {
    if (kind === "reading" && total === 0)
        return "Searching the workspace folders for charts and the files that deploy them."
    return kind === "reading"
        ? `Read ${done} of ${total} Helm releases so far. A chart that renders Argo CD Applications adds their releases to the total.`
        : `Rendered ${done} of ${total} Helm releases with helm template.`
}

const STEP_VERBS: Record<Activity["kind"], string> = {
    download: "Downloading",
    resolve: "Resolving",
    render: "Rendering",
    fetch: "Fetching"
}

function stepLabel({ kind, name }: Activity): string {
    const short =
        name.length > STEP_NAME_MAX_CHARS ? `${name.slice(0, STEP_NAME_MAX_CHARS - 1)}…` : name
    return `${STEP_VERBS[kind]} ${short}`
}

function seconds(ms: number): string {
    return `${Math.max(1, Math.round(ms / 1000))} s`
}
