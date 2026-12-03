import { createHash } from "node:crypto"

/**
 * The SHA-256 of `text` in hex, cut to its first `length` characters, or whole without `length`.
 * A caller that names a file or a folder in a cache keeps its length, since another length names another entry.
 */
export function sha256(text: string, length?: number): string {
    return createHash("sha256").update(text).digest("hex").slice(0, length)
}
