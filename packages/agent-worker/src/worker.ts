import {
  type AgentRunFailure,
  type AgentRunSettings,
  type ChildRunner,
  runConversationTurn,
} from "@sixb/agent"
import {
  AgentExecutionLostError,
  type AgentRunSession,
  type AgentRunSessionHost,
  afterAgentRunFinished,
  claimNextAgentRun,
  createBrokerStreamSink,
  isolateStreamSink,
  sandboxCredentialIssue,
  withAgentActivityStream,
} from "@sixb/core/internal/agents"
import { subscribeQueuedAgentTurns } from "@sixb/core/internal/agents/streams"
import { getSandboxConnectionTokenAccess } from "@sixb/core/internal/connector-connections"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import { ClaimWorker, holdClaim, keepLease } from "@sixb/core/internal/workers"
import type {
  AgentRunRecord,
  ConversationAgentRunRecord,
  WorkflowAgentNodeRunRecord,
  WorkWatch,
} from "@sixb/core/storage"
import { normalizeApiBaseUrl } from "./api-url"
import { workerChildren } from "./child-runner"
import { runnerContext } from "./execution-context"
import { keepsSubagentWorkspace } from "./persistent-run-sandbox"
import { retryPreparationInPlace, waitForAbort } from "./run-fate"
import { conversationSandbox } from "./run-sandboxes"
import type {
  AgentWorkerContext,
  AgentWorkerHost,
  AgentWorkerOptions,
  AgentWorkerStorage,
} from "./types"
import { executeWorkflowAgentNode } from "./workflow-node-execution"

const DEFAULT_AGENT_CONCURRENCY = 8
const DEFAULT_SUBAGENT_CONCURRENCY = 4
const DEFAULT_SUBAGENT_CONCURRENCY_PER_RUN = 4

/** What one claim took: a conversation's turn, or a workflow's agent node. */
type AgentWork =
  | {
      readonly kind: "turn"
      readonly session: AgentRunSession<ConversationAgentRunRecord>
      /** The turn's stop, which its project tools' calls stop with too. */
      readonly stop: AbortController
    }
  | { readonly kind: "node"; readonly node: WorkflowAgentNodeRunRecord }

/**
 * Cohosted worker that runs conversation turns and workflow agent nodes, claimed straight from
 * their tables. Each claim installs a fresh execution token on the row; storage checks it to fence
 * the writes of a runner that lost the row. Slots are shared, and claims alternate between the
 * two tables, so neither kind starves the other.
 *
 * A turn is never run twice: one its runner lost, by a crash or a lapsed lease, already streamed
 * and billed, so the orchestrator's repairs end it interrupted and the user chooses whether to run
 * it again. A node is replayed: one that failed is handed back to wait, and one whose runner
 * stopped is handed back at no cost.
 */
export class AgentWorker extends ClaimWorker<AgentWork> {
  private readonly host: AgentWorkerHost
  private readonly context: AgentWorkerContext | null
  /** Runs the children of this worker's turns, in this process. */
  private readonly children: ChildRunner | null
  /**
   * Sandbox teardowns that outlived their run's dispose() (boot still in flight when the turn
   * ended). stop() drains these so a graceful shutdown does not leave machines mid-teardown.
   */
  private readonly pendingTeardowns = new Set<Promise<void>>()
  /** Which table the next claim looks at first: they take turns, so neither starves the other. */
  private turnsFirst = true

  constructor(host: AgentWorkerHost, options: AgentWorkerOptions) {
    super(normalizeConcurrency("concurrency", options.concurrency ?? DEFAULT_AGENT_CONCURRENCY))

    this.host = host
    const hasAgentWork =
      host.definitions.models?.language !== undefined ||
      host.definitions.workflows
        .list()
        .some((workflow) => workflow.nodes.some((node) => node.type === "agent"))
    this.context = hasAgentWork ? buildAgentContext(host, options) : null
    const context = this.context
    this.children = context
      ? workerChildren({
          context,
          sessions: this.sessionHost(context),
          settings: runSettings(context),
          capacity: normalizeConcurrency(
            "subagentConcurrency",
            options.subagentConcurrency ?? DEFAULT_SUBAGENT_CONCURRENCY
          ),
          runnerContext: (child) => runnerContext(host, context, child),
          trackTeardown: (teardown) => this.trackTeardown(teardown),
          reportFailure: (error, run, failure) => this.reportFailure(error, run, 1, failure),
        })
      : null
  }

