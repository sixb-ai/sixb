import { ModelProviderError } from "../errors"
import type { ModelUsage } from "../events"
import type { ModelReportedCost } from "../pricing"

/**
 * Whether the provider refused a call, as a 4xx such as a 429 does: taken as costing nothing, though
 * a provider may charge for a prompt its content filter stopped. A 408 or a 5xx may come after the
 * work, as from a gateway whose upstream answered too late, and any other failure may have been
 * billed.
 */
function isRefusedModelCall(error: unknown): boolean {
  return (
    error instanceof ModelProviderError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  )
}

/**
 * How a call that failed without a reply to read is recorded: a refused one used nothing and cost
 * nothing. Whether any other was billed is unknown, so nothing is claimed, and the call counts
 * toward its limits as the estimate it reserved.
 */
export function failedCallMetadata(error: unknown): {
  readonly usage?: ModelUsage
  readonly reportedCost?: ModelReportedCost
} {
  return isRefusedModelCall(error)
    ? {
        usage: { inputTokens: 0, outputTokens: 0 },
        reportedCost: { money: { currency: "USD", amountNanos: "0" } },
      }
    : {}
}
