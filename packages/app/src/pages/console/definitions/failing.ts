import type { ListSyncsResponse } from "@sixb/client"
import type { DefinitionDay } from "./run-day"

type Sync = ListSyncsResponse[number]

/**
 * Whether the last run of a definition to end failed, however long ago. Its day says so while it
 * runs again, when its latest run is that one.
 */
export function isFailing(
  { latestRun }: { readonly latestRun: { readonly status: string } | null },
  day: DefinitionDay | undefined
): boolean {
  return day?.failing !== undefined || latestRun?.status === "failed"
}

/**
 * The same for a sync. On an OAuth connector the latest run is only the account that ran last, so
 * its accounts say.
 */
export function isSyncFailing(
  { accounts, latestRun }: Pick<Sync, "accounts" | "latestRun">,
  day: DefinitionDay | undefined
): boolean {
  return accounts
    ? day?.failing !== undefined || accounts.failing + accounts.needsReconnecting > 0
    : isFailing({ latestRun }, day)
}

/**
 * Whether the sync itself fails. An account that signed out is its connector's to mend, not each
 * of its syncs', though the sync's day counts its runs among the failures.
 */
export function isSyncAtFault(
  sync: Pick<Sync, "accounts" | "latestRun">,
  day: DefinitionDay | undefined
): boolean {
  const signedOut = (sync.accounts?.needsReconnecting ?? 0) > 0
  return signedOut ? (sync.accounts?.failing ?? 0) > 0 : isSyncFailing(sync, day)
}

/** The connectors with accounts that signed out, and how many each has. */
export function connectorsToReconnect(
  syncs: readonly Pick<Sync, "accounts" | "connector">[]
): ReadonlyMap<string, number> {
  const connectors = new Map<string, number>()
  for (const { accounts, connector } of syncs) {
    const lost = accounts?.needsReconnecting ?? 0
    // Its syncs run on the same accounts, so they are not added up.
    if (lost > 0) connectors.set(connector.id, Math.max(lost, connectors.get(connector.id) ?? 0))
  }
  return connectors
}
