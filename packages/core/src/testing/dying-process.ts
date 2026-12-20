import type { InMemoryStorage } from "../storage/in-memory"
import type { StorageTransaction } from "../storage/types"
import type { WorkflowNodeRunStorage } from "../storage/workflow-runs"

/** A process that {@link dieLogging} kills, and the next one that takes its work up. */
export interface DyingProcess {
  readonly died: boolean
  /** The next process: storage works again, and holds only what the dead one committed. */
  revive(): void
}

/**
 * Kills the process when it logs an event of `type`: from there it commits nothing more. Whoever
 * writes an event apart from the change it tells of then leaves one without the other.
 */
export function dieLogging(storage: InMemoryStorage, type: string): DyingProcess {
  const { transaction, events } = storage
  const append: typeof events.append = Object.getPrototypeOf(events).append
  let died = false

  const assertAlive = () => {
    if (died) throw new Error(`[Test] The process died logging '${type}'.`)
  }

  // What a transaction logs goes through here too.
  events.append = async function (this: typeof events, input) {
    if (input.events.some((event) => event.type === type)) died = true
    assertAlive()
    return append.call(this, input)
  }
  storage.transaction = async (run, options) => {
    assertAlive()

    return transaction.call(
      storage,
      async (tx) => {
        const written = await run(tx)
        assertAlive()
        return written
      },
      options
    ) as ReturnType<typeof run>
  }

  return {
    get died() {
      return died
    },
    revive() {
      events.append = append
      storage.transaction = transaction
    },
  }
}

type RunStores = "syncRuns" | "pipelineRuns" | "workflowRuns"

/**
 * Puts `methods` in place of a run store's own in each transaction of `storage`, until the function
 * it returns is called. A method can call the store's, given as `runs`.
 */
export function replaceRunWrites<TStore extends RunStores>(
  storage: Pick<InMemoryStorage, "transaction">,
  store: TStore,
  methods: (
    runs: NonNullable<StorageTransaction[TStore]>
  ) => Partial<NonNullable<StorageTransaction[TStore]>>
): () => void {
  const { transaction } = storage

  storage.transaction = async (run, options) =>
    transaction.call(
      storage,
      (tx) => {
        const runs = tx[store] as NonNullable<StorageTransaction[TStore]>
        return run(withProperties(tx, { [store]: withProperties(runs, methods(runs)) }))
      },
      options
    ) as ReturnType<typeof run>

  return () => {
    storage.transaction = transaction
  }
}

/** {@link replaceRunWrites} for the nodes of workflow runs. */
export function replaceNodeWrites(
  storage: Pick<InMemoryStorage, "transaction">,
  methods: (nodes: WorkflowNodeRunStorage) => Partial<WorkflowNodeRunStorage>
): () => void {
  return replaceRunWrites(storage, "workflowRuns", (runs) => ({
    nodes: withProperties(runs.nodes, methods(runs.nodes)),
  }))
}

function withProperties<T extends object>(target: T, properties: object): T {
  return new Proxy(target, {
    get: (current, name) => Reflect.get(name in properties ? properties : current, name),
  })
}
