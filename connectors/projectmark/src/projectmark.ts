import type { ConnectorAdapter } from "@sixb/core"
import { createProjectMarkClient } from "./client"
import { createProjectMarkHttp } from "./http"
import { resolveProjectMarkOptions } from "./options"
import type { ProjectMarkClient, ProjectMarkConnectorOptions } from "./types"

export type ProjectMarkConnector = ConnectorAdapter<"projectmark", ProjectMarkClient>

/**
 * The ProjectMark public API, as the user who created the integration token.
 *
 * ```ts
 * export const crm = defineConnector("projectmark", projectmark({
 *   token: process.env.PROJECTMARK_TOKEN!,
 * }))
 * ```
 */
export function projectmark(input: ProjectMarkConnectorOptions): ProjectMarkConnector {
  const options = resolveProjectMarkOptions(input)

  return {
    type: "projectmark",

    async connect(context) {
      context.signal.throwIfAborted()

      return createProjectMarkClient(await createProjectMarkHttp(context, options))
    },
  }
}
