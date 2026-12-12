import type { SixbHostView } from "@sixb/core"
import { subscribeQueuedAgentTurns } from "@sixb/core/internal/agents/streams"
import { mergeReadyCounts } from "@sixb/core/internal/storage"
import type { WorkerKind } from "@sixb/core/internal/workers"
import { AgentWorker } from "./worker"

const ORIGIN_REQUIRED =
  "requires --api-public-origin or SIXB_API_PUBLIC_ORIGIN (agent workers call the API)"

/**
 * Runs conversation turns and workflow agent nodes. They mostly wait on models, so one worker
 * holds eight. Its child agents are set by `SIXB_SUBAGENT_CONCURRENCY` (at once in the worker) and
 * `SIXB_SUBAGENT_CONCURRENCY_PER_RUN` (at once for one turn).
 */
export const agentWorkerKind: WorkerKind = {
  kind: "agent",
  slots: 8,
  required: (host) => agentRuntimeRequired(host.definitions) && Boolean(host.storage.agents),
  unmetRequirement: (host, context) =>
    agentRuntimeRequired(host.definitions) && !context.apiPublicOrigin ? ORIGIN_REQUIRED : null,
  create: (host, context) =>
    new AgentWorker(host, {
      apiBaseUrl: agentRuntimeRequired(host.definitions) ? requireOrigin(context) : undefined,
      concurrency: agentWorkerKind.slots,
      subagentConcurrency: count(context.env, "SIXB_SUBAGENT_CONCURRENCY"),
      subagentConcurrencyPerRun: count(context.env, "SIXB_SUBAGENT_CONCURRENCY_PER_RUN"),
      budget: context.budget,
    }),
  ready: async (host, { waitedMs }) => {
    const input = { projectId: host.id, waitedMs }
    return mergeReadyCounts(
      await Promise.all([
        host.storage.agents?.runs.countReady(input) ?? [],
        host.storage.workflowRuns?.agentNodes.countReady(input) ?? [],
      ])
    )
  },
  // A chat waits on its worker: start one the moment its turn is queued.
  wakeOn: (host, wake) => subscribeQueuedAgentTurns(host.broker, host.id, wake),
}

/** A language model or a workflow agent node: what an agent worker runs. */
function agentRuntimeRequired(definitions: SixbHostView["definitions"]): boolean {
  return (
    definitions.models?.language !== undefined ||
    definitions.workflows
      .list()
      .some((workflow) => workflow.nodes.some((node) => node.type === "agent"))
  )
}

function requireOrigin(context: { readonly apiPublicOrigin: string | undefined }): string {
  if (!context.apiPublicOrigin) {
    throw new Error(`[SixbAgentWorker] The agent worker ${ORIGIN_REQUIRED}.`)
  }
  return context.apiPublicOrigin
}

/** A positive count from the environment, or undefined to keep the worker's default. */
function count(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): number | undefined {
  const value = env[name]?.trim()
  if (!value) return undefined
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`[SixbAgentWorker] Invalid ${name} '${value}'. Use a positive integer.`)
  }
  return Number(value)
}
