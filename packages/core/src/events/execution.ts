import { createRuntimeArtifactAccessRule } from "../artifacts/execution"
import { type AuthorizationContext, assertPrivileged, canViewEvent } from "../authorization"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { readerClearance, readerViewConditions } from "../execution/authorized-object-reader"
import { redactDomainEvent } from "../objects/clearance-redaction"
import {
  declaredProperties,
  type PropertyClearance,
  readableUnder,
} from "../objects/property-clearance"
import type { SixbRuntimeContext } from "../runtime/types"
import type { EventsAppendInput } from "./log-entries"
import type { EventsReadInput, EventsSubscribeInput } from "./service"
import type { StoredDomainEvent } from "./types"
import {
  type ObjectHistory,
  visibleUnderConditions,
  withoutHiddenPriorState,
} from "./view-conditions"

export interface EventsRuntime {
  /**
   * The events this execution may read, in order: hidden events are dropped, the others redacted.
   * A shared link's session reads only the events of the artifacts it reads. Events carry no
   * values, so markings apply as they do to the objects now: an object event names only the
   * changed properties the reader may read.
   */
  visible(events: readonly StoredDomainEvent[]): Promise<readonly StoredDomainEvent[]>
  append(input: EventsAppendInput): Promise<readonly StoredDomainEvent[]>
  emit(input: EventsAppendInput): Promise<void>
  read(input?: EventsReadInput): Promise<readonly StoredDomainEvent[]>
  /** Where the log ends. Undefined for an execution that reads no events. */
  latestCursor(): Promise<string | undefined>
  /**
   * Deliver the events this execution may read as they are appended. A batch whose markings cannot
   * be resolved is dropped with a warning: read it again with `read({ afterCursor })`.
   */
  subscribe(
    input: EventsSubscribeInput,
    handler: (events: readonly StoredDomainEvent[]) => unknown
  ): Promise<() => void>
}

export interface EventsRuntimeAccess {
  /**
   * The connections whose sync runs the caller sees, among those these syncs read, as
   * `syncs.runs` decides. Undefined when nothing is left out.
   */
  visibleSyncConnectionIds(syncIds: readonly string[]): Promise<readonly string[] | undefined>
}

export function createEventsRuntime(
  runtime: SixbRuntimeContext,
  access: EventsRuntimeAccess
): EventsRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)

  // Objects an event names that the reader cannot read: storage tells which still exist, and the
  // log what the others held. Neither answer is shown.
  const history: ObjectHistory = {
    existing: async (objects) => {
      const rows = await runtime.storage.objects.getByPrimaryIdBatch({
        projectId: runtime.projectId,
        items: objects,
      })
      return new Set(rows.keys())
    },
    lastEventBefore: (event, object) =>
      runtime.events.lastObjectEventBefore({ cursor: event.cursor, ...object }),
  }

  const visible = async (
    events: readonly StoredDomainEvent[]
  ): Promise<readonly StoredDomainEvent[]> => {
    switch (authority.type) {
      case "denied":
        return []
      case "delegated": {
        // A shared link's session follows the artifact its link opens, or those its objects hold,
        // and nothing else: of their comments, only the threads its link's guests started.
        const readable = await readableArtifactEvents(runtime, events)
        const link = authority.delegation?.grantId
        return events.filter(
          (event) =>
            readable.has(event) &&
            (event.type !== "artifact.commented" ||
              (link !== undefined && event.payload.shareGrantId === link))
        )
      }
      case "unrestricted": {
        // Every marking is cleared, but a key the code no longer declares is still left out.
        const declared = declaredProperties(runtime.ontology)
        return events.map((event) => redactDomainEvent(event, declared))
      }
      case "principal": {
        const granted = await visibleByGrants(authority.context, events)
        const shown = await withoutHiddenSyncRuns(granted, access)
        if (!events.some((event) => event.topic === "artifacts")) return shown

        // Artifact events go to whoever reads the artifact, in the log's order with the others.
        const readable = await readableArtifactEvents(runtime, events)
        const byCursor = new Map(shown.map((event) => [event.cursor, event]))

        return events
          .filter((event) =>
            event.topic === "artifacts" ? readable.has(event) : byCursor.has(event.cursor)
          )
          .map((event) => byCursor.get(event.cursor) ?? event)
      }
    }
  }

  /** The events a principal's grants show it, redacted as its clearance says. */
  const visibleByGrants = async (
    context: AuthorizationContext,
    events: readonly StoredDomainEvent[]
  ): Promise<readonly StoredDomainEvent[]> => {
    const reader = runtime.objectReader
    const conditions = readerViewConditions(reader)
    const viewable = events.filter((event) => canViewEvent(context, event, conditions))
    if (viewable.length === 0) return viewable

    const clearance = await readerClearance(reader)
    const readable = clearance
      ? viewable.filter((event) => !readsUnreadable(event, clearance))
      : viewable
    const shown = await visibleUnderConditions(reader, readable, conditions, clearance, history)

    const properties = readableUnder(runtime.ontology, clearance)
    return shown.map((event) =>
      withoutHiddenPriorState(event, redactDomainEvent(event, properties), conditions)
    )
  }

  return {
    visible,
    append: (input) => {
      assertPrivileged(runtime, "events.append")
      return runtime.events.append(input)
    },
    emit: (input) => {
      assertPrivileged(runtime, "events.emit")
      return runtime.events.emit(input)
    },
    read: async (input) => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return []
        case "principal":
        case "unrestricted":
          break
      }
      return visible(await runtime.events.read(input))
    },
    latestCursor: () => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return Promise.resolve(undefined)
        case "principal":
        case "unrestricted":
          return runtime.events.latestCursor()
      }
    },
    subscribe: (input, handler) => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return Promise.resolve(() => {})
        case "principal":
        case "unrestricted":
          break
      }
      return runtime.events.subscribe(input, async (events) => {
        let shown: readonly StoredDomainEvent[]
        try {
          shown = await visible(events)
        } catch (error) {
          // Fail closed. Delivery is live and keeps no progress, and a handler error is not a
          // negative acknowledgement, so the batch is dropped and reported rather than retried.
          const message = error instanceof Error ? error.message : String(error)
          console.warn(
            `[Sixb] Dropped ${events.length} event(s) from cursor '${events[0]?.cursor}' of a subscription, whose markings could not be enforced: ${message}`
          )
          return
        }

        if (shown.length > 0) return handler(shown)
      })
    },
  }
}

