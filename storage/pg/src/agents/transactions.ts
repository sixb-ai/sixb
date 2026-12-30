import type { SQLClient } from "../pg-client"
import { type PgStoreClient, runPgTransaction } from "../transactions"

/**
 * A transaction on the rows of one conversation: its thread, runs, messages, inbox and approvals.
 * It is short work (`PgAdmission`): a few statements by id, whose locks only the conversation's own
 * writes hold, for as few statements. A turn starts, reads its inbox and ends through these, so it
 * never waits behind another turn's tool, whose search or edit may last: `sixb serve agents` runs
 * every turn on a pool that has one place for those.
 */
export function runConversationTransaction<T>(
  sql: PgStoreClient,
  run: (tx: SQLClient) => Promise<T>
): Promise<T> {
  return runPgTransaction(sql, run, { work: "short" })
}
