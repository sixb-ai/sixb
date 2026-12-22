import { ModelProviderError } from "../errors"
import type { ModelReportedCost } from "../pricing"
import type { AiModelCallRecorder } from "./model-call-recorder"

/**
 * Whether the provider refused a call before any work, as a 4xx such as a 429 does. A 5xx may come
 * after the work, as from a gateway whose upstream answered too late, and any other failure may
 * have been billed.
 */
export function isRefusedModelCall(error: unknown): boolean {
  return (
    error instanceof ModelProviderError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500
  )
}

/**
 * Account a call billed by unit that failed without a reply to read. A refused one is recorded at
 * no cost. Otherwise whether the provider charged is unknown: recording it unpriced would leave
 * every cost limit it counts toward unable to admit any call until the period ends, so its
 * reservation is kept as spent instead.
 */
export async function accountFailedModelCall(
  accounting: AiModelCallRecorder,
  callId: string,
  error: unknown,
  record: (metadata: { readonly reportedCost: ModelReportedCost }) => Promise<unknown>
): Promise<void> {
  if (!isRefusedModelCall(error)) return accounting.markCallUnknown(callId)
  await record({ reportedCost: { money: { currency: "USD", amountNanos: "0" } } })
}