/**
 * The artifact events the runtime's caller receives: those about an artifact it reads, as the
 * artifact access rule decides now. One read per artifact, however many of its events the batch
 * holds; without artifact storage, none.
 */
async function readableArtifactEvents(
  runtime: SixbRuntimeContext,
  events: readonly StoredDomainEvent[]
): Promise<ReadonlySet<StoredDomainEvent>> {
  const storage = runtime.storage.artifacts
  if (!storage) return new Set()

  const rule = createRuntimeArtifactAccessRule(runtime)
  const readable = new Map<string, Promise<boolean>>()
  const reads = (artifactId: string) => {
    let read = readable.get(artifactId)
    if (!read) {
      read = storage
        .get({ projectId: runtime.projectId, id: artifactId })
        .then(async (artifact) => artifact !== null && (await rule.accessTo(artifact)) !== "none")
      readable.set(artifactId, read)
    }
    return read
  }

  const shown = new Set<StoredDomainEvent>()
  for (const event of events) {
    if (event.topic === "artifacts" && (await reads(event.payload.artifactId))) shown.add(event)
  }
  return shown
}

/**
 * The events left once the runs of connections the caller may not run are dropped, as
 * `syncs.runs` drops them: a colleague's run, with its failure. A sync event that names no
 * connection stays, and a batch without one costs no lookup.
 */
async function withoutHiddenSyncRuns(
  events: readonly StoredDomainEvent[],
  access: EventsRuntimeAccess
): Promise<readonly StoredDomainEvent[]> {
  const connectionOf = (event: StoredDomainEvent) =>
    event.topic === "syncs" ? event.payload.connectionId : undefined
  const syncIds = new Set(
    events.flatMap((event) =>
      event.topic === "syncs" && connectionOf(event) !== undefined ? [event.payload.syncId] : []
    )
  )
  if (syncIds.size === 0) return events

  const visible = await access.visibleSyncConnectionIds([...syncIds])
  if (visible === undefined) return events

  const shown = new Set(visible)
  return events.filter((event) => {
    const connectionId = connectionOf(event)
    return connectionId === undefined || shown.has(connectionId)
  })
}

/**
 * Whether the event is about an object type or a link the reader cannot read: it reveals ids and
 * keys, so it is not delivered, as for a type the reader has no view grant for.
 */
function readsUnreadable(event: StoredDomainEvent, clearance: PropertyClearance): boolean {
  switch (event.topic) {
    case "objects":
    case "telemetry":
      return clearance.unreadableType(event.payload.objectTypeId) !== undefined
    case "links":
      return (
        clearance.unreadableType(event.payload.sourceTypeId) !== undefined ||
        clearance.unreadableType(event.payload.targetTypeId) !== undefined ||
        clearance.unreadableLink(event.payload.sourceTypeId, event.payload.linkId) !== undefined
      )
    default:
      return false
  }
}
