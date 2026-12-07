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
| `maxCpu` | The CPUs its workers take together. Defaults to every CPU of the machine, or of its container. |
| `maxMemoryGb` | The memory its workers take together, in GB. Defaults to the machine's, or its container's, less a quarter for the orchestrator, the API and the database: at least 1 GB (half of a machine under 2 GB), at most 4. |
| `sixb` | The command that runs `sixb`. Defaults to the orchestrator's own. |

| Machine | Default budget | Workers at once |
| --- | --- | --- |
| 1 CPU, 1 GB | 1 CPU, 512 MB | one, held to 512 MB |
| 2 CPU, 4 GB | 2 CPU, 3 GB | one `small` |
| 4 CPU, 16 GB | 4 CPU, 12 GB | four `small`, or one `large` |
| 16 CPU, 64 GB | 16 CPU, 60 GB | sixteen `small`, or a mix |

A machine with less to spare than one `small` worker still runs one at a time, held to what the
machine spares: each worker is told the most memory it may use (`SIXB_WORKER_MEMORY_MB`), and
claims nothing more past 60% of it. A size bigger than the whole budget can never run: the
orchestrator refuses to start, naming the sync or pipeline that asks for it.

## What to expect

- Each worker's output joins the orchestrator's, each line behind its id: `[sync-8f2a] …`.
- On Linux the orchestrator reads each worker's memory every 20 ms and kills one grown a tenth past
  it: `sync-8f2a: used 570 MB of its 512 MB; killing it before the system has to`. A run that
  allocates fast holds the worker's own thread, so the worker can't stop it in time, and the
  system's out-of-memory killer may take the API along with it. Its work is retried in a fresh
  worker.
- A worker killed by the system, which on Linux picks workers first when memory runs out, is logged
  as `sync-8f2a: killed, likely out of memory`. Its work is retried in a fresh worker.
- Making room for older work retires a worker (SIGUSR2): it lets what it holds finish however long
  that takes, and exits.
- Stopping the orchestrator stops every worker (SIGTERM): each lets what it holds finish for up to
  60 seconds and hands the rest back, and is killed after 70. Give the orchestrator at least 75
  seconds before your process manager kills it.
- A worker whose orchestrator is gone, however it went, drains as it would on SIGTERM, and exits
  within 65 seconds.
- Every `LocalWorkers` on a machine records its workers in the system's temporary folder, and counts
  the others' against its budget: an orchestrator that restarts while the last one's workers finish
  doesn't take the machine twice over. Two projects on one machine share it the same way, whichever
  user runs each.
