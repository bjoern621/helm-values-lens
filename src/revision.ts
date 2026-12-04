import { shortCommit } from "./git"
import type { CheckoutHead } from "./gitHead"
import { fluxSemverTag, maxVersion } from "./semver"

/** The branch that source-controller clones for a GitRepository without `spec.ref`. */
const FLUX_DEFAULT_BRANCH = "master"

/**
 * The fields of `spec.ref` of a Flux GitRepository, in the order that `clone` of `fluxcd/pkg/git/gogit` weighs them, the strongest first.
 * The API docs put `semver` above `tag`.
 * The code takes `tag` first.
 */
export const GIT_REPOSITORY_REF_FIELDS = ["commit", "name", "tag", "semver", "branch"] as const

export type GitRepositoryRef = Partial<Record<(typeof GIT_REPOSITORY_REF_FIELDS)[number], string>>

/**
 * Compares the `targetRevision` of a source with what its checkout holds, the way Argo CD resolves the revision:
 * a full commit, a version or a constraint over the tags, a branch, a tag or a full ref name, then the start of a commit.
 * Names the difference in a problem, such as `targetRevision v1.2.0 differs from the branch main checked out in web`.
 * `field` names the revision at the start of the problem.
 * Undefined where both agree, for an empty revision or `HEAD`, and where the checkout lacks what it takes to tell, such as a branch that was never fetched.
 */
export function revisionProblem(
    revision: string,
    head: CheckoutHead,
    checkoutName: string,
    tagPrefix = "",
    field = "targetRevision"
): string | undefined {
    const wanted = revision.trim()
    if (wanted === "" || wanted === "HEAD" || head.commit === undefined) return undefined
    const differs = (resolved: string) =>
        `${field} ${resolved === wanted ? wanted : `${wanted} (${resolved})`} differs from ${described(head)} checked out in ${checkoutName}`
    if (/^[0-9a-f]{40}$/i.test(wanted))
        return wanted.toLowerCase() === head.commit ? undefined : differs(wanted)

    const tags = head.refs.flatMap((ref) =>
        ref.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : []
    )
    const resolved = maxVersion(wanted, tags, tagPrefix) ?? wanted
    if (head.branch === resolved || `refs/heads/${head.branch}` === resolved) return undefined
    const candidates = head.refs.filter((ref) => namedBy(ref, resolved))
    if (candidates.length > 0)
        return pointsElsewhere(head, candidates) ? differs(resolved) : undefined
    if (/^[0-9a-f]{7,}$/i.test(resolved))
        return head.commit.startsWith(resolved.toLowerCase()) ? undefined : differs(resolved)
    return undefined
}

/**
 * Compares the `spec.ref` of a Flux GitRepository with what its checkout holds, the way source-controller picks what to clone.
 * `commit` wins over `name`, `name` over `tag`, `tag` over `semver` and `semver` over `branch`.
 * Without any of them, source-controller clones the branch `master`.
 * Names the difference in a problem, such as `spec.ref.tag v1.2.0 of the GitRepository web differs from the branch main checked out in web`.
 * Undefined where both agree and where the checkout lacks what it takes to tell, such as a tag that was never fetched.
 */
export function gitRepositoryRefProblem(
    ref: GitRepositoryRef,
    head: CheckoutHead,
    repository: string,
    checkoutName: string
): string | undefined {
    if (head.commit === undefined) return undefined
    const field = GIT_REPOSITORY_REF_FIELDS.find((name) => (ref[name]?.trim() ?? "") !== "")
    const wanted = field === undefined ? FLUX_DEFAULT_BRANCH : ref[field]!.trim()
    const differs = (resolved = wanted) => {
        const named =
            field === undefined
                ? `the default branch ${wanted}`
                : `spec.ref.${field} ${resolved === wanted ? wanted : `${wanted} (${resolved})`}`
        return `${named} of the GitRepository ${repository} differs from ${described(head)} checked out in ${checkoutName}`
    }
    const differsUnlessAt = (candidates: readonly string[], resolved = wanted) =>
        pointsElsewhere(head, candidates) ? differs(resolved) : undefined
    const tagged = (tag: string) => head.refs.filter((each) => each === `refs/tags/${tag}`)
    switch (field) {
        case "commit":
            if (!/^[0-9a-f]{7,40}$/i.test(wanted)) return undefined
            return head.commit.startsWith(wanted.toLowerCase()) ? undefined : differs()
        case "name": {
            const branch = /^refs\/heads\/(.+)$/.exec(wanted)?.[1]
            if (branch === undefined)
                return differsUnlessAt(head.refs.filter((each) => each === wanted))
            return head.branch === branch ? undefined : differsUnlessAt(branchRefs(head, branch))
        }
        case "semver": {
            const tags = head.refs.flatMap((each) =>
                each.startsWith("refs/tags/") ? [each.slice("refs/tags/".length)] : []
            )
            const tag = fluxSemverTag(wanted, tags)
            return tag === undefined ? undefined : differsUnlessAt(tagged(tag), tag)
        }
        case "tag":
            return differsUnlessAt(tagged(wanted))
        default:
            return head.branch === wanted ? undefined : differsUnlessAt(branchRefs(head, wanted))
    }
}

