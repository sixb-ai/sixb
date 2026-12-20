import { writeWithEvents } from "../../events/log-entries"
import type {
  ConnectorConnectionConnectedEvent,
  ConnectorConnectionDisconnectedEvent,
  EventDraft,
} from "../../events/types"
import type { ConnectorConnectionRecord, ConnectorConnectionStorage, Storage } from "../../storage"
import type { ConnectorConnectionMetadata } from "../types"
import { requireConnectorConnectionStorage } from "./storage-boundary"

export type ConnectorConnectedReason = ConnectorConnectionConnectedEvent["payload"]["reason"]
export type ConnectorDisconnectedReason = ConnectorConnectionDisconnectedEvent["payload"]["reason"]

/** Changes connections and logs what tells of it: the two go together or not. */
export type WriteConnectorConnections = <T>(
  change: (connections: ConnectorConnectionStorage) => Promise<T>,
  events: (changed: T) => readonly EventDraft[]
) => Promise<T>

export function connectorConnectionWrites(
  projectId: string,
  storage: Storage
): WriteConnectorConnections {
  return (change, events) =>
    writeWithEvents(
      { projectId, storage },
      (tx) => change(requireConnectorConnectionStorage(tx)),
      events
    )
}

/** Connections code can use from now on. */
export function connectedEvents(
  connections: readonly ConnectorConnectionRecord[],
  reason: ConnectorConnectedReason
): readonly EventDraft[] {
  return connections.map((connection) => ({
    type: "connector.connection.connected",
    payload: { connectorId: connection.connectorId, connection: metadata(connection), reason },
  }))
}

/** Connections code can no longer use. */
export function disconnectedEvents(
  connections: readonly ConnectorConnectionRecord[],
  reason: ConnectorDisconnectedReason
): readonly EventDraft[] {
  return connections.map((connection) => ({
    type: "connector.connection.disconnected",
    payload: { connectorId: connection.connectorId, connection: metadata(connection), reason },
  }))
}

function metadata(connection: ConnectorConnectionRecord): ConnectorConnectionMetadata {
  return {
    id: connection.id,
    connectorId: connection.connectorId,
    owner: connection.owner,
    slot: connection.slot,
    account: connection.account,
  }
}
