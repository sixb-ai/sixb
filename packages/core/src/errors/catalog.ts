export interface SixbErrorDefinition {
  readonly publicMessage: string
  readonly retryable: boolean
  /**
   * A failure's explanation, when it has one, is its whole durable message instead of following
   * `publicMessage`. Only for codes whose explanation is written for the caller on purpose.
   */
  readonly explanationIsMessage?: true
}

/**
 * Source of truth for stable Sixb error codes and their framework-level policy.
 *
 * Keep this catalog internal. Consumers receive the `SixbErrorCode` union and persisted
 * `SixbFailure` values, not a mutable registry.
 */
export const SIXB_ERROR_DEFINITIONS = {
  "action.phase_failed": {
    publicMessage: "Action execution failed.",
    retryable: false,
  },
  "action.read_conflict": {
    publicMessage: "Data the Action read changed before its commit.",
    retryable: true,
  },
  // Not a crash: a validator, or a handler throwing an ActionValidationError, declined the request
  // with a message written for the caller.
  "action.rejected": {
    publicMessage: "The Action rejected the request.",
    retryable: false,
    explanationIsMessage: true,
  },
  "action.run_in_progress": {
    publicMessage: "The Action run is already in progress.",
    retryable: true,
  },
  // A request decided what an Action's writeback does, and production calls the writeback: only a
  // branch simulates one. The message says so.
  "action.simulated_in_production": {
    publicMessage: "Production calls the writeback, so a request cannot simulate it.",
    retryable: false,
    explanationIsMessage: true,
  },
  // Not retryable: the deadline aborts a writeback whose external call may still have landed.
  "action.timeout": {
    publicMessage: "The Action exceeded its 30-second time limit.",
    retryable: false,
  },
  // The requester signed out, their session expired, or they lost access before the call ran.
  "agent.approval_authority_lost": {
    publicMessage:
      "The approved call did not run: the sign-in of whoever asked for it ended first. Ask the Agent again.",
    retryable: false,
  },
  // The conversation does not fit the model's window, even compacted: running it again fails the
  // same way. Only a new conversation or a model with a larger window gets past it.
  "agent.context_limit_exceeded": {
    publicMessage:
      "This conversation is too long for the model's context window. Start a new conversation, or switch to a model with a larger context window.",
    retryable: false,
  },
  "agent.execution_failed": {
    publicMessage: "Agent execution failed.",
    retryable: false,
  },
  // The project has no embedding model, or its storage cannot search vectors: asking again changes
  // nothing until one is configured.
  "agent.search_unavailable": {
    publicMessage:
      "Searching earlier conversations needs an embedding model and storage that can search vectors.",
    retryable: false,
  },
  // Not retryable: the same task runs into the same limit. Whoever started the run decides.
  "agent.step_limit_reached": {
    publicMessage: "The agent reached its step limit before finishing.",
    retryable: false,
  },
  "ai.usage_limit_exceeded": {
    publicMessage: "AI usage limit exceeded.",
    retryable: false,
  },
  "ai.usage_limit_unavailable": {
    publicMessage: "AI usage limit could not be evaluated.",
    retryable: true,
  },
  // Another machine holds the branch: its message names who, and how to take it over.
  "branch.attached": {
    publicMessage: "Another machine runs this branch.",
    retryable: false,
    explanationIsMessage: true,
  },
  // A machine's lease on a branch is over: it stops, or attaches again. The message says why.
  "branch.attachment_ended": {
    publicMessage: "This machine no longer runs the branch.",
    retryable: false,
    explanationIsMessage: true,
  },
  // A branch refuses what would reach outside it or act on production. The message says what, and
  // what to do instead: see `branch-mode/README.md`.
  "branch.refused": {
    publicMessage: "This is refused on a branch.",
    retryable: false,
    explanationIsMessage: true,
  },
  "connector.adapter_invalid": {
    publicMessage: "Connector adapter returned an invalid result.",
    retryable: false,
  },
  "connector.authorization_invalid": {
    publicMessage: "Connector authorization is invalid.",
    retryable: false,
  },
  "connector.authorization_required": {
    publicMessage: "Connector authorization is required.",
    retryable: false,
  },
  "connector.configuration_invalid": {
    publicMessage: "Connector configuration is invalid.",
    retryable: false,
  },
  "connector.credentials_unavailable": {
    publicMessage: "Connector credentials are unavailable.",
    retryable: false,
  },
  "connector.not_found": {
    publicMessage: "Connector resource not found.",
    retryable: false,
  },
  "connector.operation_conflict": {
    publicMessage: "Connector operation conflicts with the current state.",
    retryable: false,
  },
  "connector.operation_in_progress": {
    publicMessage: "Another connector credential operation is in progress.",
    retryable: true,
  },
  "connector.provider_failed": {
    publicMessage: "Connector provider operation failed.",
    retryable: false,
  },
  "connector.provider_unavailable": {
    publicMessage: "Connector provider is temporarily unavailable.",
    retryable: true,
  },
  "connector.replacement_required": {
    publicMessage: "Connector selection requires explicit replacement.",
    retryable: false,
  },
  "connector.revocation_pending": {
    publicMessage: "Connector revocation is pending.",
    retryable: true,
  },
  // The lake refused one ingested change at flush time; its message says why.
  "dataset.change_refused": {
    publicMessage: "The lake refused an ingested change.",
    retryable: false,
    explanationIsMessage: true,
  },
  "dataset.not_found": {
    publicMessage: "Dataset not found.",
    retryable: false,
  },
  "dataset.version_incompatible": {
    publicMessage: "Dataset version is incompatible.",
    retryable: false,
  },
  "dataset.version_not_found": {
    publicMessage: "Dataset version not found.",
    retryable: false,
  },
  "dataset.version_read_inconsistent": {
    publicMessage: "Dataset version could not be read consistently.",
    retryable: true,
  },
  "event.delivery_failed": {
    publicMessage: "Event delivery failed.",
    retryable: true,
  },
  "internal.unexpected": {
    publicMessage: "An unexpected internal error occurred.",
    retryable: false,
  },
  // Recorded by earlier versions on a run whose job never reached its queue. Nothing records it
  // now, but those runs keep it, so it stays readable.
  "queue.enqueue_failed": {
    publicMessage: "The job could not be enqueued.",
    retryable: true,
  },
  "object.not_found": {
    publicMessage: "Object not found.",
    retryable: false,
  },
  "object.unique_violation": {
    publicMessage: "Another object already has this unique value.",
    retryable: false,
  },
  // Not a failure: the run ended before its first step, and the message names what it waits for.
  "pipeline.inputs_not_ready": {
    publicMessage: "The pipeline did not run: an input has no committed version yet.",
    retryable: false,
  },
  "pipeline.step_failed": {
    publicMessage: "Pipeline step execution failed.",
    retryable: false,
  },
  "projection.definition_invalid": {
    publicMessage: "Projection definition is invalid.",
    retryable: false,
  },
  "projection.execution_failed": {
    publicMessage: "Projection execution failed.",
    retryable: false,
  },
  "projection.not_found": {
    publicMessage: "Projection not found.",
    retryable: false,
  },
  "projection.run_already_terminal": {
    publicMessage: "Projection run is already terminal.",
    retryable: false,
  },
  "projection.run_identity_mismatch": {
    publicMessage: "Projection run does not match its pinned identity.",
    retryable: false,
  },
  "runtime.cancelled": {
    publicMessage: "Execution was cancelled.",
    retryable: false,
  },
  "runtime.stopping": {
    publicMessage: "The runtime is stopping; retry the request.",
    retryable: true,
  },
  "vector.model_unavailable": {
    publicMessage: "The embedding model configured for this vector profile is unavailable.",
    retryable: false,
  },
  "vector.response_invalid": {
    publicMessage: "The embedding response is invalid for this vector profile.",
    retryable: false,
  },
  "vector.outcome_unknown": {
    publicMessage: "The embedding call was interrupted; its outcome and charges may be unknown.",
    retryable: false,
  },
  // A refusal did no work, so retrying it never bills twice.
  "vector.rate_limited": {
    publicMessage: "The embedding provider refused the call over its rate limit.",
    retryable: true,
  },
  "vector.provider_failed": {
    publicMessage: "The embedding provider rejected the call.",
    retryable: false,
  },
  "storage.unavailable": {
    publicMessage: "Storage is temporarily unavailable.",
    retryable: true,
  },
  "sync.execution_failed": {
    publicMessage: "Sync execution failed.",
    retryable: false,
  },
  "webhook.delivery_failed": {
    publicMessage: "Webhook delivery failed.",
    retryable: true,
  },
  "webhook.delivery_rejected": {
    publicMessage: "Webhook delivery was rejected.",
    retryable: false,
  },
  "workflow.node_failed": {
    publicMessage: "Workflow node execution failed.",
    retryable: false,
  },
  "workflow.definition_changed": {
    publicMessage: "The workflow changed in a way this run can't resume on.",
    retryable: false,
  },
  // A step attempt past its `timeoutMs`. A slow or hung call is the usual cause, which another
  // attempt can get past, and the attempt left behind can no longer call Sixb: see
  // `workflow-worker/src/nodes/README.md`.
  "workflow.step_timeout": {
    publicMessage: "The workflow step did not finish within its time limit.",
    retryable: true,
  },
  // A child run a workflow node started failed or was cancelled. The child retried its own steps
  // already; running it again is the parent's retry, not the node's.
  "workflow.child_failed": {
    publicMessage: "A workflow run this workflow started did not succeed.",
    retryable: false,
  },
} as const satisfies Readonly<Record<string, SixbErrorDefinition>>

type CatalogErrorCode = keyof typeof SIXB_ERROR_DEFINITIONS

/** Runtime counterpart of `SixbErrorCode` for internal schema boundaries. */
export const SIXB_ERROR_CODES = Object.freeze(Object.keys(SIXB_ERROR_DEFINITIONS)) as readonly [
  CatalogErrorCode,
  ...CatalogErrorCode[],
]
