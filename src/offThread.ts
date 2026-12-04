import { Worker } from "node:worker_threads"
import type { Log } from "./log"
import { messageOf } from "./text"
import type { WorkspaceIndex } from "./workspace"

/** The walks of the disk that the worker runs, with the arguments and the result of each. */
export interface Jobs {
    walk: {
        args: { roots: readonly string[]; exclude: readonly string[] }
        result: WorkspaceIndex
    }
    treeStamps: { args: { dirs: string[] }; result: string[][] }
}

export type JobKind = keyof Jobs

/** A job sent to the worker. */
export interface Request<K extends JobKind = JobKind> {
    id: number
    kind: K
    args: Jobs[K]["args"]
}

/** The answer of the worker to the request of `id`. */
export type Reply = { id: number; result: unknown } | { id: number; error: string }

interface Pending {
    resolve: (result: unknown) => void
    reject: (error: unknown) => void
    inThread: () => unknown
}

/**
 * Runs walks of the disk in a worker thread.
 * An async walk on the extension host waits one turn of its event loop per folder, and other extensions decide how long a turn takes: 493 folders took 154 s.
 * A job in the worker waits for two turns, one to start and one to hand back its result.
 */
export class OffThread {
    private file: string | undefined
    private log: Log | undefined
    private worker: Worker | undefined
    private readonly pending = new Map<number, Pending>()
    private lastId = 0

    /** Sends each job from now on to the worker in `file`. Without a call, each job runs on the calling thread. */
    start(file: string, log: Log): void {
        this.file = file
        this.log = log
    }

    /** Ends the worker. A job that waits for it runs on the calling thread. */
    stop(): void {
        this.file = undefined
        this.dropWorker()
    }

    /** Runs a job in the worker, or `inThread` where no worker runs. */
    run<K extends JobKind>(
        kind: K,
        args: Jobs[K]["args"],
        inThread: () => Jobs[K]["result"]
    ): Promise<Jobs[K]["result"]> {
        const worker = this.running()
        if (worker === undefined) return Promise.resolve().then(inThread)
        const id = ++this.lastId
        return new Promise((resolve, reject) => {
            this.pending.set(id, {
                resolve: resolve as (result: unknown) => void,
                reject,
                inThread
            })
            // A job that waits keeps the process alive. An idle worker does not.
            worker.ref()
            worker.postMessage({ id, kind, args } satisfies Request<K>)
        })
    }

    /** The worker, started on the first job. */
    private running(): Worker | undefined {
        if (this.worker !== undefined || this.file === undefined) return this.worker
        let worker: Worker
        try {
            worker = new Worker(this.file)
        } catch (error) {
            this.fail(error)
            return undefined
        }
        worker.unref()
        worker.on("message", (reply: Reply) => this.settle(reply))
        worker.on("error", (error) => this.fail(error))
        worker.on("exit", (code) => {
            if (this.worker === worker) this.fail(`the worker exited with code ${code}`)
        })
        this.worker = worker
        return worker
    }

    private settle(reply: Reply): void {
        const pending = this.pending.get(reply.id)
        if (pending === undefined) return
        this.pending.delete(reply.id)
        if (this.pending.size === 0) this.worker?.unref()
        if ("error" in reply) pending.reject(new Error(reply.error))
        else pending.resolve(reply.result)
    }

    /** Runs every job from now on on the calling thread, the waiting ones included. */
    private fail(error: unknown): void {
        if (this.file === undefined) return
        this.file = undefined
        this.log?.warn(
            `Walks of the disk run on the extension host, since their worker stopped: ${messageOf(error)}`
        )
        this.dropWorker()
    }

    private dropWorker(): void {
        const worker = this.worker
        this.worker = undefined
        void worker?.terminate()
        const waiting = [...this.pending.values()]
        this.pending.clear()
        for (const job of waiting)
            Promise.resolve().then(job.inThread).then(job.resolve, job.reject)
    }
}

/** The worker of the extension host. The command line and the tests start none. */
export const offThread = new OffThread()
