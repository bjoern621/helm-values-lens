import { parentPort } from "node:worker_threads"
import type { Jobs, Reply, Request } from "./offThread"
import { treeStamp } from "./paths"
import { messageOf } from "./text"
import { indexWorkspace } from "./workspace"

const JOBS: { [K in keyof Jobs]: (args: Jobs[K]["args"]) => Jobs[K]["result"] } = {
    walk: ({ roots, exclude }) => indexWorkspace(roots, exclude),
    treeStamps: ({ dirs }) => dirs.map(treeStamp)
}

const port = parentPort
if (port === null) throw new Error("offThreadWorker must run in a worker thread")

port.on("message", ({ id, kind, args }: Request) => {
    let reply: Reply
    try {
        reply = { id, result: (JOBS[kind] as (args: Request["args"]) => unknown)(args) }
    } catch (error) {
        reply = { id, error: messageOf(error) }
    }
    port.postMessage(reply)
})
