# @sixb/workflow-worker

Sequential workflow runtime for Sixb.

`WorkflowWorker` consumes `workflow.run.requested` jobs from `queues.workflows`, executes registered
workflow nodes in order, writes `WorkflowRunStorage` records, and runs action nodes through the
normal Sixb action path, `sixb.actions.request(...)`, which returns the terminal run.

A workflow pauses at an **agent** node: the worker hands the node to the agent worker, moves the run
to `waiting`, and stops. When the agent node finishes, a `workflow.run.resume.requested` job is
enqueued with the durable run and node-run ids. The worker loads that wait edge from storage,
validates that it belongs to the run, and continues from where the workflow paused. Each run ends
with a final `workflow.run.finished` event.

Execution is otherwise linear: V1 does not handle branching, parallel execution, nested workflows,
or trigger admission mapping.
