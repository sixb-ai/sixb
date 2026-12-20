import type { Storage } from "../storage"

/**
 * The same storage, whose commits wait before `step` until `release` is called, keeping their
 * transaction open. `reached` resolves when the first one gets there.
 */
export function pauseBefore<TStorage extends Storage>(
  storage: TStorage,
  step: "begin" | "apply" | "finalize"
) {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()

  const paused = new Proxy(storage, {
    get(target, property) {
      if (property !== "transaction") {
        const value = Reflect.get(target, property, target)
        return typeof value === "function" ? value.bind(target) : value
      }
      return (run: (tx: Storage) => unknown, options?: Parameters<Storage["transaction"]>[1]) =>
        target.transaction((tx) => {
          const materializations = new Proxy(tx.ontology.materializations, {
            get(store, key) {
              const value = Reflect.get(store, key, store)
              if (key !== step) return typeof value === "function" ? value.bind(store) : value
              return async (...args: unknown[]) => {
                reached.resolve()
                await released.promise
                return Reflect.apply(value, store, args)
              }
            },
          })
          const ontology = new Proxy(tx.ontology, {
            get: (store, key) =>
              key === "materializations" ? materializations : Reflect.get(store, key, store),
          })
          return run(
            new Proxy(tx, {
              get: (store, key) => (key === "ontology" ? ontology : Reflect.get(store, key, store)),
            })
          )
        }, options)
    },
  })
  return { storage: paused, reached: reached.promise, release: () => released.resolve() }
}
