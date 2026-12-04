import { readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { deserialize, serialize } from "node:v8"
import { pruneUnread, touch, writeIntoPlace } from "./diskCache"
import { sha256 } from "./hash"
import { type Log, SILENT } from "./log"
import { messageOf } from "./text"
import type { Discovery } from "./workspace"

/**
 * Raise it with a change to the shape of what a discovery holds, such as a new field of `Release`, `LoadedChart` or `Trace`.
 * A snapshot kept under another value then counts as missing, since the views would read fields that it lacks.
 */
export const RELEASE_SNAPSHOT_SCHEMA = 1

/** A snapshot that no window read or wrote for this long gets deleted, such as one of a workspace that nobody opens. */
export const RELEASE_SNAPSHOT_UNREAD_LIFETIME_MS = 30 * 24 * 60 * 60_000

/** What a snapshot keeps of a discovery. The render cache keeps the renders. */
export type Snapshot = Omit<Discovery, "rendered" | "helmMissing">

interface Stored {
    schema: number
    roots: string[]
    discovery: Snapshot
}

/**
 * Keeps the releases that the last read of a workspace found, one file per set of workspace folders.
 * A start shows them at once, while the read runs again and replaces them.
 * `v8.serialize` writes the Maps and Sets of a release and keeps a chart that several releases share as one object.
 */
export class ReleaseSnapshots {
    /** @param dir the folder of the snapshots, which this class owns */
    constructor(
        private readonly dir: string,
        private readonly schema: number = RELEASE_SNAPSHOT_SCHEMA
    ) {}

    /** The snapshot of the workspace of `roots`. Undefined where none exists, it cannot be read or it has another schema. */
    read(roots: readonly string[], log: Log = SILENT): Snapshot | undefined {
        const file = this.fileOf(roots)
        let stored: Stored
        try {
            // A promised read waits one turn of the event loop per 512 KB, and a busy extension host makes each turn last.
            stored = deserialize(readFileSync(file)) as Stored
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                log.debug(`Could not read the releases of the last start: ${messageOf(error)}`)
            return undefined
        }
        if (stored?.schema !== this.schema) {
            log.debug(
                "Skipped the releases of the last start, since another version of the extension kept them"
            )
            return undefined
        }
        if (JSON.stringify(stored.roots) !== JSON.stringify(roots)) return undefined
        touch(file)
        return stored.discovery
    }

    /** Keeps the releases of `discovery` as the snapshot of the workspace of `roots`. Throws where the write fails. */
    async write(roots: readonly string[], discovery: Snapshot): Promise<void> {
        const stored: Stored = {
            schema: this.schema,
            roots: [...roots],
            discovery: {
                releases: discovery.releases,
                failures: discovery.failures,
                renderErrors: discovery.renderErrors,
                notes: discovery.notes,
                logs: discovery.logs,
                index: discovery.index
            }
        }
        const data = serialize(stored)
        await writeIntoPlace(this.fileOf(roots), (partial) => writeFile(partial, data))
    }

    prune(now = Date.now()): Promise<void> {
        return pruneUnread(this.dir, RELEASE_SNAPSHOT_UNREAD_LIFETIME_MS, now)
    }

    private fileOf(roots: readonly string[]): string {
        return join(this.dir, `${sha256(JSON.stringify(roots), 32)}.bin`)
    }
}