/** The refs of a branch: the local one and the one of each remote. */
function branchRefs(head: CheckoutHead, branch: string): string[] {
    return head.refs.filter(
        (ref) =>
            ref === `refs/heads/${branch}` ||
            (ref.startsWith("refs/remotes/") &&
                ref.slice("refs/remotes/".length).replace(/^[^/]+\//, "") === branch)
    )
}

/**
 * True if the refs lead to commits that the checkout knows, none of them HEAD.
 * False for no refs.
 */
function pointsElsewhere(head: CheckoutHead, refs: readonly string[]): boolean {
    if (refs.length === 0) return false
    const commits = refs.map((ref) => head.commitOf(ref))
    return !commits.includes(head.commit) && !commits.includes(undefined)
}

/**
 * True if Argo CD would resolve `revision` to this ref: by its full name, or by its short name where the revision does not start with `refs/`.
 * A branch of a remote counts under its own name, since the remote holds it as a branch.
 */
function namedBy(ref: string, revision: string): boolean {
    if (ref === revision) return true
    if (revision.startsWith("refs/")) return false
    const short =
        /^refs\/(?:heads|tags)\/(.+)$/.exec(ref)?.[1] ??
        /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref)?.[1]
    return short === revision
}

/** Names what HEAD holds: its branch, else a tag on its commit, else the commit. */
function described(head: CheckoutHead): string {
    if (head.branch !== undefined) return `the branch ${head.branch}`
    const tag = head.refs.find(
        (ref) => ref.startsWith("refs/tags/") && head.commitOf(ref) === head.commit
    )
    if (tag !== undefined) return `the tag ${tag.slice("refs/tags/".length)}`
    return `the commit ${shortCommit(head.commit!)}`
}

/** The revision that a deployment file names for a Git source, as the tool that reads it spells it. */
export type GitRevision =
    { tool: "argo"; revision: string; tagPrefix?: string } | { tool: "flux"; ref: GitRepositoryRef }

/** Names a revision by the value that the source writes, such as `v1.2.0`, `main` or a short commit. Undefined where the source names none. */
export function revisionName(revision: GitRevision): string | undefined {
    if (revision.tool === "argo") return revision.revision.trim() || undefined
    const field = GIT_REPOSITORY_REF_FIELDS.find(
        (name) => (revision.ref[name]?.trim() ?? "") !== ""
    )
    if (field === undefined) return undefined
    const value = revision.ref[field]!.trim()
    return field === "commit" ? shortCommit(value) : value
}

/** Names a revision in a log line or a message, such as `v1.2.0` or `spec.ref.branch main`. */
export function revisionText(revision: GitRevision): string {
    if (revision.tool === "argo") return revisionName(revision) ?? "HEAD"
    const field = GIT_REPOSITORY_REF_FIELDS.find(
        (name) => (revision.ref[name]?.trim() ?? "") !== ""
    )
    return field === undefined
        ? `the default branch ${FLUX_DEFAULT_BRANCH}`
        : `spec.ref.${field} ${revision.ref[field]!.trim()}`
}

/**
 * True where the checkout holds another revision than the source names, as `revisionProblem` and `gitRepositoryRefProblem` tell.
 * False where both agree and where the checkout lacks what it takes to tell.
 */
export function differsFromCheckout(revision: GitRevision, head: CheckoutHead): boolean {
    return revision.tool === "argo"
        ? revisionProblem(revision.revision, head, "", revision.tagPrefix) !== undefined
        : gitRepositoryRefProblem(revision.ref, head, "", "") !== undefined
}

/** The refs of a mirror: each full ref name with the commit that it leads to, annotated tags peeled, in the order of their names. */
export interface MirrorRefs {
    /** The branch that HEAD of the remote named at the last clone or fetch, such as `refs/heads/main`. */
    head: string | undefined
    commits: ReadonlyMap<string, string>
}

/** A revision that resolved to a commit, or to the start of one, which the objects of the mirror have to complete. */
export type ResolvedRevision = { commit: string } | { abbreviated: string }

/**
 * Resolves a revision against the refs of a mirror, the way the tool resolves it against the remote.
 * Undefined for a revision that names no ref and no commit.
 */
export function resolveRevision(
    revision: GitRevision,
    refs: MirrorRefs
): ResolvedRevision | undefined {
    return revision.tool === "argo"
        ? resolveArgoRevision(revision.revision.trim(), revision.tagPrefix ?? "", refs)
        : resolveFluxRef(revision.ref, refs)
}

/**
 * Follows `lsRemote` and `resolveRevisionWithOptions` of `util/git/client.go` in Argo CD:
 * a full commit as it stands, the newest tag that a version constraint matches, a ref by its full or short name, then the start of a commit.
 * An empty revision stands for HEAD.
 */
function resolveArgoRevision(
    revision: string,
    tagPrefix: string,
    refs: MirrorRefs
): ResolvedRevision | undefined {
    if (/^[0-9a-f]{40}$/i.test(revision)) return { commit: revision.toLowerCase() }
    let wanted = revision === "" ? "HEAD" : revision
    wanted = maxVersion(wanted, tagNames(refs), tagPrefix) ?? wanted
    // Argo CD follows the symbolic HEAD before a branch that someone named `HEAD`.
    if (wanted === "HEAD" && refs.head !== undefined) {
        const commit = refs.commits.get(refs.head)
        if (commit !== undefined) return { commit }
    }
    const short = !wanted.startsWith("refs/")
    for (const [ref, commit] of refs.commits)
        if (ref === wanted || (short && shortRefName(ref) === wanted)) return { commit }
    if (/^[0-9a-f]{7,}$/i.test(wanted)) return { abbreviated: wanted.toLowerCase() }
    return undefined
}

/** Follows `clone` of `fluxcd/pkg/git/gogit`: the strongest field of `spec.ref` wins, and no field clones the branch `master`. */
function resolveFluxRef(ref: GitRepositoryRef, refs: MirrorRefs): ResolvedRevision | undefined {
    const field = GIT_REPOSITORY_REF_FIELDS.find((name) => (ref[name]?.trim() ?? "") !== "")
    const wanted = field === undefined ? FLUX_DEFAULT_BRANCH : ref[field]!.trim()
    const at = (name: string) => {
        const commit = refs.commits.get(name)
        return commit === undefined ? undefined : { commit }
    }
    switch (field) {
        case "commit":
            if (/^[0-9a-f]{40}$/i.test(wanted)) return { commit: wanted.toLowerCase() }
            return /^[0-9a-f]{7,}$/i.test(wanted)
                ? { abbreviated: wanted.toLowerCase() }
                : undefined
        case "name":
            return at(wanted)
        case "tag":
            return at(`refs/tags/${wanted}`)
        case "semver": {
            const tag = fluxSemverTag(wanted, tagNames(refs))
            return tag === undefined ? undefined : at(`refs/tags/${tag}`)
        }
        default:
            return at(`refs/heads/${wanted}`)
    }
}

function tagNames(refs: MirrorRefs): string[] {
    return [...refs.commits.keys()].flatMap((ref) =>
        ref.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : []
    )
}

/** The short name of a ref as go-git gives it: `main` for `refs/heads/main`, `pull/1/head` for `refs/pull/1/head`. */
function shortRefName(ref: string): string {
    return /^refs\/(?:heads\/|tags\/|remotes\/)?(.+)$/.exec(ref)?.[1] ?? ref
}
