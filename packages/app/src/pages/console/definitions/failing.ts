import type { ListSyncsResponse } from "@sixb/client"

type Sync = ListSyncsResponse[number]

/** Whether a definition's latest run failed, however long ago. */
export function isFailing({
  latestRun,
}: {
  readonly latestRun: { readonly status: string } | null
}): boolean {
  return latestRun?.status === "failed"
}

/**
 * The same for a sync. On an OAuth connector the latest run is only the account that ran last, so
 * its accounts say.
 */
export function isSyncFailing(sync: Pick<Sync, "accounts" | "latestRun">): boolean {
  return sync.accounts
    ? sync.accounts.failing + sync.accounts.needsReconnecting > 0
    : isFailing(sync)
}

/**
 * Whether the sync itself fails. An account that signed out is its connector's to mend, not each
 * of its syncs'.
 */
export function isSyncAtFault(sync: Pick<Sync, "accounts" | "latestRun">): boolean {
  return sync.accounts ? sync.accounts.failing > 0 : isFailing(sync)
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
