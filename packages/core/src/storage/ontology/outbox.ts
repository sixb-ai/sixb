import type { OntologyMaterializationEvent } from "../../materialization/events"

export type {
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
} from "../../materialization/events"

export interface ReadOntologyOutboxInput {
  readonly projectId: string
  readonly limit: number
}

export interface DeleteOntologyOutboxInput {
  readonly projectId: string
  readonly ids: readonly string[]
}

/**
 * The events an earlier version committed, which its orchestrator may not have read. A commit writes
 * its events into the event log instead, and `events/outbox-upgrade.ts` empties this.
 */
export interface OntologyOutboxStorage {
  /** The oldest events, whole, in the order they were committed. */
  read(input: ReadOntologyOutboxInput): Promise<readonly OntologyMaterializationEvent[]>
  delete(input: DeleteOntologyOutboxInput): Promise<void>
}
