# @sixb/pipeline-worker

Worker that runs Sixb pipelines.

Claims queued pipeline runs from `storage.pipelineRuns`, executes each step in order, and records the
run there. Pipelines are how datasets become other datasets, so without this worker running a
pipeline request simply waits, queued.

## Install

```bash
bun add @sixb/pipeline-worker
```

You normally do not import it. `sixb serve worker pipeline` and `sixb serve worker-group` construct
it for you, and that is the supported way to run it.

## Running it yourself

Construct it directly only when you host workers inside your own process:

```ts
import { PipelineWorker } from "@sixb/pipeline-worker"
import { sixb } from "./sixb.config"

const worker = new PipelineWorker(sixb)
await worker.start()
// on shutdown
await worker.stop()
```

Requires a lake storage provider — pipeline steps read dataset versions from it — and a storage
provider with `pipelineRuns` support. Both are checked at construction, so a missing provider fails at
boot rather than on the first run.

## One run at a time

One run of a pipeline runs at a time: a queued run waits for the one running, whose end wakes it,
and triggers that arrive meanwhile join it
([why](../core/src/workers/README.md#one-run-of-a-sync-or-a-pipeline-at-a-time)). `concurrency` runs
different pipelines side by side.

## Inputs not ready

A run whose inputs include a dataset with no committed version, one no earlier step of the
pipeline writes, has nothing to compute from: it ends `cancelled` with `pipeline.inputs_not_ready`
before its first step, its error naming the datasets (`details.datasetIds`). The first version of the
last of them runs the pipeline again: through its `updated()` schedule if it has one, or through the
orchestrator's triggers pass, for a pipeline that any dataset's `updated()` runs. Until then the pass
counts such a run as having read every version that existed when it started, so it does not start one
per pass while the dataset stays empty. The check runs before the first step's output guard, and each
step reads its inputs again after its guard.

## Recovery

Each step commits one lake version, and a run can stop anywhere between them. `RunClaimWorker` claims
the run ([how](../core/src/workers/README.md)), and a run that resumes goes through its steps in
order:

| Step on record | Then |
| --- | --- |
| `succeeded` | Skipped: its output stands |
| `running`, and its version is in the lake | Recorded, not run again, and its version announced |
| `running`, and no version | Run again on the current inputs |
| `failed` or `cancelled` | Ends the run: the crash came after the step decided it |
| None | Run |

A step captures its output guard before it looks for its own version, so a commit it does not find
cannot land unnoticed. That is what keeps an `append` output from being written twice. A step that
fails asks the lake too, because a commit can land and still answer with an error, and if the lake
cannot say the run stays open for the next claim. A step that really failed fails the run for
good: only a run whose worker went away resumes.

A run does not pin the definition it started under. Steps are found on record by step id, so a deploy
can insert or move one and what committed stands; a step the deploy removed ends `cancelled`, and a
step it added runs.