  protected override async run(signal: AbortSignal): Promise<void> {
    if (this.context) return super.run(signal)

    await waitForAbort(Number.POSITIVE_INFINITY, AbortSignal.any([signal, this.drainSignal]))
  }

  /**
   * Waits for the turns and nodes it holds, then for what they left running: their children, and
   * the sandbox teardowns a turn's dispose() left behind, so a graceful shutdown never reports
   * stopped while a sandbox machine is still being reaped.
   */
  protected override async settle(): Promise<void> {
    await super.settle()
    await this.children?.drain()
    await Promise.allSettled([...this.pendingTeardowns])
  }

  /** Register a detached sandbox teardown so stop() can drain it; self-removes when it settles. */
  private trackTeardown(teardown: Promise<void>): void {
    this.pendingTeardowns.add(teardown)
    void teardown.finally(() => this.pendingTeardowns.delete(teardown))
  }

  /** A turn claimed after its timeout ends interrupted once its lease lapses: close its session. */
  protected async abandon(work: AgentWork): Promise<void> {
    if (work.kind !== "turn") return

    work.stop.abort()
    await work.session.close()
  }

  /**
   * The storage says when a turn or a node is ready. A queued turn's activity on the broker says it
   * too: someone waits for its answer, and a storage may hear nothing of other processes' writes.
   */
  protected override async watch(onReady: () => void): Promise<WorkWatch | undefined> {
    const projectId = this.requireContext().id
    const unsubscribe = await this.watchActivity(projectId, onReady)
    const stored = this.host.storage.wakeups?.watch({
      projectId,
      topics: ["agent.turn", "agent.node"],
      onReady,
    })

    return {
      nextReadyMs: async () => (stored ? stored.nextReadyMs() : 0),
      stop: () => {
        unsubscribe()
        stored?.stop()
      },
    }
  }

  private async watchActivity(projectId: string, onReady: () => void): Promise<() => void> {
    try {
      return await subscribeQueuedAgentTurns(this.host.broker, projectId, onReady)
    } catch (error) {
      console.error(
        "[SixbAgentWorker] Could not watch for queued agent turns on the broker.",
        error
      )
      return () => {}
    }
  }

  /** A turn or a workflow agent node, from the table the last claim did not look at first. */
  protected async claim(signal: AbortSignal): Promise<AgentWork | null> {
    const context = this.requireContext()
    const claims = [() => this.claimTurn(context, signal), () => this.claimNode(context)]
    if (!this.turnsFirst) claims.reverse()
    this.turnsFirst = !this.turnsFirst

    for (const claim of claims) {
      const work = await claim()
      if (work) return work
    }
    return null
  }

  private async claimTurn(
    context: AgentWorkerContext,
    signal: AbortSignal
  ): Promise<AgentWork | null> {
    const stop = new AbortController()
    const session = await claimNextAgentRun(this.sessionHost(context), {
      leaseExpiresAt: leaseFromNow(),
      stop: AbortSignal.any([signal, stop.signal]),
    })
    return session ? { kind: "turn", session, stop } : null
  }

  private async claimNode(context: AgentWorkerContext): Promise<AgentWork | null> {
    const taken = await context.storage.workflowRuns?.agentNodes.claimNext({
      projectId: context.id,
    })
    return taken ? { kind: "node", node: taken.run } : null
  }

  protected hold(work: AgentWork, claimedAt: number, signal: AbortSignal): Promise<void> {
    const context = this.requireContext()
    return work.kind === "turn"
      ? this.holdTurn(context, work, claimedAt, signal)
      : this.holdNode(context, work.node, claimedAt, signal)
  }

  /**
   * Run a turn under a lease this worker renews, its children's beside it. Whatever way it ends,
   * nothing is handed back: a turn that could not record its end is ended interrupted by the
   * orchestrator's repairs once its lease lapses.
   */
  private async holdTurn(
    context: AgentWorkerContext,
    work: Extract<AgentWork, { readonly kind: "turn" }>,
    claimedAt: number,
    signal: AbortSignal
  ): Promise<void> {
    const { session } = work
    const { run } = session
    const children = new Set<AgentRunSession>()
    const lease = keepLease({
      name: `run '${run.id}'`,
      claimedAt,
      signal,
      renew: () => {
        const leaseExpiresAt = leaseFromNow()
        for (const child of children) {
          void renewed(child, leaseExpiresAt).then((held) => {
            if (!held) children.delete(child)
          }, logRenewalFailure(child))
        }
        return renewed(session, leaseExpiresAt)
      },
      lostReason: () => new AgentExecutionLostError(run.id),
    })
    lease.signal.addEventListener("abort", () => work.stop.abort(lease.signal.reason), {
      once: true,
    })

    try {
      await this.runTurn(context, session, lease.signal, children)
    } catch (error) {
      if (!lease.signal.aborted) {
        console.error(
          `[SixbAgentWorker] Agent run '${run.id}' could not record how it ended; it ends interrupted once its lease lapses.`,
          error
        )
      }
    } finally {
      // Its children end before its lease does: that lease renews theirs too.
      await this.children?.stopChildrenOf(run.id)
      lease.stop()
      await session.close()
    }
  }

