# @sixb/workflow-worker

Workflow runtime for Sixb.

`WorkflowWorker` consumes `workflow.run.requested` jobs from `queues.workflows`, executes registered
workflow nodes in order, writes `WorkflowRunStorage` records, and runs action nodes through the
normal Sixb action path, `sixb.actions.request(...)`, which returns the terminal run.

Workflows can pause at **intervention** nodes for human-in-the-loop decisions: the worker records a
pending intervention, moves the run to `waiting`, and stops. When an app submits a response, a
`workflow.run.resume.requested` job is enqueued with the durable run and node-run ids. The worker
loads that wait edge from storage, validates that it belongs to the run, and derives whether it is
resuming an intervention or an agent node before continuing from where the workflow paused.
Each run ends with a final `workflow.run.finished` event. Workers that register intervention nodes
require `storage.workflowInterventions`.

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
  A run that passes records the hash: `resume` for a waiting run, `recordDefinition` for one taken
  back after a crash, so a run's hash is always a shape it ran on.
- **Put back, not failed** (`WorkflowPutBackError`): a run of an unknown workflow, and one whose check
  failed while it last ran on a newer release than this worker's, whose shape a worker registered
  less than `ROLLING_DEPLOY_WINDOW_MS` (30 min) ago. Releases are ordered by `registeredAt`, the
  first time a shape was seen; the window runs from `lastRegisteredAt`, which each worker start
  moves, so a shape deployed again after a rollback gets its window again. A queued or running run's job comes back with a backoff of
  its own (5 s doubling to 10 min) and spends none of the run's attempts. A waiting run's resume job
  completes instead: the runs pass asks for it again every 30 s with a fresh job, so the tries its
  resume gets are left whole for the worker that can run it, and ends it `cancelled` once it has
  been due for a week.
- **An answer to a review** runs the same node check in the submit route
  (`startedNodesChange` and `ranOnNewerRelease`, `@sixb/core/internal/workflows`) before it is
  taken: a review on a moved node can never be answered, so the route ends the run with
  `failWaitingWorkflowRun`, the fenced end `failRunThatCannotResume` uses, and answers 409. A run a
  newer release ran last is refused with a 503 and left waiting.
- `nodes.start` records the run's `currentNodeIndex` in the same statement, so the waiting runs a
  change will fail are one query for a review, with no node run read. A run with no hash was started
  by an older version and not resumed since: only its node runs say what shape it ran on.

Nodes run one after another, in order. A node whose condition is false is `skipped`, and an
`.endIf()` ends the run early; a workflow node starts a run of another workflow, or one per item,
and waits for them. How they do it: `src/nodes/README.md`.

## A retried run

A retry (`retryWorkflowRun`, `@sixb/core/internal/workflows`) takes a failed run back to `queued`
with its node runs and sets `currentNodeIndex` to the node it restarts at. That makes it the only
queued run with a current node, so a `started` claim of it goes through `recoverRunning`, not
`create`: the same check of its shape, then the state rebuilt from the nodes before it.

- The run's last node run, failed or cancelled, is the one it restarts (`analyzeRunningWorkflowHistory`
  returns it as `restart`). The recorder restarts it with `nodes.restart` instead of starting it: one
  row per node, on its next attempt, with the input the node prepares or restores now. A run that
  failed before its node started has no such row and starts the node as usual.
- A step counts its attempts from `restartAttempt`, so it gets its policy's attempts again, while
  `attempt` (and `attemptKey`) keeps counting.
- Ids a node derives carry its attempt from 2: `workflowActionRunId`, `workflowInterventionRecordId`
  and `workflowChildRunId` add `:attempt:<n>`. A restarted child node replaces the children of its
  earlier attempts (`replacements` in `runChildren`): all of them for `.then(childWorkflow)`, the
  failed and cancelled ones for `.forEach()`, each by a child for the same item, queued with
  `replaces`, which detaches the old one from the node in the same transaction. The node reads
  them outside any transaction, so a child retried on its own meanwhile may be back in progress:
  the store refuses the batch whole (`WorkflowReplacedChildRetriedError`, under the child's lock,
  taken before the node's), and `dispatchWorkflowChildren` queues it again without that child's
  replacement. The child stays the node's, counted once, as its own retry made it.
- An AI step is refused: its execution row is one per node run, and the agent worker owns it.
- A child is retried alone while its node waits, or runs with another child in progress
  (`isParentBusy`, read under the node's lock). A node running with none in progress is between
  two reads of its children, about to start the next ones or to end on its count, and would miss it.
