import { withFailureMessage } from "../errors/failure-message"
import { createSixbError, type SixbCodedError } from "../errors/internal"
import type { SyncDefinition } from "../syncs/types"
import type { SixbBranch } from "./mode"

/**
 * What a branch refuses, each with the reason and what to do instead. Every gate answers with one
 * of these: nothing turned off on a branch is a silent no-op. `README.md` lists the gates.
 */
export const branchRefusals = {
  connector: (branch: SixbBranch, connectorId: string) =>
    branchRefusal(
      branch,
      `connector '${connectorId}' is not called on a branch, but by a sync: connectors do not ` +
        "declare what they read and write in the systems they reach, so a call from a branch could " +
        "change production's own records there. Test code that calls this connector in " +
        "production, once it is merged."
    ),

  connection: (branch: SixbBranch, connectorId?: string) =>
    branchRefusal(
      branch,
      `${connectorId === undefined ? "connections" : `connections of connector '${connectorId}'`} ` +
        "cannot be connected, reauthorized or revoked on a branch: connections belong to " +
        "production. Manage them in production."
    ),

  accountSync: (branch: SixbBranch, sync: SyncDefinition) =>
    branchRefusal(
      branch,
      `sync '${sync.id}' does not run on a branch: it reads the accounts connected to ` +
        `'${sync.connector.id}', and those stay in production. Test it there, once merged.`
    ),

  scheduledAccountSync: (branch: SixbBranch, scheduleId: string, sync: SyncDefinition) =>
    branchRefusal(
      branch,
      `schedule '${scheduleId}' starts sync '${sync.id}', which does not run on a branch: it reads ` +
        `the accounts connected to '${sync.connector.id}', and those stay in production. Start ` +
        "what else it runs on its own, or test the schedule in production, once merged."
    ),

  syncPosition: (branch: SixbBranch, syncId: string) =>
    branchRefusal(
      branch,
      `production ran sync '${syncId}' while its data was copied: the branch holds the rows of that ` +
        "run, not where it stopped reading, so this run would add them twice. Take fresh data with " +
        "`--refresh`, then run the sync again."
    ),

  webhook: (branch: SixbBranch, connectorId: string, webhookId: string) =>
    branchRefusal(
      branch,
      `webhook '${connectorId}/${webhookId}' is not received on a branch: providers call ` +
        "production. Test it in production, once merged."
    ),

  directory: (branch: SixbBranch) =>
    branchRefusal(
      branch,
      "the directory is not checked on a branch: checking it suspends people. Production checks it."
    ),

  email: (branch: SixbBranch, what: "invitation" | "sign-in link") =>
    branchRefusal(
      branch,
      `no ${what} is emailed from a branch: its members are production's people. Invite people ` +
        "in production; on a branch you are signed in through production."
    ),

  shareLink: (branch: SixbBranch) =>
    branchRefusal(
      branch,
      "no share link is issued on a branch: people come in through the handover only, for " +
        "sessions that end within 4 hours, and a link would outlive both. Share it " +
        "from production, once merged."
    ),
} as const

/** A coded refusal whose message, the whole explanation, reaches the caller and the run's record. */
export function branchRefusal(branch: SixbBranch, explanation: string): SixbCodedError {
  const message = `[Sixb] Branch "${branch.name}": ${explanation}`
  const error = createSixbError("branch.refused", message, { details: { branch: branch.name } })

  return withFailureMessage(error, message)
}
