import { type ErrorReporter, SixbErrorReporter } from "../error-reporting/reporter"
import { reportEventDeliveryFailure } from "../error-reporting/reports"
import { objectPartitionKey } from "../materialization/event-envelopes"
import type { EventCursor, EventLogPage, EventLogStorage, WorkWakeups } from "../storage"
import { compareEventCursors } from "../storage/events/cursor"
import { startStorageSubscription } from "../storage/subscription"
import { EVENT_DEFINITIONS, EVENT_TYPES } from "./definitions"
import { EventsError } from "./errors"
import { EventFeed, type EventFeedPage, SUBSCRIPTION_PAGE_EVENTS } from "./feed"
import { type EventsAppendInput, eventLogInput, storedDomainEvent } from "./log-entries"
import {
  type EventReader,
  EventReaderPlaces,
  type EventsReadAsInput,
  startEventLane,
} from "./reader"
import type {
  DomainEvent,
  StoredDomainEvent,
  StoredObjectDeletedEvent,
  StoredObjectMutationEvent,
} from "./types"

/** How long the log keeps an event: two days. */
export const DEFAULT_EVENTS_RETENTION_MS = 2 * 24 * 60 * 60 * 1000

/**
 * However much one burst writes, the log holds about this many bytes of events that were read:
 * several hundred thousand object events, so two days of ordinary writes stay well under it.
 */
export const DEFAULT_EVENTS_MAX_BYTES = 256 * 1024 * 1024

/**
 * The bytes it holds when the orchestrator is behind: what it has not read would start nothing once
 * forgotten. About twice this on disk.
 */
export const DEFAULT_EVENTS_MAX_UNREAD_BYTES = 8 * DEFAULT_EVENTS_MAX_BYTES

/** The events a read looks for at a time. */
const READ_PAGE_EVENTS = 500

export interface DomainEventServiceOptions {
  readonly projectId: string
  readonly storage: { readonly events: EventLogStorage; readonly wakeups?: WorkWakeups }
  /** Internal failure reporter. Defaults to the console when this runtime is used standalone. */
  readonly errorReporter?: ErrorReporter
  /**
   * Moves the events an earlier version left in its outbox into the log (`outbox-upgrade.ts`).
   * Whatever takes a place in the log waits for it once per process: a subscriber placed before
   * would receive those old events after newer ones.
   */
  readonly outboxUpgrade?: () => Promise<void>
}

export interface EventsReadInput {
  readonly afterCursor?: string
  readonly limit?: number
  readonly topics?: readonly DomainEvent["topic"][]
  readonly types?: readonly DomainEvent["type"][]
}

export interface EventsTrim {
  /** The newest event the log forgot. Events after it are still delivered. */
  readonly lastTrimmedCursor: string
}

export interface EventsSubscribeInput {
  /** Defaults to live-only delivery. `afterCursor` takes precedence when provided. */
  readonly from?: "latest" | "earliest"
  readonly afterCursor?: string
  readonly types?: readonly DomainEvent["type"][]
  /**
   * Called when the log's retention passed the subscription before it delivered every event:
   * events were missed, and delivery continues with the oldest retained one.
   */
  readonly onTrimmed?: (trim: EventsTrim) => void
}

export interface ObjectEventBeforeInput {
  /** The event of the log to look before. */
  readonly cursor: string
  readonly objectTypeId: string
  readonly primaryId: string
}

const OBJECT_EVENT_TYPES = EVENT_TYPES.filter((type) => EVENT_DEFINITIONS[type].topic === "objects")

/** Public domain-event log. Ontology facts are intentionally absent from what it appends. */
export interface DomainEventLog {
  append(input: EventsAppendInput): Promise<readonly StoredDomainEvent[]>
  /**
   * Append events after the work that produced them has already succeeded.
   *
   * Contract: this never rejects. The caller's unit of work is done, so a delivery failure must not
   * turn a successful run into a failed one — the implementation escalates the loss instead.
   */
  emit(input: EventsAppendInput): Promise<void>
  read(input?: EventsReadInput): Promise<readonly StoredDomainEvent[]>
  /** Where the log ends: reading after it gives what comes next, and nothing else. */
  latestCursor(): Promise<string>
  subscribe(
    input: EventsSubscribeInput,
    handler: (events: readonly StoredDomainEvent[]) => unknown
  ): Promise<() => void>
}

