/**
 * Semantic versions and constraints as Masterminds semver v3 reads them, which Argo CD uses to pick a Git tag for a `targetRevision` such as `1.2.*`.
 * https://github.com/Masterminds/semver/blob/master/constraints.go
 */

export interface Version {
    major: number
    minor: number
    patch: number
    pre: string
    /** The text as written, such as `v1.2`. */
    original: string
}

const VERSION =
    /^v?([0-9]+)(\.[0-9]+)?(\.[0-9]+)?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

/** Reads a version such as `v1.2` or `1.2.3-rc.1`, a missing minor or patch as 0. Undefined for any other text. */
export function parseVersion(text: string): Version | undefined {
    const match = VERSION.exec(text)
    if (match === null) return undefined
    const pre = match[4] ?? ""
    if (pre.split(".").some((part) => /^0\d+$/.test(part))) return undefined
    return {
        major: Number(match[1]),
        minor: match[2] === undefined ? 0 : Number(match[2].slice(1)),
        patch: match[3] === undefined ? 0 : Number(match[3].slice(1)),
        pre,
        original: text
    }
}

/** Negative where `a` sorts below `b`, positive above, 0 for the same version. Build metadata counts for nothing. */
export function compareVersions(a: Version, b: Version): number {
    const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch
    if (core !== 0) return Math.sign(core)
    if (a.pre === b.pre) return 0
    if (a.pre === "") return 1
    if (b.pre === "") return -1
    const left = a.pre.split(".")
    const right = b.pre.split(".")
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const order = comparePrePart(left[index] ?? "", right[index] ?? "")
        if (order !== 0) return order
    }
    return 0
}

/** A number sorts below a word. A missing part sorts below any part. */
function comparePrePart(a: string, b: string): number {
    if (a === b) return 0
    if (a === "") return -1
    if (b === "") return 1
    const aNumber = /^\d+$/.test(a)
    const bNumber = /^\d+$/.test(b)
    if (aNumber && bNumber) return Number(a) > Number(b) ? 1 : -1
    if (aNumber) return -1
    if (bNumber) return 1
    return a > b ? 1 : -1
}

interface Constraint {
    op: string
    con: Version
    /** True where a part of the version was left out or written as `x`, such as `1.x` or `1`. */
    dirty: boolean
    minorDirty: boolean
    patchDirty: boolean
}

/** One list per `||` group, whose constraints all have to hold. */
interface Constraints {
    groups: { constraints: Constraint[]; withPre: boolean }[]
}

