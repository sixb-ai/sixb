import type { ConnectorConnectionStorage, Storage } from "../../storage"
import { createConnectorCodedError, storageBoundaryError } from "../errors"

/** Converts raw connector-storage failures before they can cross a Core boundary. */
export async function withConnectorStorageBoundary<T>(
  message: string,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw storageBoundaryError(error, message)
  }
}

export function requireConnectorConnectionStorage(
  storage: Pick<Storage, "connectorConnections">
): ConnectorConnectionStorage {
  if (storage.connectorConnections) return storage.connectorConnections
  throw createConnectorCodedError(
    "internal.unexpected",
    "Connector connection storage is unavailable."
  )
}
