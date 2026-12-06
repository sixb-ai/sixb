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
  type AgentTurnIndexing,
  afterAgentRunFinished,
  claimNextAgentRun,
  createBrokerStreamSink,
  endLapsedAgentRuns,
  enqueueWorkflowAgentNodeResume,
  getAgentTurnIndexing,
  isolateStreamSink,
  repairAgentInboxes,
  sandboxCredentialIssue,
  stopAgentRunChild,
  WorkflowResumeDispatchError,
  withAgentActivityStream,
} from "@sixb/core/internal/agents"
import { subscribeQueuedAgentTurns } from "@sixb/core/internal/agents/streams"
import { getSandboxConnectionTokenAccess } from "@sixb/core/internal/connector-connections"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import { enqueueAiModelCallRecovery } from "@sixb/core/internal/model-execution"
import { RUN_LEASE_MS } from "@sixb/core/internal/storage"
import { keepLease, Worker, waitUnlessAborted } from "@sixb/core/internal/workers"
import type {
  AgentRunRecord,
  ConversationAgentRunRecord,
  SubagentRunRecord,
  WorkflowAgentNodeRunRecord,
} from "@sixb/core/storage"
import { normalizeApiBaseUrl } from "./api-url"
import { repairAgentApprovals } from "./approval-repair"
import { workerChildren } from "./child-runner"
import { runnerContext } from "./execution-context"
import { ModelCallWorker } from "./model-call-worker"
import { keepsSubagentWorkspace } from "./persistent-run-sandbox"
import { isTerminalRun, retryPreparationInPlace, waitForAbort } from "./run-fate"
import { conversationSandbox } from "./run-sandboxes"
import { TurnIndexingWorker } from "./turn-indexing-worker"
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
/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
const IDLE_MS = 1_000
const MAX_CONSECUTIVE_CLAIM_FAILURES = 5
/** How often the worker repairs what a turn's end, or a crash, left undone. */
const AGENT_REPAIR_MS = 30_000
/** How long a workflow agent node that failed, or a workflow resume not yet queued, waits. */
const RETRY_BACKOFF_MS = 5_000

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
 * and billed, so the repair pass ends it interrupted and the user chooses whether to run it again.
 * A node is replayed: one that failed is handed back to wait, and one whose runner stopped is
 * handed back at no cost.
 */
export class AgentWorker extends Worker {
  private readonly host: AgentWorkerHost
  private readonly context: AgentWorkerContext | null
  /** Runs the children of this worker's turns, in this process. */
  private readonly children: ChildRunner | null
  private readonly slots: number
  /** Keeps each conversation's turn vectors current, when the host has search by meaning. */
  private readonly turnIndexing: AgentTurnIndexing | undefined
  /** Consumes the `turnIndexing` lane beside this worker's own, for projects with agent work. */
  private readonly turnIndexingWorker: TurnIndexingWorker | undefined
  /** Consumes the `agents` lane: model-call work that outlives the call. */
  private readonly modelCalls: ModelCallWorker
  /**
   * Sandbox teardowns that outlived their run's dispose() (boot still in flight when the turn
   * ended). stop() drains these so a graceful shutdown does not leave machines mid-teardown.
   */
  private readonly pendingTeardowns = new Set<Promise<void>>()
  /** Ends an idle wait early: when a turn is queued, or work this worker held ends. */
  private wake = new AbortController()

