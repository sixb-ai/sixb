import { ApiClient } from "./api-client"

export interface ApiConnection {
  readonly baseUrl: string
  readonly token?: string
  /** A new token once the API refused the last one: the request is sent once more with it. */
  readonly renewToken?: (refused: string) => Promise<string>
  /** Names the acting run when a child speaks through its parent's credential: `SIXB_RUN_ID`. */
  readonly runId?: string
}

export function createInstanceApiClient(connection: ApiConnection): ApiClient {
  return new ApiClient({
    baseUrl: connection.baseUrl,
    ...(connection.token ? { token: connection.token } : {}),
    ...(connection.renewToken ? { renewToken: connection.renewToken } : {}),
    ...(connection.runId ? { runId: connection.runId } : {}),
  })
}
