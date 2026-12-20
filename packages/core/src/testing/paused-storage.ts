import { type Storage, type StorageTransaction, StorageTransactionError } from "../storage"
import type {
  MaterializationStatePage,
  OntologyMaterializationStorage,
  StreamMaterializationStateInput,
} from "../storage/ontology"

/**
 * The same storage, whose commits wait before `step` until `release` is called, keeping their
 * transaction open. `reached` resolves when the first one gets there.
 */
export function pauseBefore<TStorage extends Storage>(
  storage: TStorage,
  step: "begin" | "apply" | "finalize"
) {
  const pause = createPause()
  const paused = withMaterializations(storage, (store) =>
    replacing(store, step, async (...args: unknown[]) => {
      await pause.wait()
      return Reflect.apply(store[step], store, args)
    })
  )
  return { storage: paused, reached: pause.reached, release: pause.release }
}

/**
 * The same storage, whose commits wait once they read a first page of state that `matches`, before
 * they read any further.
 */
export function pauseAfterRead<TStorage extends Storage>(
  storage: TStorage,
  matches: (page: MaterializationStatePage) => boolean
) {
  const pause = createPause()
  const paused = withMaterializations(storage, (store) =>
    replacing(store, "streamState", async function* (input: StreamMaterializationStateInput) {
      for await (const page of store.streamState(input)) {
        yield page
        if (matches(page)) await pause.wait()
      }
    })
  )
  return { storage: paused, reached: pause.reached, release: pause.release }
}

/** The same storage, where another commit overtakes one about to end whenever `due` says so. */
export function overtakeWhen<TStorage extends Storage>(
  storage: TStorage,
  due: () => boolean
): TStorage {
  return withMaterializations(storage, (store) =>
    replacing(store, "finalize", async (input) => {
      if (!due()) return store.finalize(input)
      throw new StorageTransactionError("[Sixb] Overtaken.", { code: "serialization_failure" })
    })
  )
}

function createPause() {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()

  return {
    reached: reached.promise,
    release: () => released.resolve(),
    wait: () => {
      reached.resolve()
      return released.promise
    },
  }
}

/** The storage, whose transactions write through what `wrap` makes of their materializations. */
function withMaterializations<TStorage extends Storage>(
  storage: TStorage,
  wrap: (store: OntologyMaterializationStorage) => OntologyMaterializationStorage
): TStorage {
  return new Proxy(storage, {
    get(target, property) {
      if (property !== "transaction") {
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      }
      return (
        run: (tx: StorageTransaction) => unknown,
        options?: Parameters<Storage["transaction"]>[1]
      ) =>
        target.transaction((tx) => {
          const ontology = replacing(
            tx.ontology,
            "materializations",
            wrap(tx.ontology.materializations)
          )
          return run(replacing(tx, "ontology", ontology))
        }, options)
    },
  })
}

/** The same object but for one property, its methods still called on it. */
function replacing<T extends object, K extends keyof T>(target: T, key: K, replacement: T[K]): T {
  return new Proxy(target, {
    get(store, property) {
      if (property === key) return replacement
      const value = Reflect.get(store, property, store)
      return typeof value === "function" ? value.bind(store) : value
    },
  })
}
