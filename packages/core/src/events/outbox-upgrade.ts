import type { Storage } from "../storage"
import { ontologyEventEntry } from "../storage/ontology/provider-work"
import { withRuleValuesOnly } from "./legacy"
import type { RuleProperties } from "./rule-properties"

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
 * Every process runs it before anything takes a place in its event log: a subscriber that started
 * first would receive the old events after newer ones, once the orchestrator moved them. Processes
 * that start together move the same events, and the ids keep one of each. Every maintenance pass
 * looks again, for a process of the earlier version that was not stopped and still commits into its
 * outbox.
 *
 * It runs for one release. To delete in the next one: this file, `moveOutboxToEventLog` in
 * `maintenance/ontology-maintenance.ts`, the `outboxUpgrade` option of `events/service.ts` and its
 * wiring in `runtime/host.ts`, `testing/outbox-upgrade-contract.ts` and the suites that run it,
 * `legacy.ts`, `storage/ontology/outbox.ts` with `storedOutboxEvent`, the `outbox.ts` of both SQL
 * providers, the `ontology_outbox` tables, and their name in the lists of what a branch copies.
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