  private async runTurn(
    context: AgentWorkerContext,
    session: AgentRunSession<ConversationAgentRunRecord>,
    signal: AbortSignal,
    children: Set<AgentRunSession>
  ): Promise<void> {
    const { run } = session
    await runConversationTurn({
      session,
      signal,
      runner: {
        settings: runSettings(context),
        prepare: (prepare) =>
          retryPreparationInPlace(
            run.attempt,
            AbortSignal.any([signal, session.cancelled]),
            prepare
          ),
        openSandbox: (turn) => async (lifecycle) =>
          conversationSandbox({
            context: await runnerContext(this.host, context, turn),
            session,
            run,
            thread: turn.thread,
            ...(this.host.sandboxDefinition === undefined
              ? {}
              : { definition: this.host.sandboxDefinition }),
          })(lifecycle),
        startChild: (child, family, turn) =>
          this.requireChildren().start(child, {
            signal,
            family,
            ...turn,
            leaseExpiresAt: leaseFromNow,
            // The turn's lease renews the child's too, from now until its release.
            holdLease: async (childSession) => {
              children.add(childSession)
              try {
                await childSession.renewLease(leaseFromNow())
              } catch (error) {
                children.delete(childSession)
                throw error
              }
              return () => children.delete(childSession)
            },
          }),
        stopChildren: (runId) => this.requireChildren().stopChildrenOf(runId),
        onDetachedTeardown: (teardown) => this.trackTeardown(teardown),
        reportFailure: (error, failedRun, failure) =>
          this.reportFailure(error, failedRun, run.attempt, failure),
      },
    })
  }

  /**
   * Run a workflow agent node under a lease this worker renews. A node that did not finish is
   * handed back: one that failed waits before the next claim takes it, and one whose worker
   * stopped spent nothing. A lost lease hands back nothing: the node is no longer this worker's.
   */
  private async holdNode(
    context: AgentWorkerContext,
    node: WorkflowAgentNodeRunRecord,
    claimedAt: number,
    signal: AbortSignal
  ): Promise<void> {
    const agentNodes = context.storage.workflowRuns?.agentNodes
    const executionToken = node.execution?.token
    if (!agentNodes || !executionToken) {
      throw new Error(`[SixbAgentWorker] Agent workflow node '${node.nodeRunId}' was not claimed.`)
    }
    const held = { projectId: context.id, nodeRunId: node.nodeRunId, executionToken }
    return holdClaim({
      name: `workflow node '${node.nodeRunId}'`,
      claimedAt,
      signal,
      attempt: node.attempt,
      renew: () => agentNodes.renew(held),
      handBack: (outcome) => agentNodes.handBack({ ...held, ...outcome }),
      read: () => agentNodes.getByNodeRunId(held),
      lostReason: () => new AgentExecutionLostError(node.nodeRunId),
      // As a run's: past its attempts, a node ends failed, and its workflow with it.
      execute: (leased, { givenUp, last }) =>
        executeWorkflowAgentNode({
          context,
          host: this.host,
          node,
          signal: leased,
          onDetachedTeardown: (teardown) => this.trackTeardown(teardown),
          lastAttempt: last,
          ...(givenUp ? { givenUp } : {}),
        }),
    })
  }

  private sessionHost(context: AgentWorkerContext): AgentRunSessionHost {
    return {
      projectId: context.id,
      storage: context.storage,
      broker: this.host.broker,
      events: context.streamSink,
      domainEvents: this.host.events,
      security: this.host.definitions.security,
      maxActiveChildren: context.subagentConcurrencyPerRun,
      sdk: this.host,
      definitions: this.host.definitions,
      branch: this.host.branch,
      ...(this.host.logging === undefined ? {} : { logging: this.host.logging }),
      afterFinish: (run) => afterAgentRunFinished(this.sessionHost(context), run),
    }
  }

