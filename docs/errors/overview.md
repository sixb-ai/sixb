# Errors

Sixb errors include a stable `code` for programmatic handling and a `message` for display. Do not parse message text; tolerate unknown codes when connecting to a newer server.

## API errors

Failed HTTP requests return an error message and, when available, a code. Browser client errors expose these as `SixbApiError`. Use `isSixbApiError` from `@sixb/client` to narrow an error before inspecting its `code`, `status`, or `body`.

Generated SDK functions reject when `throwOnError: true` is set; otherwise inspect their returned `error`. Typed query validation failures use `SixbQueryError` with an `issues` array.

## Run failures

Failed runs include a failure record:

| Field | Meaning |
| --- | --- |
| `code` | Stable error identifier. |
| `message` | Human-readable explanation. |
| `retryable` | Whether retrying may help. |
| `at` | Failure timestamp. |
| `details` | Optional context, which may be redacted or truncated. |
| `httpStatus` | Optional upstream HTTP status, not the status returned by Sixb. |

A retryable failure does not guarantee that an operation with external effects can be repeated safely. Check the run and external system before retrying. Unclassified failures use `internal.unexpected`.

Messages include safe validation explanations and recognized upstream failures. Arbitrary exception
messages and stacks stay private to `onError`; unclassified errors use a generic message.