const PART = "[0-9xX*]+"
const CONSTRAINT_VERSION = `v?(${PART})(\\.${PART})?(\\.${PART})?(-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`
const PLAIN_VERSION = CONSTRAINT_VERSION.replace(/\((?!\?)/g, "(?:")
const OPS = "=||!=|>|<|>=|=>|<=|=<|~|~>|\\^"
const ONE = new RegExp(`^\\s*(${OPS})\\s*(${CONSTRAINT_VERSION})\\s*$`)
const FIND = new RegExp(`(?:${OPS})\\s*${PLAIN_VERSION}`, "g")
const VALID = new RegExp(
    `^(?:\\s*(?:${OPS})\\s*${PLAIN_VERSION}\\s*)(?:(?:\\s+|,\\s*)(?:${OPS})\\s*${PLAIN_VERSION}\\s*)*$`
)
const RANGE = new RegExp(`\\s*(${PLAIN_VERSION})\\s+-\\s+(${PLAIN_VERSION})\\s*`, "g")

const isX = (part: string | undefined) => part === "x" || part === "X" || part === "*"

/** Reads a constraint such as `^1.2`, `>= 1.0, < 2.0 || 3.x` or `1.0 - 1.4`. Undefined where Masterminds refuses it. */
export function parseConstraints(text: string): Constraints | undefined {
    const rewritten = text.replace(
        RANGE,
        (_, low: string, high: string) => `>= ${low}, <= ${high} `
    )
    const groups: Constraints["groups"] = []
    for (const group of rewritten.split("||")) {
        if (!VALID.test(group)) return undefined
        const constraints: Constraint[] = []
        for (const one of group.match(FIND) ?? [group]) {
            const constraint = parseConstraint(one)
            if (constraint === undefined) return undefined
            constraints.push(constraint)
        }
        groups.push({ constraints, withPre: constraints.some((each) => each.con.pre !== "") })
    }
    return { groups }
}

function parseConstraint(text: string): Constraint | undefined {
    const match = ONE.exec(text)
    if (match === null) return undefined
    const [, op = "", , major, minor, patch, pre = ""] = match
    let version: string
    let dirty = true
    let minorDirty = false
    let patchDirty = false
    if (isX(major) || major === undefined) version = `0.0.0${pre}`
    else if (minor === undefined || isX(minor.slice(1))) {
        minorDirty = true
        version = `${major}.0.0${pre}`
    } else if (patch === undefined || isX(patch.slice(1))) {
        patchDirty = true
        version = `${major}${minor}.0${pre}`
    } else {
        dirty = false
        version = match[2]!
    }
    const con = parseVersion(version)
    if (con === undefined) return undefined
    return { op, con, dirty, minorDirty, patchDirty }
}

/** True if the version meets one `||` group of the constraints. A prerelease meets a group alone where that group names a prerelease. */
export function satisfies(version: Version, constraints: Constraints): boolean {
    return constraints.groups.some(
        (group) =>
            (version.pre === "" || group.withPre) &&
            group.constraints.every((constraint) => check(version, constraint))
    )
}

function check(v: Version, c: Constraint): boolean {
    const order = compareVersions(v, c.con)
    switch (c.op) {
        case "":
        case "=":
            return c.dirty ? tilde(v, c) : order === 0
        case "!=":
            return notEqual(v, c)
        case ">":
            if (!c.dirty) return order > 0
            if (v.major !== c.con.major) return v.major > c.con.major
            if (c.minorDirty) return false
            if (c.patchDirty) return v.minor > c.con.minor
            return order > 0
        case "<":
            return order < 0
        case ">=":
        case "=>":
            return order >= 0
        case "<=":
        case "=<":
            if (!c.dirty) return order <= 0
            if (v.major > c.con.major) return false
            return !(v.major === c.con.major && v.minor > c.con.minor && !c.minorDirty)
        case "~":
        case "~>":
            return tilde(v, c)
        case "^":
            return caret(v, c)
    }
    return false
}

function notEqual(v: Version, c: Constraint): boolean {
    if (c.dirty) {
        if (c.con.major !== v.major) return true
        if (c.minorDirty) return false
        if (c.con.minor !== v.minor) return true
        if (c.patchDirty) return (v.pre !== "" || c.con.pre !== "") && v.pre !== c.con.pre
        if (c.con.patch !== v.patch) return true
    }
    return compareVersions(v, c.con) !== 0
}

function tilde(v: Version, c: Constraint): boolean {
    if (compareVersions(v, c.con) < 0) return false
    const { major, minor, patch } = c.con
    if (major === 0 && minor === 0 && patch === 0 && !c.minorDirty && !c.patchDirty) return true
    if (v.major !== major) return false
    return v.minor === minor || c.minorDirty
}

function caret(v: Version, c: Constraint): boolean {
    if (compareVersions(v, c.con) < 0) return false
    if (c.con.major > 0 || c.minorDirty) return v.major === c.con.major
    if (v.major > 0) return false
    if (c.con.minor > 0 || c.patchDirty) return v.minor === c.con.minor
    if (v.minor > 0) return false
    return v.patch === c.con.patch
}

/**
 * The tag that Argo CD checks out for a `targetRevision`, as `MaxVersion` of Argo CD picks it.
 * A version such as `v1.2.0` names its tag as written.
 * A constraint such as `^1.2` takes the highest tag that meets it, among the tags that start with `tagPrefix`, the prefix left out for the comparison.
 * Undefined for any other revision, such as a branch, and for a constraint that no tag meets.
 */
export function maxVersion(
    revision: string,
    tags: readonly string[],
    tagPrefix = ""
): string | undefined {
    if (parseVersion(revision) !== undefined) return tagPrefix + revision
    const constraints = parseConstraints(revision)
    if (constraints === undefined) return undefined
    let best: Version | undefined
    for (const tag of tags) {
        if (!tag.startsWith(tagPrefix)) continue
        const version = parseVersion(tag.slice(tagPrefix.length))
        if (version === undefined || !satisfies(version, constraints)) continue
        if (best === undefined || compareVersions(version, best) > 0) best = version
    }
    return best === undefined ? undefined : tagPrefix + best.original
}

/**
 * The tag that Flux checks out for `spec.ref.semver` of a GitRepository, as `cloneSemVer` of `fluxcd/pkg` picks it:
 * the highest tag that meets the constraint, among the tags of three parts such as `v1.2.3`.
 * Undefined for a constraint that Masterminds refuses or that no tag meets.
 */
export function fluxSemverTag(constraint: string, tags: readonly string[]): string | undefined {
    const constraints = parseConstraints(constraint)
    if (constraints === undefined) return undefined
    let best: Version | undefined
    for (const tag of tags) {
        // `ParseVersion` of `fluxcd/pkg/version` refuses a tag of fewer parts, such as `v1.2`.
        if (tag.split(".").length < 3) continue
        const version = parseVersion(tag)
        if (version === undefined || !satisfies(version, constraints)) continue
        if (best === undefined || compareVersions(version, best) > 0) best = version
    }
    return best?.original
}
