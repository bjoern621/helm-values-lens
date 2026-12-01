import type { CheckoutHead } from "./gitHead"
import { maxVersion } from "./semver"

/** How many characters of a commit a message shows, as `git log --oneline` does. */
const SHORT_COMMIT_LENGTH = 7

/**
 * Compares the `targetRevision` of a source with what its checkout holds, the way Argo CD resolves the revision:
 * a full commit, a version or a constraint over the tags, a branch, a tag or a full ref name, then the start of a commit.
 * Names the difference in a problem, such as `targetRevision v1.2.0 differs from the branch main checked out in web`.
 * Undefined where both agree, for an empty revision or `HEAD`, and where the checkout lacks what it takes to tell, such as a branch that was never fetched.
 */
export function revisionProblem(
    revision: string,
    head: CheckoutHead,
    checkoutName: string,
    tagPrefix = ""
): string | undefined {
    const wanted = revision.trim()
    if (wanted === "" || wanted === "HEAD" || head.commit === undefined) return undefined
    const differs = (resolved: string) =>
        `targetRevision ${resolved === wanted ? wanted : `${wanted} (${resolved})`} differs from ${described(head)} checked out in ${checkoutName}`
    if (/^[0-9a-f]{40}$/i.test(wanted))
        return wanted.toLowerCase() === head.commit ? undefined : differs(wanted)

    const tags = head.refs.flatMap((ref) =>
        ref.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : []
    )
    const resolved = maxVersion(wanted, tags, tagPrefix) ?? wanted
    if (head.branch === resolved || `refs/heads/${head.branch}` === resolved) return undefined
    const candidates = head.refs.filter((ref) => namedBy(ref, resolved))
    if (candidates.length > 0) {
        const commits = candidates.map((ref) => head.commitOf(ref))
        if (commits.includes(head.commit) || commits.includes(undefined)) return undefined
        return differs(resolved)
    }
    if (/^[0-9a-f]{7,}$/i.test(resolved))
        return head.commit.startsWith(resolved.toLowerCase()) ? undefined : differs(resolved)
    return undefined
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
    return `the commit ${head.commit!.slice(0, SHORT_COMMIT_LENGTH)}`
}
