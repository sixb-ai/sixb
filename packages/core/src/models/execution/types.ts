import type {
  AiCostStorage,
  AiLimitQuantity,
  AiLimitStorage,
  AiUsageStorage,
  RecordAiModelCallInput,
  Storage,
} from "../../storage"
import type { ModelRoute } from "../events"
import type { ModelCallCost, ModelCostEstimate } from "../pricing"

/** Only the stores and transaction boundary needed by model-call accounting. */
export interface ModelCallAccountingStorage extends Pick<Storage, "transaction"> {
  readonly aiUsage: AiUsageStorage
  readonly aiCosts: AiCostStorage
  readonly aiLimits: AiLimitStorage
}

/** One model call's usage, cost and limit reconciliation, recorded in one transaction. */
export interface ModelCallAccountingInput {
  readonly usage: RecordAiModelCallInput
  readonly cost: ModelCallCost
  readonly estimate?: ModelCostEstimate
  readonly route?: ModelRoute
  readonly ratedAt: Date
  /** True only when admission created an aggregate-budget reservation for this provider attempt. */
  readonly reconcileLimitReservation?: boolean
  /** What the call comes to as it ends, where its usage or cost is unknown; see `ReconcileAiModelCallInput`. */
  readonly endEstimates?: readonly AiLimitQuantity[]
}
