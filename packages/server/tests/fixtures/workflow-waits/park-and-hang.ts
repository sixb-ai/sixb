import type { Storage } from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../../../workflow-worker/src"
import { approveInvoice, createProjectHost } from "./project"

// A worker process that starts one approval run and stops in the middle of its park: the review is
// written in the park's transaction, which never commits. The test kills this process there.

const [connectionString, schemaName, runId] = process.argv.slice(2)
if (!connectionString || !schemaName || !runId) {
  throw new Error("[Test] Usage: park-and-hang.ts <connection-string> <schema> <run-id>")
}

const { host, storage } = createProjectHost({ connectionString, schemaName })

const transaction = storage.transaction.bind(storage)
storage.transaction = ((run: (tx: Storage) => Promise<unknown>, options?: unknown) =>
  transaction(
    (tx) =>
      run(
        new Proxy(tx, {
          get(target, property) {
            if (property !== "workflowInterventions") return bound(target, property)

            const interventions = target.workflowInterventions
            if (!interventions) return interventions

            return new Proxy(interventions, {
              get(store, method) {
                if (method !== "create") return bound(store, method)

                return async (input: Parameters<typeof store.create>[0]) => {
                  await store.create(input)
                  console.log("parking")
                  return new Promise<never>(() => {})
                }
              },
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

await createTestSixb(host).workflows.requestById({
  workflowId: approveInvoice().id,
  runId,
  input: { invoice: { objectTypeId: "Invoice", primaryId: "inv-2026-0417" } },
})

await new WorkflowWorker(host).start()