/** Internal port that reads the log for what an object held when another event happened. */
export interface ObjectEventHistory {
  /**
   * The last event of an object before an event of the log, which carries the state the object
   * held when that event happened. Undefined when the log keeps none.
   */
  lastObjectEventBefore(
    input: ObjectEventBeforeInput
  ): Promise<StoredObjectMutationEvent | StoredObjectDeletedEvent | undefined>
}

/** A project's domain events, over the log its storage keeps. */
export class DomainEventService implements DomainEventLog, ObjectEventHistory {
  private readonly projectId: string
  private readonly log: EventLogStorage
  private readonly errorReporter: ErrorReporter
  private readonly feed: EventFeed
  private readonly outboxUpgrade: (() => Promise<void>) | undefined
  private outboxUpgraded: Promise<void> | undefined

  constructor(options: DomainEventServiceOptions) {
    this.projectId = options.projectId
    this.log = options.storage.events
    this.errorReporter = options.errorReporter ?? new SixbErrorReporter()
    this.outboxUpgrade = options.outboxUpgrade

    const { wakeups } = options.storage
    this.feed = new EventFeed({
      projectId: this.projectId,
      ...(wakeups ? { wakeups } : {}),
      read: (input) => this.page(input),
    })
  }

  /**
   * Append events after the work that produced them has already succeeded.
   *
   * Unlike `append`, this never rejects: the caller's unit of work is done, so a failed append must
   * not turn a successful run into a failed one. It is not a swallow either — every event is a
   * potential trigger edge (an event schedule, a workflow's wait node), so a lost one is a handler
   * that silently never runs. The loss is escalated to `onError` as `event.delivery.failed`, or to
   * the default console reporter when no handler was configured.
   *
   * Work that changes storage appends in its own transaction instead, with `appendEventsIn`.
   */
  async emit(input: EventsAppendInput): Promise<void> {
    try {
      await this.append(input)
    } catch (error) {
      try {
        const eventTypes = input.events.map((event) => event.type)
        reportEventDeliveryFailure(this.errorReporter, error, {
          projectId: this.projectId,
          eventTypes,
        })
      } catch {
        // The contract above is absolute, so escalation cannot be the thing that breaks it.
      }
    }
  }

  async append(input: EventsAppendInput): Promise<readonly StoredDomainEvent[]> {
    if (input.events.length === 0) return []

    const logged = await this.log.append(eventLogInput({ ...input, projectId: this.projectId }))
    return logged.map(storedDomainEvent)
  }

  /** The events after a cursor, as many as asked for when the log holds them. */
  async read(input: EventsReadInput = {}): Promise<readonly StoredDomainEvent[]> {
    const limit = input.limit ?? Number.POSITIVE_INFINITY
    const types = resolveTypeFilter(input)
    if (limit <= 0 || types.length === 0) return []

    await this.upgradeOutbox()

    const events: StoredDomainEvent[] = []
    for (let after = input.afterCursor; ; ) {
      const page = await this.page({
        ...(after === undefined ? {} : { after }),
        types,
        limit: Math.min(READ_PAGE_EVENTS, limit - events.length),
      })
      events.push(...page.events)
      if (!page.hasMore || events.length >= limit) return events

      after = page.cursor
    }
  }

  async lastObjectEventBefore(
    input: ObjectEventBeforeInput
  ): Promise<StoredObjectMutationEvent | StoredObjectDeletedEvent | undefined> {
    const logged = await this.log.lastBefore({
      projectId: this.projectId,
      key: objectPartitionKey(input),
      types: OBJECT_EVENT_TYPES,
      before: input.cursor,
    })
    const event = logged && storedDomainEvent(logged)
    if (event?.topic !== "objects") return undefined

    // A key joins two ids with a colon, so another object could share it: that one says nothing.
    const { objectTypeId, primaryId } = event.payload
    if (objectTypeId !== input.objectTypeId || primaryId !== input.primaryId) return undefined

    return event
  }

  async latestCursor(): Promise<string> {
    await this.upgradeOutbox()
    return this.log.end({ projectId: this.projectId })
  }

