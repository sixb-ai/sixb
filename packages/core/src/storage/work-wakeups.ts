import type { EventLogStorage } from "./events"
import type { Storage } from "./types"

/**
 * Work that waits in storage: one topic per kind of claim a worker makes, and the event log, for
 * whoever reads it as it grows.
 */
export type WorkTopic =
  | "sync"
  | "pipeline"
  | "projection"
  | "workflow"
  | "agent.turn"
  | "agent.node"
  | "events"
  | `job:${string}`

export interface WatchWorkInput {
  readonly projectId: string
  readonly topics: readonly WorkTopic[]
  /**
   * Called once work of one of the topics may be ready: queued, handed back, or let start by the end
   * of another run. The write has committed by then. Called for nothing at times, so a worker looks
   * rather than trusts it, and never for a look: a claim that takes nothing, or a renewal.
   */
  onReady(): void
}

export interface WorkWatch {
  /**
   * How long, in milliseconds, until work of these topics may be ready that `onReady` will not
   * announce, as when a lost worker's lease ends or a delay passes. Zero or less when some may be
   * ready already, as in a storage that other processes write without this one hearing of it. Null
   * when there is none.
   */
  nextReadyMs(): Promise<number | null>
  stop(): void
}

/**
 * Tells idle workers when there is work to claim. It only saves them a wait: a worker still looks
 * on its own, so a wake-up that is lost delays work and never loses it.
 */
export interface WorkWakeups {
  watch(input: WatchWorkInput): WorkWatch
}

/**
 * The wake-ups of a storage that one process writes: its own writes wake its workers. It hears no
 * other process, so `nextReadyMs` never promises a wait.
 */
export class InProcessWakeups implements WorkWakeups {
  private readonly watchers = new Set<WatchWorkInput>()
  /** What the transaction under way made ready: announced once it commits. */
  private uncommitted: Set<WorkTopic> | undefined

  watch(input: WatchWorkInput): WorkWatch {
    this.watchers.add(input)

    return {
      nextReadyMs: async () => 0,
      stop: () => {
        this.watchers.delete(input)
      },
    }
  }

  announce(topic: WorkTopic): void {
    if (this.uncommitted) {
      this.uncommitted.add(topic)
      return
    }

    for (const watcher of this.watchers) {
      if (watcher.topics.includes(topic)) watcher.onReady()
    }
  }

  /**
   * Runs `transaction`, and announces what it made ready once it has committed. A storage that runs
   * one transaction at a time calls it under its lock: every write meanwhile is the transaction's.
   */
  async afterCommit<T>(transaction: () => Promise<T>): Promise<T> {
    const topics = new Set<WorkTopic>()
    this.uncommitted = topics

    let result: T
    try {
      result = await transaction()
    } finally {
      this.uncommitted = undefined
    }

    for (const topic of topics) this.announce(topic)
    return result
  }
}

/** The stores whose writes make work ready. */
type WorkStores = Required<
  Pick<Storage, "syncRuns" | "pipelineRuns" | "projectionRuns" | "workflowRuns" | "agents" | "jobs">
> & { readonly events: Pick<EventLogStorage, "append"> }

/**
 * Makes the writes of `stores` that may leave work ready announce it. The PostgreSQL provider says
 * the same of its tables in `148-work-wakeups.sql`; the shared contract suite holds the two to it.
 */
export function announceReadyWork(stores: WorkStores, wakeups: InProcessWakeups): void {
  const { syncRuns, pipelineRuns, projectionRuns, workflowRuns, agents, jobs, events } = stores

  // Runs of one sync, of one pipeline, and of one object or link projection, go one at a time: an end
  // lets the next one start.
  announceAfter(
    wakeups,
    syncRuns,
    ["queue", "handBack", "finish", "cancel", "cancelLost"],
    () => "sync"
  )
  announceAfter(
    wakeups,
    pipelineRuns,
    ["queue", "handBack", "finish", "cancel", "cancelLost"],
    () => "pipeline"
  )
  announceAfter(
    wakeups,
    projectionRuns,
    ["queue", "handBack", "interrupt", "finish", "cancel"],
    () => "projection"
  )

  // An end frees room under the run's key and among its siblings, and a wake makes its parent due.
  // A run that falls asleep frees nothing, and the worker it leaves looks again on its own.
  announceAfter(
    wakeups,
    workflowRuns,
    ["queue", "handBack", "finish", "cancel", "cancelLost", "retry", "wake"],
    () => "workflow"
  )
  announceAfter(wakeups, workflowRuns.children, ["queue", "cancelQueued"], () => "workflow")

  announceAfter(wakeups, workflowRuns.agentNodes, ["create", "handBack"], () => "agent.node")
  // A turn queued for a computer is the workers' once its conversation moves to the cloud.
  announceAfter(wakeups, agents.runs, ["create"], () => "agent.turn")
  announceAfter(wakeups, agents.threads, ["moveToCloud"], () => "agent.turn")

  // A job replaced while it ran waits again once it is complete.
  announceAfter(
    wakeups,
    jobs,
    ["put", "retry", "handBack", "complete"],
    ({ kind }) => `job:${kind}` as const
  )

  announceAfter(wakeups, events, ["append"], () => "events")
}

/** Overrides each of `store`'s `methods` by the same write, then the announcement of its topic. */
function announceAfter<T extends object, TMethod extends keyof T>(
  wakeups: InProcessWakeups,
  store: T,
  methods: readonly TMethod[],
  topicOf: (input: WriteInput<T[TMethod]>) => WorkTopic
): void {
  type Write = (input: WriteInput<T[TMethod]>) => Promise<unknown>
  const storeClass = Object.getPrototypeOf(store) as Record<TMethod, Write>

  for (const method of methods) {
    // Set when the store is a plain object rather than the instance of a class.
    const own = Object.hasOwn(store, method) ? (store[method] as Write) : undefined

    const announcing = async (input: WriteInput<T[TMethod]>) => {
      const result = await (own ?? storeClass[method]).call(store, input)
      wakeups.announce(topicOf(input))
      return result
    }

    Object.defineProperty(store, method, { value: announcing, configurable: true, writable: true })
  }
}

type WriteInput<TWrite> = TWrite extends (input: infer TInput) => Promise<unknown> ? TInput : never