  constructor(host: AgentWorkerHost, options: AgentWorkerOptions) {
    super()

    this.host = host
    this.slots = normalizeConcurrency(
      "concurrency",
      options.concurrency ?? DEFAULT_AGENT_CONCURRENCY
    )
    this.turnIndexing = getAgentTurnIndexing(host)
    this.modelCalls = new ModelCallWorker(host)
    const hasAgentWork =
      host.definitions.models?.language !== undefined ||
      host.definitions.workflows
        .list()
        .some((workflow) => workflow.nodes.some((node) => node.type === "agent"))
    this.context = hasAgentWork ? buildAgentContext(host, options) : null
    this.turnIndexingWorker =
      hasAgentWork && this.turnIndexing
        ? new TurnIndexingWorker(host, this.turnIndexing)
        : undefined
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

  /** Turns and workflow agent nodes this worker runs at once. */
  get concurrency(): number {
    return this.slots
  }

  protected async run(signal: AbortSignal): Promise<void> {
    const claiming = AbortSignal.any([signal, this.drainSignal])
    try {
      if (!this.context) {
        await waitForAbort(Number.POSITIVE_INFINITY, claiming)
        return
      }

      const unsubscribe = await this.wakeOnQueuedTurns(this.context)
      const repairs = this.runRepairLoop(this.context, claiming)
      try {
        await this.claimLoop(this.context, claiming, signal)
      } finally {
        unsubscribe()
        await repairs
      }
    } finally {
      await this.children?.drain()
      await Promise.allSettled([...this.pendingTeardowns])
    }
  }

  override async start(): Promise<void> {
    await Promise.all([super.start(), this.modelCalls.start(), this.turnIndexingWorker?.start()])
  }

  /**
   * Stops claiming and waits for the work in flight to finish. When `timeoutMs` elapses first, it
   * stops it, and returns `false`.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error("[SixbAgentWorker] Drain timeout must be a non-negative finite number.")
    }
    const drained = await Promise.all([
      this.drainRunning(timeoutMs),
      this.modelCalls.drain(timeoutMs),
      this.turnIndexingWorker ? this.turnIndexingWorker.drain(timeoutMs) : true,
    ])
    return drained.every(Boolean)
  }

  override async stop(): Promise<void> {
    // super.stop() awaits every turn and node in flight (and thus its dispose()); draining
    // afterwards catches the detached teardowns dispose() left running so we never report stopped
    // while a sandbox machine is still being reaped.
    await Promise.all([super.stop(), this.modelCalls.stop(), this.turnIndexingWorker?.stop()])
    await this.children?.drain()
    await Promise.allSettled([...this.pendingTeardowns])
  }

  override async wait(): Promise<void> {
    await Promise.all([super.wait(), this.modelCalls.wait(), this.turnIndexingWorker?.wait()])
  }

  /** Register a detached sandbox teardown so stop() can drain it; self-removes when it settles. */
  private trackTeardown(teardown: Promise<void>): void {
    this.pendingTeardowns.add(teardown)
    void teardown.finally(() => this.pendingTeardowns.delete(teardown))
  }

  private async claimLoop(
    context: AgentWorkerContext,
    claiming: AbortSignal,
    signal: AbortSignal
  ): Promise<void> {
    const inFlight = new Set<Promise<void>>()
    let failures = 0
    let turnsFirst = true

    try {
      while (!claiming.aborted) {
        if (inFlight.size >= this.slots) {
          await Promise.race(inFlight)
          continue
        }

        const claimedAt = Date.now()
        let work: AgentWork | null
        try {
          work = await this.claimNext(context, turnsFirst, signal)
          failures = 0
        } catch (error) {
          failures += 1
          if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
            throw new Error(
              `[SixbAgentWorker] Claiming agent work failed ${MAX_CONSECUTIVE_CLAIM_FAILURES} consecutive times.`,
              { cause: error }
            )
          }
          await waitUnlessAborted(IDLE_MS, claiming)
          continue
        }

        // The next claim looks at the other table first.
        turnsFirst = !turnsFirst
        if (!work) {
          await waitUnlessAborted(IDLE_MS, AbortSignal.any([claiming, this.wake.signal]))
          continue
        }

        const holding = this.hold(context, work, claimedAt, signal).finally(() => {
          inFlight.delete(holding)
          this.wakeUp()
        })
        inFlight.add(holding)
      }
    } finally {
      await Promise.allSettled(inFlight)
    }
  }

  /**
   * A queued turn wakes an idle wait, so a conversation's answer starts without waiting out the
   * poll. Without the activity stream, the poll alone finds it.
   */
  private async wakeOnQueuedTurns(context: AgentWorkerContext): Promise<() => void> {
    try {
      return await subscribeQueuedAgentTurns(this.host.broker, context.id, () => this.wakeUp())
    } catch (error) {
      console.error(
        "[SixbAgentWorker] Could not watch for queued agent turns; claiming at each poll.",
        error
      )
      return () => {}
    }
  }

  /** Work that ends may leave more ready, such as a thread's next queued turn. */
  private wakeUp(): void {
    this.wake.abort()
    this.wake = new AbortController()
  }