  private requireContext(): AgentWorkerContext {
    if (!this.context) throw new Error("[SixbAgentWorker] Agent worker has no agent work to run.")
    return this.context
  }

  private requireChildren(): ChildRunner {
    if (!this.children) throw new Error("[SixbAgentWorker] Agent worker has no child runner.")
    return this.children
  }

  private reportFailure(
    error: unknown,
    run: AgentRunRecord,
    attempt: number,
    failure: AgentRunFailure
  ): void {
    reportRunFailure(this.host, error, {
      projectId: this.host.id,
      attempt,
      runKind: "agent",
      run:
        run.kind === "conversation"
          ? { runId: run.id, threadId: run.threadId }
          : { runId: run.id, parentRunId: run.parentRunId },
      failure,
    })
  }
}

function buildAgentContext(host: AgentWorkerHost, options: AgentWorkerOptions): AgentWorkerContext {
  const storage = host.storage
  assertAgentWorkerStorage(storage)
  if (!host.sandboxes) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require createSixb({ sandboxes }) for the built-in read and bash tools."
    )
  }
  // A worker host is structural and need not come from `SixbHost`, which checks this at startup.
  if (!host.sandboxes.supportsRequestCredentials) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] ${sandboxCredentialIssue({ supportsRequestCredentials: false })}`
    )
  }
  const sandboxConnectionTokens = getSandboxConnectionTokenAccess(host)
  return {
    id: host.id,
    storage,
    sandboxes: host.sandboxes,
    ...(sandboxConnectionTokens === undefined ? {} : { sandboxConnectionTokens }),
    keepsChildWorkspaces: keepsSubagentWorkspace(host.sandboxes),
    // Normalize the server base URL once here, at the boundary. Everything downstream (the sandbox's
    // API address and run context) consumes it verbatim.
    apiBaseUrl: normalizeApiBaseUrl(normalizeRequiredString(options.apiBaseUrl)),
    streamSink: isolateStreamSink(
      withAgentActivityStream(
        options.streamSink ?? createBrokerStreamSink({ broker: host.broker, projectId: host.id }),
        host.broker
      )
    ),
    subagentConcurrencyPerRun: normalizeConcurrency(
      "subagentConcurrencyPerRun",
      options.subagentConcurrencyPerRun ?? DEFAULT_SUBAGENT_CONCURRENCY_PER_RUN
    ),
    locale: host.locale,
    timeZone: host.timeZone,
  }
}

function assertAgentWorkerStorage(
  storage: AgentWorkerHost["storage"]
): asserts storage is AgentWorkerStorage {
  if (!storage.agents) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require storage.agents support."
    )
  }
  if (!storage.auth) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require storage.auth support."
    )
  }
  if (!storage.aiUsage) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require storage.aiUsage support."
    )
  }
  if (!storage.aiCosts) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require storage.aiCosts support."
    )
  }
  if (!storage.aiLimits) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require storage.aiLimits support."
    )
  }
}

function normalizeRequiredString(value: string | undefined): string {
  const trimmed = value?.trim()
  if (!trimmed) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Agent workers require options.apiBaseUrl."
    )
  }
  return trimmed
}

/** When a lease taken or renewed now ends, on this process's clock. */
function leaseFromNow(): string {
  return new Date(Date.now() + RUN_LEASE_MS).toISOString()
}

/** Renew a run's lease: false once another runner holds it, or it ended. */
async function renewed(session: AgentRunSession, leaseExpiresAt: string): Promise<boolean> {
  try {
    await session.renewLease(leaseExpiresAt)
    return true
  } catch (error) {
    if (error instanceof AgentExecutionLostError) return false
    throw error
  }
}

function logRenewalFailure(session: AgentRunSession): (error: unknown) => void {
  // A blip: the next renewal tries again, well before the lease runs out.
  return (error) =>
    console.error(`[SixbAgentWorker] Could not renew the lease of run '${session.run.id}'.`, error)
}

function normalizeConcurrency(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Agent worker option ${name} must be a positive integer.`
    )
  }
  return value
}

/** What every run the worker runs shares, without the worker's own parts. */
function runSettings(context: AgentWorkerContext): AgentRunSettings {
  const { id, apiBaseUrl, subagentConcurrencyPerRun, keepsChildWorkspaces, locale, timeZone } =
    context
  return { id, apiBaseUrl, subagentConcurrencyPerRun, keepsChildWorkspaces, locale, timeZone }
}
