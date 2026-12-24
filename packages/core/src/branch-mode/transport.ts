import type { Broker } from "../broker"

/**
 * A broker takes the project id with every call, and keys streams by it. A branch's runtime keeps
 * its project id for storage and events, and hands its broker `transportId` instead, so its
 * streams are its own on a broker that production, plain `sixb dev` or another copy also uses.
 */
export function namespaceBroker(broker: Broker, transportId: string): Broker {
  // `sixb check` names a provider by its class: the project's broker, not this wrapper.
  const named = { constructor: broker.constructor }

  return {
    ...named,
    scope: broker.scope,
    ensureStream: (params) => broker.ensureStream({ ...params, projectId: transportId }),
    append: (params) => broker.append({ ...params, projectId: transportId }),
    read: (params) => broker.read({ ...params, projectId: transportId }),
    tail: (params) => broker.tail({ ...params, projectId: transportId }),
    latestCursor: (params) => broker.latestCursor({ ...params, projectId: transportId }),
    subscribe: (params, handler, options) =>
      broker.subscribe({ ...params, projectId: transportId }, handler, options),
    ...(broker.close === undefined ? {} : { close: () => broker.close?.() }),
  }
}
