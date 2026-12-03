import { existsSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import {
    dropStalePartials,
    moveIfFree,
    moveIntoPlace,
    partialPath,
    removeTree,
    TargetTakenError
} from "./move"

/**
 * Hands out a partial path for `target`, after creating the folder of `target` and removing the partials in it that a closed window left behind.
 * The partial path does not exist yet.
 * The caller fills it and moves it to `target` with `placeInto`, or removes it.
 */
export async function freshPartial(target: string): Promise<string> {
    const parent = dirname(target)
    await mkdir(parent, { recursive: true })
    await dropStalePartials(parent)
    return partialPath(target)
}

/**
 * Moves `from` to `target`.
 * Without `isComplete`, `from` replaces `target`.
 * With it, a `target` that it accepts stays, since another window may read it. `from` goes.
 * Such a window may put `target` in place while this move runs: the move then counts as done.
 * A `target` that `isComplete` refuses, such as one that an older version of the extension left half written, gets replaced.
 */
export async function placeInto(
    from: string,
    target: string,
    isComplete?: (target: string) => boolean
): Promise<void> {
    if (isComplete?.(target) === true) {
        await removeTree(from)
        return
    }
    try {
        if (isComplete === undefined || existsSync(target)) await moveIntoPlace(from, target)
        else await moveIfFree(from, target)
    } catch (error) {
        await removeTree(from)
        if (!(error instanceof TargetTakenError) || isComplete?.(target) !== true) throw error
    }
}

/**
 * Writes an entry of the cache at `target`: `fill` writes a partial path, which then moves to `target` with `placeInto`.
 * A reader of `target` sees the whole entry or none, in this window and in every other.
 * Where `fill` fails, the partial goes and the error gets thrown.
 */
export async function writeIntoPlace(
    target: string,
    fill: (partial: string) => Promise<void>,
    isComplete?: (target: string) => boolean
): Promise<void> {
    const partial = await freshPartial(target)
    try {
        await fill(partial)
    } catch (error) {
        await removeTree(partial)
        throw error
    }
    await placeInto(partial, target, isComplete)
}
