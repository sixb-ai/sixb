import type { Storage } from "../storage"
import { checkStorageSchema } from "../storage/migrations/check-schema"
import { ontologyEventEntry } from "../storage/ontology/provider-work"
import { withRuleValuesOnly } from "./legacy"
import type { RuleProperties } from "./rule-properties"
import { type DomainEventLog, DomainEventService } from "./service"

const BATCH_EVENTS = 1_000

export interface OutboxUpgradeInput {
  readonly projectId: string
  readonly storage: Pick<Storage, "events" | "ontology">
  /** The properties rules read: an old draft holds its whole object, and keeps only these values. */
  readonly ruleProperties?: RuleProperties
  readonly signal?: AbortSignal
}

/**
 * Moves what an earlier version committed from its outbox into the event log, where a commit now
 * writes its events itself. An event goes under its id, so a move cut short, or made by two
 * processes, logs it once.
 *
 * Published events go too: the orchestrator of the earlier version read them from the broker, and may
 * have stopped before it was done. The migration that adds the log's upgrade left only those it may
 * not have read. One it did read starts nothing again: a run is named after its event.
 *
 * The old events have to be in the log before anything newer, or a reader receives them after it:
 * - a process's event log runs it before its first read, subscription or named reader (the
 *   `outboxUpgrade` option of `events/service.ts`), so no reader takes a place before them;
 * - a process that writes runs it before it starts, with `moveOutboxBeforeStart`: the CLI's roles,
 *   `sixb dev`, `sixb run`, and `createSixbServer`'s `start()`.
 * Two cases still log a newer event first: the project's own code writing before its process
 * starts, as it loads or before an embedded server's `start()`, and a process started before the
 * schema was current, which skipped the move, writing before it first reads.
 *
 * Processes that start together move the same events, and the ids keep one of each. Every
 * maintenance pass looks again, for a process of the earlier version that was not stopped and
 * still commits into its outbox.
 *
 * It runs for one release. To delete in the next one: this file, `moveOutboxToEventLog` in
 * `maintenance/ontology-maintenance.ts`, the `outboxUpgrade` option of `events/service.ts` with
 * `upgradeOutbox` and its wiring in `runtime/host.ts`, the calls to `moveOutboxBeforeStart` (in
 * `packages/sixb` and `packages/server`), `testing/outbox-upgrade-contract.ts` and the suites that
 * run it, `legacy.ts`, `storage/ontology/outbox.ts` with `storedOutboxEvent`, the `outbox.ts` of
 * both SQL providers, the `ontology_outbox` tables, and their name in the lists of what a branch
 * copies. And the lane `*`, which says where the first lanes of an upgraded project start: what
 * reads it in `readers.open` of both SQL providers.
 */
export async function moveOutboxToEventLog(input: OutboxUpgradeInput): Promise<void> {
  const { projectId, storage } = input
  const { outbox } = storage.ontology
  if (!outbox) return

  while (!input.signal?.aborted) {
    const events = await outbox.read({ projectId, limit: BATCH_EVENTS })
    if (events.length === 0) return

    await storage.events.append({
      projectId,
      events: events.map((event) => ({
        ...ontologyEventEntry(withRuleValuesOnly(event, input.ruleProperties)),
        idempotencyKey: event.id,
      })),
    })
    await outbox.delete({ projectId, ids: events.map(({ id }) => id) })

    if (events.length < BATCH_EVENTS) return
  }
}

/**
 * Moves the outbox into the event log before this process writes: an event it logged first would
 * come before the old ones. A schema that is not current yet may have no log to move into, so this
 * leaves the move to the first read. See `moveOutboxToEventLog`.
 */
export async function moveOutboxBeforeStart(host: {
  readonly events: DomainEventLog
  readonly storage: Storage
}): Promise<void> {
  if (!(host.events instanceof DomainEventService)) return
  if (!(await checkStorageSchema(host.storage)).ok) return

  await host.events.upgradeOutbox()
}
