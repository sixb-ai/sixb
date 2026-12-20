import { storedDomainEvent } from "../events/log-entries"
import type { StoredDomainEvent } from "../events/types"
import type { OntologyMaterializationEvent } from "../materialization/events"
import { ontologyEventEntry } from "../storage/ontology/provider-work"
import type { Storage } from "../storage/types"

type EventsStorage = Pick<Storage, "events">

/** Logs ontology events as a commit does, for a test that needs the events and not the commit. */
export async function logOntologyEvents(
  storage: EventsStorage,
  events: readonly OntologyMaterializationEvent[]
): Promise<readonly StoredDomainEvent[]> {
  const logged: StoredDomainEvent[] = []
  for (const event of events) {
    const { projectId } = event
    const entries = await storage.events.append({ projectId, events: [ontologyEventEntry(event)] })
    logged.push(...entries.map(storedDomainEvent))
  }
  return logged
}

/** Every event a project's log holds, oldest first. */
export async function readLoggedEvents(
  storage: EventsStorage,
  projectId: string
): Promise<readonly StoredDomainEvent[]> {
  const { events } = await storage.events.read({ projectId, limit: 100_000 })
  return events.map(storedDomainEvent)
}

/** The events a project's ontology commits logged, oldest first. */
export async function readOntologyEvents(
  storage: EventsStorage,
  projectId: string
): Promise<readonly Extract<StoredDomainEvent, OntologyMaterializationEvent>[]> {
  const events = await readLoggedEvents(storage, projectId)
  return events.filter((event) => "commitId" in event)
}
