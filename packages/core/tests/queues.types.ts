import type { AgentQueueJobFailureCode, QueueJobFailure, Queues } from "../src/queues"

declare const queues: Queues

const failure = {
  code: "runtime.cancelled",
  retryable: false,
  message: "The model call check was cancelled.",
  at: "2026-01-01T00:00:00.000Z",
} as const satisfies QueueJobFailure<AgentQueueJobFailureCode>

void queues.agents.fail({
  projectId: "project-a",
  jobId: "job-a",
  leaseId: "lease-a",
  failure,
})

void queues.agents.retry({
  projectId: "project-a",
  jobId: "job-a",
  leaseId: "lease-a",
  // @ts-expect-error Retry settlement does not claim to persist an attempt failure.
  failure,
})

const unrelatedFailure = {
  // @ts-expect-error The agents queue cannot expose a webhook failure code.
  code: "webhook.delivery_failed",
  retryable: true,
  message: "Webhook delivery failed.",
  at: "2026-01-01T00:00:00.000Z",
} as const satisfies QueueJobFailure<AgentQueueJobFailureCode>

void unrelatedFailure
