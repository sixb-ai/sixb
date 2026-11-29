import type { Storage } from "@sixb/core"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { createProjectHost } from "./project"

// A worker process that resumes one answered approval and stops as it records the answer: the
// resume and the answer share a transaction, which never commits. The test kills this process there.

const [connectionString, schemaName, runId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId) {
  throw new Error("[Test] Usage: resume-and-hang.ts <connection-string> <schema> <run-id>")
}

const { host, storage } = createProjectHost({ connectionString, schemaName })

const transaction = storage.transaction.bind(storage)
storage.transaction = ((run: (tx: Storage) => Promise<unknown>, options?: unknown) =>
  transaction(
    (tx) =>
      run(
        new Proxy(tx, {
          get(target, property) {
            const runs = target.workflowRuns
            if (property !== "workflowRuns" || !runs) return bound(target, property)

            const nodes = new Proxy(runs.nodes, {
              get(store, method) {
                if (method !== "finish") return bound(store, method)

                return async (input: Parameters<typeof store.finish>[0]) => {
                  if (input.id !== `${runId}:node:1`) return store.finish(input)

                  console.log("resuming")
                  return new Promise<never>(() => {})
                }
              },
            })

            return new Proxy(runs, {
              get: (store, name) => (name === "nodes" ? nodes : bound(store, name)),
            })
          },
        })
      ),
    options as Parameters<typeof transaction>[1]
  )) as typeof storage.transaction

function bound(target: object, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property)
  return typeof value === "function" ? value.bind(target) : value
}

// This process's queue is its own: it asks for the resume the submission already asked for.
const run = await storage.workflowRuns.getById({ projectId: host.id, id: runId })
if (!run) throw new Error(`[Test] Run '${runId}' was not found.`)
await enqueueWorkflowResume(host.queues.workflows, { projectId: host.id, run })

await new WorkflowWorker(host).start()