  /** Resolves once it is in place: every event that commits from then on is delivered. */
  async subscribe(
    input: EventsSubscribeInput,
    handler: (events: readonly StoredDomainEvent[]) => unknown
  ): Promise<() => void> {
    await this.upgradeOutbox()

    const types = resolveTypeFilter(input)
    const follower = this.feed.follow(types)

    try {
      const first = await this.firstPage(input, types)
      return startStorageSubscription({
        follower,
        first,
        deliver: ({ events }) => (events.length > 0 ? handler(events) : undefined),
        onTrimmed: (lastTrimmedCursor) => input.onTrimmed?.({ lastTrimmedCursor }),
      })
    } catch (error) {
      follower.leave()
      throw error
    }
  }

  /**
   * Reads the log under a name, in lanes: each is handed one batch at a time, in order, and goes on
   * from where the last one of its name was done. A lane that never read starts with what comes
   * next: its place is kept before this resolves.
   */
  async readAs(input: EventsReadAsInput): Promise<EventReader> {
    await this.upgradeOutbox()

    const reader = { projectId: this.projectId, reader: input.reader }
    const { readers } = this.log
    const cursors = await readers.open({ ...reader, lanes: input.lanes.map(({ name }) => name) })
    const places = new EventReaderPlaces((moved) => readers.advance({ ...reader, places: moved }))

    const furthest = [...cursors.values()].sort(compareEventCursors).at(-1)
    if (furthest !== undefined) this.feed.startFrom(furthest)

    const stopLanes = input.lanes.map((lane) =>
      startEventLane({
        lane,
        cursor: cursors.get(lane.name)!,
        place: places.lane(lane.name),
        follower: this.feed.follow(lane.types),
      })
    )

    return {
      stop: async () => {
        await Promise.all(stopLanes.map((stop) => stop()))
        await places.close()
      },
    }
  }

  /**
   * Runs the outbox upgrade once in this process; one that failed runs again on the next call.
   * Every read waits for it. A process that writes awaits it at its start, through
   * `moveOutboxBeforeStart`.
   */
  upgradeOutbox(): Promise<void> {
    if (!this.outboxUpgrade) return Promise.resolve()

    this.outboxUpgraded ??= this.outboxUpgrade().catch((error: unknown) => {
      this.outboxUpgraded = undefined
      throw error
    })
    return this.outboxUpgraded
  }

  /** Where a subscription starts. A cursor that has expired fails here, before it is in place. */
  private async firstPage(
    input: EventsSubscribeInput,
    types: readonly DomainEvent["type"][]
  ): Promise<EventFeedPage> {
    const { afterCursor } = input
    if (afterCursor === undefined && input.from !== "earliest") {
      const cursor = await this.log.end({ projectId: this.projectId })
      return { events: [], cursor, hasMore: false }
    }

    const after = afterCursor === undefined ? {} : { after: afterCursor }
    return this.page({ ...after, types, limit: SUBSCRIPTION_PAGE_EVENTS })
  }

  private async page(input: {
    readonly after?: EventCursor
    readonly types: readonly DomainEvent["type"][]
    readonly limit: number
  }): Promise<EventFeedPage> {
    const page: EventLogPage = await this.log.read({ projectId: this.projectId, ...input })
    return { ...page, events: page.events.map(storedDomainEvent) }
  }
}

/** `DomainEventService.readAs`, for the framework's own readers: a project's code subscribes. */
export function readEventsAs(
  events: DomainEventLog,
  input: EventsReadAsInput
): Promise<EventReader> {
  if (!(events instanceof DomainEventService)) {
    throw new EventsError("Only the project's own event log keeps a reader's places.")
  }
  return events.readAs(input)
}

export function createDomainEventService(options: DomainEventServiceOptions): DomainEventService {
  return new DomainEventService(options)
}

function resolveTypeFilter(input: {
  topics?: readonly DomainEvent["topic"][]
  types?: readonly DomainEvent["type"][]
}): readonly DomainEvent["type"][] {
  const topicTypes =
    input.topics && input.topics.length > 0
      ? EVENT_TYPES.filter((type) => input.topics?.includes(EVENT_DEFINITIONS[type].topic))
      : undefined

  if (!topicTypes) {
    return input.types && input.types.length > 0 ? input.types : EVENT_TYPES
  }

  if (!input.types || input.types.length === 0) {
    return topicTypes
  }

  const requestedTypes = new Set(input.types)
  return topicTypes.filter((type) => requestedTypes.has(type))
}
