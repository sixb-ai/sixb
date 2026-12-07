# @sixb/workers-local

Runs a Sixb project's workers as child processes of its orchestrator. The default: a project that
sets no `workers` gets `new LocalWorkers()`.

The orchestrator asks for a worker when work of a kind and size waits, and the worker exits once
idle. `LocalWorkers` starts it only while its size's CPU and memory fit the budget beside the
workers already running, and otherwise answers that there is no room, so the work waits.

## Install

```bash
bun add @sixb/workers-local
```

## Usage

```ts
import { LocalWorkers } from "@sixb/workers-local"

export const sixb = createSixb({
  storage,
  broker,
  workers: new LocalWorkers({ maxCpu: 6, maxMemoryGb: 24 }),
})
```

| Option | Purpose |
| --- | --- |
| `maxCpu` | The CPUs its workers take together. Defaults to the container's limit, else half the machine's. |
| `maxMemoryGb` | The memory its workers take together, in GB. Defaults to the container's limit, else half the machine's. |
| `sixb` | The command that runs `sixb`. Defaults to the orchestrator's own. |

Neither default goes below one `small` worker (1 CPU, 2 GB), and a size bigger than the whole
budget can never run: the orchestrator refuses to start, naming the sync or pipeline that asks for
it.

## What to expect

- Each worker's output joins the orchestrator's, each line behind its id: `[sync-8f2a] …`.
- A worker killed by the system, which on Linux picks workers first when memory runs out, is logged
  as `sync-8f2a: killed, likely out of memory`. Its work is retried in a fresh worker.
- Stopping the orchestrator asks every worker to stop, as does making room for waiting work. Each
  lets what it holds finish, for up to 60 seconds, and is killed after 70.
- A worker whose orchestrator is gone, however it went, does the same on its own.
