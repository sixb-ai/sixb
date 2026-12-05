/**
 * A step attempt's view of `sixb` that stops working at the attempt's deadline: once `deadline`
 * aborts, every call through it throws the deadline's reason. That holds for every capability
 * reached through it, at once or through a promise: `sixb.objects(Invoice)`, a query builder, the
 * client `await sixb.connector(Gmail)` resolves to. A call made before goes on to its end.
 *
 * Only capabilities are wrapped: functions, and objects with methods. Plain data and Sixb
 * definitions come back as they are, so they keep their identity and clone like any value.
 *
 * So an attempt that ignores its signal, and goes on after the step moved to its next attempt,
 * cannot write anything more through Sixb.
 */
export function bindToAttempt<T extends object>(sixb: T, deadline: AbortSignal): T {
  const proxies = new WeakMap<object, object>()
  const targets = new WeakMap<object, object>()

  const unwrap = (value: unknown): unknown =>
    (typeof value === "object" || typeof value === "function") && value !== null
      ? (targets.get(value) ?? value)
      : value

  const refuseAfterDeadline = (): void => {
    if (deadline.aborted) throw deadline.reason
  }

  const guard = (value: unknown): unknown => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return value

    // What a call resolves to is guarded once it arrives: a client a promise hands over is one.
    if (value instanceof Promise) return value.then(guard)
    if (!isCapability(value)) return value

    const known = proxies.get(value)
    if (known) return known

    const proxy = new Proxy(value, {
      get(target, property) {
        const read: unknown = Reflect.get(target, property, target)

        // A proxy must hand out a frozen property as it is, such as an execution's own markers.
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property)
        if (descriptor && !descriptor.configurable && descriptor.writable === false) return read

        return guard(read)
      },

      apply(target, thisArg, args) {
        refuseAfterDeadline()

        return guard(Reflect.apply(target as never, unwrap(thisArg), args.map(unwrap)))
      },

      construct(target, args) {
        refuseAfterDeadline()

        return guard(Reflect.construct(target as never, args.map(unwrap))) as object
      },
    })

    proxies.set(value, proxy)
    targets.set(proxy, value)
    return proxy
  }

  return guard(sixb) as T
}

/**
 * Whether a value can act: a function, or an object with methods, such as a runtime facade or a
 * connector's client. Arrays, built-in values (dates, maps, buffers) and Sixb definitions (a
 * `kind` and an `id`) are values, whatever methods they carry.
 */
function isCapability(value: object): boolean {
  if (typeof value === "function") return true
  if (Array.isArray(value) || ArrayBuffer.isView(value) || isBuiltInValue(value)) return false
  if (isDefinition(value)) return false

  // A class instance keeps its methods on its prototype.
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) return true

  return Reflect.ownKeys(value).some((key) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
    return descriptor !== undefined && (typeof descriptor.value === "function" || !!descriptor.get)
  })
}

const BUILT_IN_VALUES = [Date, RegExp, Map, Set, WeakMap, WeakSet, ArrayBuffer, Error, URL] as const

function isBuiltInValue(value: object): boolean {
  return BUILT_IN_VALUES.some((type) => value instanceof type)
}

function isDefinition(value: object): boolean {
  const kind: unknown = Reflect.getOwnPropertyDescriptor(value, "kind")?.value
  const id: unknown = Reflect.getOwnPropertyDescriptor(value, "id")?.value

  return typeof kind === "string" && typeof id === "string"
}
