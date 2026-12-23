import { isSixbError } from "../../errors/internal"
import type { AuthorizablePrincipal } from "../../execution"
import {
  type AiLimitPolicy,
  type AiLimitQuantity,
  AiLimitStorageError,
  type AiModelCallReservationIdentity,
  type ReserveAiModelCallResult,
} from "../../storage"
import {
  aiLimitSubjectsFromAttribution,
  aiUsageLimitExceededError,
  aiUsageLimitUnavailableError,
  applicableAiLimitPolicies,
} from "../../storage/ai-limits/enforcement"
import { aiLimitMeterApplies, normalizeAiLimitQuantity } from "../../storage/ai-limits/provider"
import type {
  AiModelCallAdmissionDecision,
  AiModelCallAdmissionInput,
  AiModelCallAdmissionRequest,
  BeforeAiModelCall,
  MarkAiModelCallUnknown,
} from "./model-call-admission"
import type { ModelCallAccountingStorage } from "./types"

export interface AiModelCallLimitController {
  readonly beforeModelCall: BeforeAiModelCall
  readonly markModelCallUnknown: MarkAiModelCallUnknown
}

/** Build the reservation lifecycle for model calls from any execution. */
export function createAiModelCallLimitController(input: {
  readonly storage: Pick<ModelCallAccountingStorage, "aiLimits">
  readonly projectId: string
  readonly requestedBy?: AuthorizablePrincipal
  readonly requesterGroupIds: readonly string[]
}): AiModelCallLimitController {
  const subjects = aiLimitSubjectsFromAttribution(input.requestedBy, input.requesterGroupIds)

  return {
    beforeModelCall: async (admission) => {
      let applicable: readonly AiLimitPolicy[]
      try {
        const policies = await input.storage.aiLimits.listPolicies({
          projectId: input.projectId,
        })
        applicable = applicableAiLimitPolicies(policies, subjects).filter((policy) =>
          aiLimitMeterApplies(policy.limit.meter, admission.modelKind)
        )
      } catch (error) {
        throw limitStorageUnavailable(error)
      }
      // This read is the fast no-policy path. A concurrently created policy linearizes after it;
      // every later call will see it, while existing policies always continue to atomic reserve.
      if (applicable.length === 0) return { reservation: "none" }

      const estimates = reservationEstimates(
        admission,
        applicable.some((policy) => policy.limit.meter === "cost.catalogEstimated")
      )
      if (estimates.length === 0) {
        throw aiUsageLimitUnavailableError(["missingEstimate"])
      }

      let result: ReserveAiModelCallResult
      try {
        result = await input.storage.aiLimits.reserveModelCall({
          ...reservationIdentity(admission),
          subjects,
          estimates,
          ...(admission.modelKind === undefined ? {} : { modelKind: admission.modelKind }),
        })
      } catch (error) {
        throw limitStorageUnavailable(error)
      }
      switch (result.status) {
        case "reserved":
          return { reservation: "active" } satisfies AiModelCallAdmissionDecision
        case "notRequired":
          return { reservation: "none" } satisfies AiModelCallAdmissionDecision
        case "denied":
          throw aiUsageLimitExceededError(result.resetAt)
        case "unavailable":
          throw aiUsageLimitUnavailableError(["missingEstimate"])
        case "terminal":
          throw aiUsageLimitUnavailableError(["terminalReservationReplay"])
      }
    },
    markModelCallUnknown: async (identity) => {
      try {
        await input.storage.aiLimits.markReservationUnknown(identity)
      } catch (error) {
        // Recording the call already reconciled the reservation: its outcome is known, and the
        // store is not unavailable. The caller decides what that means for the call.
        if (error instanceof AiLimitStorageError && error.code === "invalid_reservation_state") {
          throw error
        }
        throw limitStorageUnavailable(error)
      }
    },
  }
}

/** What a call is expected to take from each limit meter it can be estimated for. */
export function reservationEstimates(
  input: AiModelCallAdmissionRequest,
  needsCost: boolean
): readonly AiLimitQuantity[] {
  const estimates: AiLimitQuantity[] = []
  if (input.inputTokens.status === "estimated" && input.estimatedTotalTokens !== undefined) {
    estimates.push({ meter: "tokens.total", amount: input.estimatedTotalTokens })
  }

  if (needsCost) {
    try {
      let money = input.reservationCost
      if (money == null && input.inputTokens.status === "estimated") {
        money = input.costEstimator?.estimateReservation?.({
          inputTokens: input.inputTokens.tokens,
          outputTokens: input.outputTokenAllowance,
        })
      }

      if (money) {
        // Checked here, so that a price no limit can use is no price, and fails no call.
        estimates.push(normalizeAiLimitQuantity({ meter: "cost.catalogEstimated", amount: money }))
      }
    } catch {
      // An unavailable price must not prevent a token-only policy from being evaluated.
      return estimates
    }
  }

  return estimates
}

function reservationIdentity(input: AiModelCallAdmissionInput): AiModelCallReservationIdentity {
  return {
    projectId: input.projectId,
    executionId: input.executionId,
    attempt: input.attempt,
    callId: input.callId,
  }
}

function limitStorageUnavailable(error: unknown): unknown {
  if (
    isSixbError(error) &&
    (error.code === "ai.usage_limit_exceeded" || error.code === "ai.usage_limit_unavailable")
  ) {
    return error
  }
  return aiUsageLimitUnavailableError(["limitStorageUnavailable"])
}
