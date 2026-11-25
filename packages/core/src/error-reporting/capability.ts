import type { SixbBranch } from "../branch-mode"
import { SixbErrorReporter } from "./reporter"
import {
  type ReportActionPhaseFailureInput,
  type ReportAgentTurnIndexingFailureInput,
  type ReportArtifactLiveWriteFailureInput,
  type ReportBranchFailureInput,
  type ReportDatasetIngestFlushFailureInput,
  type ReportDatasetIngestRejectionInput,
  type ReportEventDeliveryFailureInput,
  type ReportLakeRetentionFailureInput,
  type ReportMaintenancePassFailureInput,
  type ReportOrchestratorDispatchFailureInput,
  type ReportRuleEvaluationFailureInput,
  type ReportRunFailureInput,
  type ReportVectorIndexingFailureInput,
  reportActionPhaseFailure as reportActionPhaseFailureWith,
  reportAgentTurnIndexingFailure as reportAgentTurnIndexingFailureWith,
  reportArtifactLiveWriteFailure as reportArtifactLiveWriteFailureWith,
  reportBranchFailure as reportBranchFailureWith,
  reportDatasetIngestFlushFailure as reportDatasetIngestFlushFailureWith,
  reportDatasetIngestRejection as reportDatasetIngestRejectionWith,
  reportEventDeliveryFailure as reportEventDeliveryFailureWith,
  reportLakeRetentionFailure as reportLakeRetentionFailureWith,
  reportMaintenancePassFailure as reportMaintenancePassFailureWith,
  reportOrchestratorDispatchFailure as reportOrchestratorDispatchFailureWith,
  reportRuleEvaluationFailure as reportRuleEvaluationFailureWith,
  reportRunFailure as reportRunFailureWith,
  reportVectorIndexingFailure as reportVectorIndexingFailureWith,
} from "./reports"
import type { SixbErrorHandler } from "./types"

const ERROR_REPORTER = Symbol("sixb.error-reporter")
const FALLBACK_REPORTER = new SixbErrorReporter()

type ErrorReporterHost = {
  [ERROR_REPORTER]?: SixbErrorReporter
}

function asHost(value: unknown): ErrorReporterHost | null {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return null
  }
  return value as ErrorReporterHost
}

function resolveSixbErrorReporter(host: unknown): SixbErrorReporter {
  return asHost(host)?.[ERROR_REPORTER] ?? FALLBACK_REPORTER
}

export function attachSixbErrorReporter(
  host: object,
  handler: SixbErrorHandler | undefined,
  branch: SixbBranch | null
): SixbErrorReporter {
  const reporter = new SixbErrorReporter(handler, branch)
  ;(host as ErrorReporterHost)[ERROR_REPORTER] = reporter
  return reporter
}

export function shareSixbErrorReporter(source: object, target: object): void {
  const reporter = (source as ErrorReporterHost)[ERROR_REPORTER]
  if (reporter) (target as ErrorReporterHost)[ERROR_REPORTER] = reporter
}

export type {
  ReportActionPhaseFailureInput,
  ReportAgentTurnIndexingFailureInput,
  ReportArtifactLiveWriteFailureInput,
  ReportBranchFailureInput,
  ReportDatasetIngestFlushFailureInput,
  ReportDatasetIngestRejectionInput,
  ReportEventDeliveryFailureInput,
  ReportMaintenancePassFailureInput,
  ReportOrchestratorDispatchFailureInput,
  ReportLakeRetentionFailureInput,
  ReportRuleEvaluationFailureInput,
  ReportRunFailureInput,
  ReportVectorIndexingFailureInput,
}

export function reportActionPhaseFailure(
  host: unknown,
  error: unknown,
  input: ReportActionPhaseFailureInput
): void {
  reportActionPhaseFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportRunFailure(
  host: unknown,
  error: unknown,
  input: ReportRunFailureInput
): void {
  reportRunFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportEventDeliveryFailure(
  host: unknown,
  error: unknown,
  input: ReportEventDeliveryFailureInput
): void {
  reportEventDeliveryFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportMaintenancePassFailure(
  host: unknown,
  error: unknown,
  input: ReportMaintenancePassFailureInput
): void {
  reportMaintenancePassFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportOrchestratorDispatchFailure(
  host: unknown,
  error: unknown,
  input: ReportOrchestratorDispatchFailureInput
): void {
  reportOrchestratorDispatchFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportRuleEvaluationFailure(
  host: unknown,
  error: unknown,
  input: ReportRuleEvaluationFailureInput
): void {
  reportRuleEvaluationFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportArtifactLiveWriteFailure(
  host: unknown,
  error: unknown,
  input: ReportArtifactLiveWriteFailureInput
): void {
  reportArtifactLiveWriteFailureWith(resolveSixbErrorReporter(host), error, input)
}

export async function flushSixbErrors(host: unknown, timeoutMs?: number): Promise<void> {
  await resolveSixbErrorReporter(host).flush(timeoutMs)
}

export function reportVectorIndexingFailure(
  host: object,
  error: unknown,
  input: ReportVectorIndexingFailureInput
): void {
  reportVectorIndexingFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportAgentTurnIndexingFailure(
  host: object,
  error: unknown,
  input: ReportAgentTurnIndexingFailureInput
): void {
  reportAgentTurnIndexingFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportLakeRetentionFailure(
  host: object,
  error: unknown,
  input: ReportLakeRetentionFailureInput
): void {
  reportLakeRetentionFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportBranchFailure(
  host: object,
  error: unknown,
  input: ReportBranchFailureInput
): void {
  reportBranchFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportDatasetIngestFlushFailure(
  host: object,
  error: unknown,
  input: ReportDatasetIngestFlushFailureInput
): void {
  reportDatasetIngestFlushFailureWith(resolveSixbErrorReporter(host), error, input)
}

export function reportDatasetIngestRejection(
  host: object,
  error: unknown,
  input: ReportDatasetIngestRejectionInput
): void {
  reportDatasetIngestRejectionWith(resolveSixbErrorReporter(host), error, input)
}
