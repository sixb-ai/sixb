import {
  closeBranchPreview,
  createBranchPreview,
  type OpenBranchPreviewResponses,
  openBranchPreview,
  reportBranchPreviewDeployed,
} from "@sixb/client"
import { answer } from "./branch-api"
import { signedInClient } from "./connection"
import { SixbCliError } from "./errors"

// Production's routes for the previews `sixb deploy --preview` ships: the copy each runs on, and
// what production signs people into.

/** What production says a preview runs with. */
export type PreviewOpened = OpenBranchPreviewResponses[200]["opened"]

/** What production answers an open: progress while it makes the copy, then what to run on it. */
export type PreviewAnswer = OpenBranchPreviewResponses[200 | 202]

export interface PreviewsApi {
  /** Asks for the preview's copy. One it has stays as it is, except one that failed. */
  create(branch: string, signal?: AbortSignal): Promise<void>
  open(branch: string, signal?: AbortSignal): Promise<PreviewAnswer>
  /** Says the preview now serves `commit`. */
  deployed(branch: string, commit: string): Promise<void>
  /** Drops the copy of a preview that was taken down. */
  close(branch: string): Promise<void>
}

/**
 * Production, as the CLI's profile or, in CI, as a service account's token.
 */
export async function productionPreviews(): Promise<PreviewsApi> {
  const { client } = await signedInClient({}, signInFirst)

  return {
    async create(name, signal) {
      const result = await createBranchPreview({
        client,
        body: { name },
        ...(signal ? { signal } : {}),
      })
      answer(result, "copy its data")
    },

    async open(name, signal) {
      const result = await openBranchPreview({
        client,
        body: { name },
        ...(signal ? { signal } : {}),
      })
      return answer(result, "open the preview's copy")
    },

    async deployed(name, commit) {
      const result = await reportBranchPreviewDeployed({ client, body: { name, commit } })
      answer(result, "sign people into the preview")
    },

    async close(name) {
      const result = await closeBranchPreview({ client, query: { name } })
      answer(result, "drop the preview's copy")
    },
  }
}

function signInFirst(apiUrl: string, reason?: string): SixbCliError {
  return new SixbCliError(
    `[SixbDeploy] Production makes a preview's copy: sign in to ${apiUrl || "its API"} first.`,
    {
      remediation:
        `Run \`sixb login ${apiUrl || "<production api url>"}\`. In CI, set SIXB_API_URL and ` +
        `SIXB_API_TOKEN, a service account's.${reason ? ` (${reason})` : ""}`,
    }
  )
}
