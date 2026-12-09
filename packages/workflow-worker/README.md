# @sixb/workflow-worker

Workflow runtime for Sixb.

`WorkflowWorker` consumes `workflow.run.requested` jobs from `queues.workflows`, executes registered
workflow nodes in order, writes `WorkflowRunStorage` records, and runs action nodes through the
normal Sixb action path, `sixb.actions.request(...)`, which returns the terminal run.

A workflow pauses at an **agent** node: the worker hands the node to the agent worker, moves the run
to `waiting`, and stops. When the agent node finishes, a `workflow.run.resume.requested` job is
enqueued with the durable run and node-run ids. The worker loads that wait edge from storage,
validates that it belongs to the run, and continues from where the workflow paused. Each run ends
with a final `workflow.run.finished` event.

## The shape a run resumes on

A run resumes on the code the worker runs now. `workflowShape` (`@sixb/core/internal/workflows`)
serializes what a workflow declares: nodes in order with their kind, id, key and schemas, embedded
definitions as `{ kind, id }`, no code. It is the one serializer: Review reads the same shapes.

- **At boot** the worker hashes each workflow's shape and registers the shapes in
  `workflowRuns.definitions`, one row per distinct shape, before it claims anything. It passes its
  hash to every run it executes; nothing hashes again per run.
- **A claim** passes those hashes to `startOrReclaim`. A run it starts records its workflow's hash.
  A run of a workflow the worker doesn't define comes back `unknown`, untouched.
- **A resume or a recovery** (`definition-check.ts`) checks every node run against the node at its
  index (kind, id, key), then reads each stored output back through today's schemas. A mismatch is
  `workflow.definition_changed`, naming the node, and ends the run through the same path as any
  resume that can't succeed (`failRunThatCannotResume`), or `giveUp` for a run this delivery holds.
  A step waiting for or running its next attempt has its recorded input read back too
  (`assertRecordedStepInputFits`), since that attempt runs on it.
  A run that passes records the hash: `resume` for a waiting run, `recordDefinition` for one taken
  back after a crash, so a run's hash is always a shape it ran on.
- **Put back, not failed** (`WorkflowPutBackError`): a run of an unknown workflow, and one whose check
  failed while it last ran on a newer release than this worker's, whose shape a worker registered
  less than `ROLLING_DEPLOY_WINDOW_MS` (30 min) ago. Releases are ordered by `registeredAt`, the
  first time a shape was seen; the window runs from `lastRegisteredAt`, which each worker start
  moves, so a shape deployed again after a rollback gets its window again. A queued or running
  run's job comes back with a backoff of its own (5 s doubling to 10 min) and spends none of the
  run's attempts. A waiting run's resume job completes instead: the runs pass asks for it again
  every 30 s with a fresh job, so the tries its resume gets are left whole for the worker that can
  run it, and ends it `cancelled` once it has been due for a week.
- `nodes.start` records the run's `currentNodeIndex` in the same statement, so the waiting runs a
  change will fail are one query for a review, with no node run read. A run with no hash was started
  by an older version and not resumed since: only its node runs say what shape it ran on.

Nodes run one after another, in order. A node whose condition is false is `skipped`, and an
`.endIf()` ends the run early; a workflow node starts a run of another workflow, or one per item,
and waits for them. How they do it: `src/nodes/README.md`.
