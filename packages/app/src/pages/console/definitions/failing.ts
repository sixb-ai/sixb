import type { ListConnectorsResponse, ListSyncsResponse } from "@sixb/client"
import type { DefinitionDay, RunDay } from "./run-day"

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

/** What a webhook's runs are listed under. */
export function webhookRunId(connectorId: string, webhookId: string): string {
  return `${connectorId}/${webhookId}`
}

/** What is wrong with a connector itself, whatever its syncs do. */
export interface ConnectorFaults {
  readonly id: string
  /** How many of its accounts signed out. */
  readonly signedOut: number
  readonly failingWebhooks: number
}

/** The connectors at fault. A sync that fails is listed as itself. */
export function connectorsAtFault(
  connectors: ListConnectorsResponse,
  syncs: readonly Pick<Sync, "accounts" | "connector">[],
  webhookDay: RunDay
): readonly ConnectorFaults[] {
  return connectors
    .map(({ id, webhooks }) => ({
      id,
      // Its syncs run on the same accounts, so they are not added up.
      signedOut: Math.max(
        0,
        ...syncs
          .filter((sync) => sync.connector.id === id)
          .map((sync) => sync.accounts?.needsReconnecting ?? 0)
      ),
      failingWebhooks: webhooks.filter(
        (webhook) => webhookDay.byId.get(webhookRunId(id, webhook.id))?.failing
      ).length,
    }))
    .filter(({ signedOut, failingWebhooks }) => signedOut + failingWebhooks > 0)
}
