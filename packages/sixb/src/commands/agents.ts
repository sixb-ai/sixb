import { type BackgroundRoleOptions, runBackgroundRole } from "../lib/background-role"
import { separateBrokerWarnings } from "../lib/shareable-providers"
import { failureOf } from "../lib/start-worker"
import { resolveAgentConcurrency, resolveSubagentConcurrency } from "../lib/worker-concurrency"
import { agentsNeeded, createAgentWorker } from "../lib/worker-registry"
import { workerItems } from "../ui"

export interface AgentsOptions extends BackgroundRoleOptions {
  readonly concurrency?: string
  readonly subagentConcurrency?: string
  readonly subagentConcurrencyPerRun?: string
}

/**
 * Runs agent turns and workflow agent steps, apart from the worker: someone waits on a turn, which a
 * long pipeline beside it would slow or, out of memory, end.
 */
export async function runAgents(options: AgentsOptions = {}): Promise<void> {
  const concurrency = resolveAgentConcurrency(options.concurrency)
  const subagents = resolveSubagentConcurrency({
    perWorker: options.subagentConcurrency,
    perRun: options.subagentConcurrencyPerRun,
  })

  await runBackgroundRole("agents", options, (sixb) => {
    const agents = agentsNeeded(sixb)
      ? createAgentWorker(sixb, {
          publicOrigin: options.publicOrigin,
          concurrency,
          ...subagents,
        })
      : null

    return async () => {
      await agents?.start()

      return {
        work: {
          drain: async (timeoutMs) => {
            await agents?.drain(timeoutMs)
          },
          stop: async () => agents?.stop(),
          waitForFailure: () => failureOf(agents),
        },
        items: agents ? workerItems([{ type: "agents", concurrency: agents.concurrency }]) : [],
        // It stays up, idle: whatever runs it would start it again and again if it ended.
        warnings: agents
          ? separateBrokerWarnings(sixb)
          : ["This project has no agent and no agent step, so nothing runs here."],
      }
    }
  })
}
