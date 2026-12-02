import { ApiClient } from "./api-client"

export interface ApiConnection {
  readonly baseUrl: string
  readonly token?: string
  /** Names the acting run when a child speaks through its parent's credential: `SIXB_RUN_ID`. */
  readonly runId?: string
}

export function createInstanceApiClient(connection: ApiConnection): ApiClient {
  return new ApiClient({
    baseUrl: connection.baseUrl,
    ...(connection.token ? { token: connection.token } : {}),
    ...(connection.runId ? { runId: connection.runId } : {}),
  })
}
