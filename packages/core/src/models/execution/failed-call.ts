import { ModelProviderError } from "../errors"
import type { ModelReportedCost } from "../pricing"

/**
 * Whether the provider refused a call, as a 4xx such as a 429 does: taken as costing nothing, though
 * a provider may charge for a prompt its content filter stopped. A 408 or a 5xx may come after the
 * work, as from a gateway whose upstream answered too late, and any other failure may have been
 * billed.
 */
export function isRefusedModelCall(error: unknown): boolean {
  return (
    error instanceof ModelProviderError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  )
}

/**
 * What a call billed by unit cost when it failed without a reply to read: nothing if the provider
 * refused it, else undefined. Recording such a call unpriced would leave every cost limit it counts
 * toward unable to admit any call until the period ends: keep its reservation as spent instead.
 */
export function failedCallCost(
  error: unknown
): { readonly reportedCost: ModelReportedCost } | undefined {
  return isRefusedModelCall(error)
    ? { reportedCost: { money: { currency: "USD", amountNanos: "0" } } }
    : undefined
}
