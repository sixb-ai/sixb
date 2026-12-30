import type { SixbBranch } from "../branch-mode"
import type { LoggingService } from "../logging/service"
import { SixbErrorReporter } from "./reporter"
import {
  reportActionPhaseFailure as reportActionPhaseFailureWith,
  type ReportActionPhaseFailureInput,
  reportAgentTurnIndexingFailure as reportAgentTurnIndexingFailureWith,
  type ReportAgentTurnIndexingFailureInput,
  reportArtifactLiveWriteFailure as reportArtifactLiveWriteFailureWith,
  type ReportArtifactLiveWriteFailureInput,
  reportBranchFailure as reportBranchFailureWith,
  type ReportBranchFailureInput,
  reportDatasetIngestFlushFailure as reportDatasetIngestFlushFailureWith,
  type ReportDatasetIngestFlushFailureInput,
  reportDatasetIngestRejection as reportDatasetIngestRejectionWith,
  type ReportDatasetIngestRejectionInput,
  reportEventDeliveryFailure as reportEventDeliveryFailureWith,
  type ReportEventDeliveryFailureInput,
  reportLakeRetentionFailure as reportLakeRetentionFailureWith,
  type ReportLakeRetentionFailureInput,
  reportMaintenancePassFailure as reportMaintenancePassFailureWith,
  type ReportMaintenancePassFailureInput,
  reportOrchestratorDispatchFailure as reportOrchestratorDispatchFailureWith,
  type ReportOrchestratorDispatchFailureInput,
  reportOrchestratorEventsMissed as reportOrchestratorEventsMissedWith,
  type ReportOrchestratorEventsMissedInput,
  reportRunFailure as reportRunFailureWith,
  type ReportRunFailureInput,
  reportVectorIndexingFailure as reportVectorIndexingFailureWith,
  type ReportVectorIndexingFailureInput,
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

/** With `logs`, a run's failure is also the last line of what it logged. */
export function attachSixbErrorReporter(
  host: object,
  handler: SixbErrorHandler | undefined,
  branch: SixbBranch | null,
  logs?: LoggingService
): SixbErrorReporter {
  const reporter = new SixbErrorReporter(handler, branch, logs)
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

export function reportOrchestratorEventsMissed(
  host: unknown,
  input: ReportOrchestratorEventsMissedInput
): void {
  reportOrchestratorEventsMissedWith(resolveSixbErrorReporter(host), input)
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