To send failures to a monitoring service, configure [onError](../logging/overview.md#report-failures).

## Error catalog

| Code | Retryable | What happened | What to do |
| --- | --- | --- | --- |
| `action.phase_failed` | No | An Action phase could not complete successfully. | Inspect `details.phase` and the native error reported to `onError`. |
| `action.read_conflict` | Yes | Data the Action read changed, or a concurrent commit conflicted with it, before each of its three commit attempts, so nothing was committed. | Request a new run; if the Action has a writeback, check the external system first. |
| `action.rejected` | No | A validator returned `{ error }`, or a handler threw an `ActionValidationError`: `message` is its error, as the Action wrote it. | Show the message to the requester; change the request before trying again. |
| `action.run_in_progress` | Yes | A request reused the `runId` of a run that the same process is still executing. | Retry with the same `runId` once it finishes to get its outcome. |
| `action.simulated_in_production` | No | An Action's or a workflow run's request decided a writeback with `simulate`, and production calls the writeback. | Request it without `simulate`, or on a branch. |
| `action.timeout` | No | Validation, writeback, or edits did not finish within 30 seconds, so nothing was committed. On a run's `effects`, the effects did not finish within 30 seconds of the commit. | If the Action has a writeback, check the external system before requesting a new run. Move longer work into a workflow. |
| `agent.approval_authority_lost` | No | An approved Agent call did not run: its requester's sign-in ended before Sixb could run it, after a crash. | Ask the Agent again. |
| `agent.context_limit_exceeded` | No | A conversation is too long for its model's context window, even once its earlier turns are summarized. | Start a new conversation, or switch to a model with a larger context window. |
| `agent.execution_failed` | No | An active Agent execution failed. | Inspect the run identity and the native error reported to `onError`. |
| `agent.search_unavailable` | No | Earlier conversations cannot be searched: the project registers no embedding model, or its storage cannot search vectors. | Register a model in `models.embedding`, and install pgvector in PostgreSQL's `public` schema, or use a SQLite that loads sqlite-vec. |
| `agent.step_limit_reached` | No | A sub-agent or a workflow agent step made as many model calls as its `maxSteps` allows before answering. | Narrow its task, or raise `maxSteps`. |
| `ai.usage_limit_exceeded` | No | An applicable AI usage limit has no capacity for another model call. | Wait until `details.resetAt`, or raise or disable the applicable limit policy. |
| `ai.usage_limit_unavailable` | Yes | Sixb could not evaluate an applicable AI usage limit safely. | Use a model Sixb can [estimate before the call](../models/usage-and-limits.md#set-a-monthly-limit), or restore the limit storage provider, then retry. If the request carries an image or another file, send it without. |
| `branch.copy_open` | No | You run your copy of the branch on another machine (`sixb dev --branch`): `message` says which. | Stop it there. One that crashed lets go within a minute. |
| `branch.copy_closed` | No | This run is no longer on its copy: it was refreshed, deleted, or opened somewhere else. `message` says which. | Run `sixb dev --branch` again. |
| `branch.refused` | No | A branch refused something that would reach outside it or act on production, such as a connector outside a sync, or a webhook. `message` says what, and what to do instead. | Test that part in production, once merged. |
| `connector.adapter_invalid` | No | A connector adapter returned data that violates its Sixb contract. | Fix or upgrade the adapter before retrying. |
| `connector.authorization_invalid` | No | An OAuth connection run or authorization transition is no longer valid, or a connection's owner is suspended or not a member. | Start a new connector connection run, restore the member, or check the owner's ID. |
| `connector.authorization_required` | No | The connection cannot provide credentials in its current state. | Reauthorize the connector and select an account when requested. |
| `connector.configuration_invalid` | No | Connector definitions, storage, or credential protection are misconfigured. | Fix the connector runtime configuration and restart Sixb. |
| `connector.credentials_unavailable` | No | Stored connector credentials failed validation or authenticated decryption. | Verify the encryption key and reauthorize affected connections. |
| `connector.not_found` | No | A connector definition, connection, authorization, or account was not found in the current project. | Check the identifier or reconnect the account. |
| `connector.operation_conflict` | No | Connector state changed incompatibly with the requested operation. | Reload current connection state and start a new operation explicitly. |
| `connector.operation_in_progress` | Yes | Another process is safely mutating the same authorization credentials. | Retry after the current credential operation finishes. |
| `connector.provider_failed` | No | A provider operation failed or ended with an ambiguous outcome. | Inspect the native cause; restart authorization when Sixb failed closed. |
| `connector.provider_unavailable` | Yes | The adapter guaranteed that a failed provider operation produced no external change. | Retry the unchanged operation later. |
| `connector.replacement_required` | No | Account selection would replace the connection currently assigned to the slot. | Confirm replacement, then retry selection with `replace: true`, or choose another slot. |
| `connector.revocation_pending` | Yes | Local access is disconnected, but provider revocation has not been durably confirmed. | Retry revocation; the operation is idempotent and local access remains closed. |
| `dataset.change_refused` | No | A change an `ingest` call stored was refused when it was written to the dataset: a value no longer valid for the dataset's schema, a blob that no longer exists, a value the lake cannot hold, or a source sequence another call holds with other content. | `sixb lake rejected` prints the call's changes for a week: fix them and send them again, with a newer source sequence when the dataset declares `sequenceBy`. |
| `dataset.not_found` | No | Dataset is unavailable to the caller. | Check its ID and access policy. |
| `dataset.version_incompatible` | No | Version does not match the required dataset or schema. | Materialize a compatible version. |
| `dataset.version_not_found` | No | Version does not exist or nothing has been committed yet. | Check the ID or materialize the dataset. |
| `dataset.version_read_inconsistent` | Yes | Read results conflict with immutable version metadata. | Retry, then inspect lake storage integrity. |
| `event.delivery_failed` | Yes | Events given to `sixb.events.emit` could not be stored. | Emit them again, or use `append` to handle the failure yourself. |
| `internal.unexpected` | No | The exception has no specific code yet. | Inspect its `onError` report and correlation details. |
| `object.not_found` | No | No object visible to the caller holds the value a [`getBy()`](../objects/overview.md#read-an-object) lookup asked for. | Treat it as no match: the SDK and the CLI return `null`. |
| `object.unique_violation` | No | A write would give a [unique property](../ontology/properties.md#unique-values)'s value to a second object of the type, so nothing was committed. | Write another value, or first take it from the object that holds it. |
| `pipeline.inputs_not_ready` | No | On a `cancelled` run: an input dataset had no committed version yet, so no step ran. The message names it. | Nothing for a pipeline that runs on a dataset's `updated()`: it runs again within two minutes of the dataset's first version. Request any other one again, or leave it to its next schedule. |
| `pipeline.step_failed` | No | A step failed before committing its output. | Fix the cause and request a new pipeline run. |
| `projection.definition_invalid` | No | Projection definition is invalid for its ontology or dataset. | Fix the definition and request a new run. |
| `projection.execution_failed` | No | Projection materialization failed permanently. | Inspect the projection, pinned dataset version, and `onError` report. |
| `projection.not_found` | No | Projection is not registered. | Check its ID and deployment. |
| `projection.run_already_terminal` | No | The run had already ended when a worker took it up. | Use a new run ID for new work. |
| `projection.run_identity_mismatch` | No | The run no longer matches its pinned identity. | Request a new run from the current definition. |
| `queue.enqueue_failed` | Yes | Recorded by earlier versions on a run whose job never reached its queue. | Request a new run. |
| `runtime.cancelled` | No | Work was cancelled before completion. | Confirm the cancellation before requesting another run. |
| `runtime.stopping` | Yes | The process is shutting down and refused the request before starting anything. | Retry the unchanged request; another process, or this one once restarted, accepts it. |
| `storage.unavailable` | Yes | The storage connection was lost or could not be opened. | Let the run retry; check the database's availability and connection limits if it persists. |
| `sync.execution_failed` | No | A Sync failed while reading, validating, or writing its dataset. | Inspect the `onError` report, fix the source or data, then request a new run. |
| `vector.model_unavailable` | No | The profile's embedding model is unavailable or incompatible. | Check model registration and dimensions, then index the profile again. |
| `vector.response_invalid` | No | The model returned unusable vectors. | Check the provider response and profile dimensions, then run `sixb ontology retry-vectors`. |
| `vector.outcome_unknown` | No | An interrupted call may already have been billed. | Check whether the provider billed the call, then run `sixb ontology retry-vectors`. |
| `vector.rate_limited` | Yes | The provider refused calls over its rate limit for a whole day. | Raise the deployment's quota, then run `sixb ontology retry-vectors`. |
| `vector.provider_failed` | No | The provider rejected the call, for example as unauthorized or invalid. | Fix the model's credentials or deployment, then run `sixb ontology retry-vectors`. |
| `webhook.delivery_failed` | Yes | A claimed webhook delivery failed retryably. | Let the provider retry; inspect the handler if it persists. |
| `webhook.delivery_rejected` | No | A webhook handler returned a terminal non-success response. | Inspect the handler response and provider payload before sending a new delivery. |
| `workflow.node_failed` | No | A node failed during preparation or execution, after its last attempt. | Inspect its identity and the native error reported to `onError`. |
| `workflow.definition_changed` | No | A deploy changed a node the run had already started, or a value it stored no longer fits. | Read the node it names; request the workflow again to start over on the new version. |
| `workflow.step_timeout` | Yes | A step attempt ran past its `timeoutMs`. The step tries again if it has attempts left. | Check what the step waits on, or raise `timeoutMs`. |
| `workflow.child_failed` | No | A run the workflow started with `.then()` or `.forEach()` failed or was cancelled. | Open the child run it names. |