  private async claimNext(
    context: AgentWorkerContext,
    turnsFirst: boolean,
    signal: AbortSignal
  ): Promise<AgentWork | null> {
    const claims = [() => this.claimTurn(context, signal), () => this.claimNode(context)]
    if (!turnsFirst) claims.reverse()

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

  private hold(
    context: AgentWorkerContext,
    work: AgentWork,
    claimedAt: number,
    signal: AbortSignal
  ): Promise<void> {
    return work.kind === "turn"
      ? this.holdTurn(context, work, claimedAt, signal)
      : this.holdNode(context, work.node, claimedAt, signal)
  }

  /**
   * Run a turn under a lease this worker renews, its children's beside it. Whatever way it ends,
   * nothing is handed back: a turn that could not record its end is ended interrupted by the repair
   * pass once its lease lapses.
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
      runId: run.id,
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
    const lease = keepLease({
      runId: node.nodeRunId,
      claimedAt,
      signal,
      renew: () => agentNodes.renew(held),
      lostReason: () => new AgentExecutionLostError(node.nodeRunId),
    })

    try {
      await executeWorkflowAgentNode({
        context,
        host: this.host,
        node,
        signal: lease.signal,
        onDetachedTeardown: (teardown) => this.trackTeardown(teardown),
      })
    } catch (error) {
      // The node's result is durable; only its workflow resume is not queued yet.
      if (error instanceof WorkflowResumeDispatchError) {
        lease.stop()
        await this.queueResume(context, error, signal)
        return
      }
      if (lease.lost) return

      const stopped = signal.aborted
      try {
        const handedBack = await agentNodes.handBack({
          ...held,
          spentAttempt: !stopped,
          ...(stopped ? {} : { retryAfterMs: RETRY_BACKOFF_MS }),
        })
        if (handedBack && !stopped) {
          console.error(
            `[SixbAgentWorker] Agent workflow node '${node.nodeRunId}' did not finish; it will be tried again.`,
            error
          )
        }
      } catch (handBackError) {
        // Its lease runs out instead.
        console.error(
          `[SixbAgentWorker] Could not hand back agent workflow node '${node.nodeRunId}'.`,
          handBackError,
          error
        )
      }
    } finally {
      lease.stop()
    }
  }

  /** Queue the workflow's resume after its agent node succeeded, until it is or the worker stops. */
  private async queueResume(
    context: AgentWorkerContext,
    failed: WorkflowResumeDispatchError,
    signal: AbortSignal
  ): Promise<void> {
    let error: unknown = failed
    while (!signal.aborted) {
      console.error(`${failed.message} Retrying.`, error instanceof Error ? error.cause : error)
      await waitForAbort(RETRY_BACKOFF_MS, signal)
      if (signal.aborted) break
      try {
        await enqueueWorkflowAgentNodeResume(
          {
            projectId: context.id,
            storage: context.storage,
            workflowQueue: this.host.queues.workflows,
          },
          failed.node,
          "settled"
        )
        return
      } catch (retryError) {
        error = retryError
      }
    }
    console.error(`${failed.message} The worker stopped before it could.`)
  }

  /**
   * Repair what a turn's end or a crash left undone, at start and then every repair interval: end
   * the turns and children whose lease lapsed, and cancel the children of parents that ended. Each
   * read covers only active rows. Held calls are repaired in the same pass: expired, run after a
   * crash, and their turns resumed. So are thread inboxes: what a turn's end did not start, it
   * starts. And every conversation whose turn vectors are behind is asked for, which is how
   * existing conversations get indexed.
   */
  private async runRepairLoop(context: AgentWorkerContext, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        // Runs whose runner stopped renewing them first: their children's parents end with them.
        await endLapsedAgentRuns(this.sessionHost(context), { leaseMs: RUN_LEASE_MS })
        await this.reconcileInactiveParentSubagents(context)
      } catch (error) {
        console.error("[SixbAgentWorker] Could not end lapsed agent runs; retrying.", error)
      }
      try {
        await repairAgentApprovals({ host: this.host, agents: context.storage.agents })
      } catch (error) {
        console.error("[SixbAgentWorker] Could not repair Agent approvals; retrying.", error)
      }
      try {
        await repairAgentInboxes(this.sessionHost(context))
      } catch (error) {
        console.error("[SixbAgentWorker] Could not repair Agent thread inboxes; retrying.", error)
      }
      try {
        await this.turnIndexing?.repair()
      } catch (error) {
        console.error("[SixbAgentWorker] Could not ask to index Agent threads; retrying.", error)
      }
      await waitForAbort(AGENT_REPAIR_MS, signal)
    }
  }

  private async reconcileInactiveParentSubagents(context: AgentWorkerContext): Promise<void> {
    let offset = 0
    for (;;) {
      const active = await context.storage.agents.runs.list({
        projectId: context.id,
        kinds: ["subagent"],
        statuses: ["queued", "running"],
        order: "asc",
        limit: 100,
        offset,
      })
      const children = active.runs.filter(
        (run): run is SubagentRunRecord => run.kind === "subagent"
      )
      if (children.length === 0) return

      const parents = await context.storage.agents.runs.getByIds({
        projectId: context.id,
        ids: [...new Set(children.map((run) => run.parentRunId))],
      })
      const parentsById = new Map(parents.map((run) => [run.id, run]))
      await Promise.all(
        children.map(async (run) => {
          const parent = parentsById.get(run.parentRunId)
          if (parent?.kind === "conversation" && !isTerminalRun(parent)) return
          try {
            await stopAgentRunChild(
              this.sessionHost(context),
              run,
              "The parent Agent run is no longer active."
            )
          } catch (error) {
            console.error(
              `[SixbAgentWorker] Could not reconcile subagent run '${run.id}'; retrying later.`,
              error
            )
          }
        })
      )
      if (!active.hasMore) return
      // The active set may shrink while children are cancelled; a later pass catches any shifted row.
      offset += children.length
    }
  }

  private sessionHost(context: AgentWorkerContext): AgentRunSessionHost {
    return {
      projectId: context.id,
      storage: context.storage,
      broker: this.host.broker,
      recoverAiModelCall: context.recoverAiModelCall,
      events: context.streamSink,
      domainEvents: this.host.events,
      security: this.host.definitions.security,
      maxActiveChildren: context.subagentConcurrencyPerRun,
      sdk: this.host,
      definitions: this.host.definitions,
      ...(this.host.logging === undefined ? {} : { logging: this.host.logging }),
      afterFinish: (run) => afterAgentRunFinished(this.sessionHost(context), run),
    }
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
    recoverAiModelCall: (input) => enqueueAiModelCallRecovery(host.queues.agents, input),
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
