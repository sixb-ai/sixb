# @sixb/agent-worker

Runs conversation turns, headless workflow agent nodes and model-accounting recovery jobs for a Sixb
project. It is the cloud runner of the agent harness, [@sixb/agent](../agent/README.md): it claims
turns and nodes from their tables, opens their sessions and sandboxes, and hands them to the
harness.

The worker claims the queued conversation runs `sixb.agent.runs.request(...)` creates and the agent
workflow nodes the workflow worker parks. Each claim starts the execution under a lease the worker
renews; the worker records each completed provider call and finalizes the conversation or node.

## Usage

```ts
import { AgentWorker } from "@sixb/agent-worker"

const worker = new AgentWorker(sixb, {
  apiBaseUrl: "http://localhost:3001",
})

await worker.start()
```

For agent execution, `sixb` must provide `storage.agents`, `storage.aiUsage`, `storage.aiCosts`, `storage.auth`,
`queues.agents` (model-call recovery), `definitions.models` (or workflow agent steps), `broker`,
and `sandboxes`.

Embedding-only projects can start `new AgentWorker(sixb, {})` for accounting recovery without a
sandbox or API origin. See [recovery-only operation](./docs/usage-accounting.md#recovery-only-operation).

## Execution Model

- User requests atomically persist the user message and a `queued` run. The queued row is the
  request: a worker claims it from the table, the oldest first, and nothing else is published for
  it. A worker with nothing to do looks again every second, at once when a turn's queued activity
  reaches it on the `agents.activity` stream, and when work it held ends.
- Turns and workflow agent nodes share the worker's slots (8 by default), and its claims alternate
  between the two tables, so neither starves the other.
- A workflow agent node that did not finish is handed back: one that failed is claimed again after
  5 seconds, and one whose worker stopped spent nothing. Once it succeeded, the worker queues its
  workflow's resume, in place, until it lands.
- The worker transitions the durable run from `queued` to `running` when it claims it, through
  core's run session (`claimAgentRun` in `@sixb/core/internal/agents`; see its
  [README](../core/src/agents/README.md)). A turn, a child and a workflow step reach shared state
  only through their session: preparation reads, model calls, live records, children,
  the checkpoint, the workspace and the finish. A runner outside the worker will reach the same
  operations over HTTP.
- Before each conversation turn, the worker estimates the next model request and checkpoints older
  complete turns when it crosses the model's input budget. Context limits come from the model
  definition, or its provider-backed `resolve()` when the selected execution is prepared. Worker
  startup does not resolve catalog models. The prepared snapshot is shared by compaction and
  generation. If no context limit is available, the worker uses a 128,000-token fallback and warns
  during preparation.
  Catalog transport/access failures use an offline snapshot; invalid definitions and model identity
  mismatches fail preparation of the selected execution.
  Separate input limits are respected; input-only metadata is treated as a conservative window
  with the same output reserve. The reserve is the least output every call keeps: 16,384 tokens or a
  quarter of the window, or more for a reasoning token budget. A call's ceiling is what its estimated
  input leaves of the window, never below the reserve and never above the cap: the binding's
  `maxOutputTokens`, else the model maximum, else the reserve. A call with an attached file gets
  the reserve, since files have no byte-to-token rate.
- A claim takes a lease on the row for a minute, which the worker renews every 20 seconds, its
  children's with it. A turn whose runner stopped renewing it is never run again: it streamed and
  billed already, so the repair pass ends it `cancelled` with `finishReason: "interrupted"` once
  its lease lapsed, children and held approvals with it, and the user chooses whether to run it
  again.
- The jobs an agent's work leaves that need no sandbox, `agent.thread.index` and
  `agent.model-call.check`, are not this worker's: `agentJobHandlers(sixb)` hands them to the
  orchestrator's job worker, so they never take a turn's slot. See
  [turn vectors](../core/src/agents/turn-vectors/README.md) and
  [model execution](../core/src/models/execution/README.md).
- Every completed provider call from Sixb's owned model loop is appended to `storage.aiUsage` with
  an immutable valuation in `storage.aiCosts`; API conversation and workflow-agent summaries are
  derived from that ledger. A conversation turn's usage and cost cover everything below its
  execution, its children and what its tools ran, as Activity counts it: a workflow a tool started
  counts even for what it spends after the turn ends. A child that knows fewer counts, cut short
  mid-call, leaves the others' and makes the turn's usage `partial`. Accepted interrupted streams
  are recorded with unknown final usage and cost, retaining received native IDs. Run rows do not store a second usage aggregate.
- Every claim installs a durable execution token that fences a stale runner's finalization. Usage
  remains unfenced because a completed provider call is billable even when execution ownership
  changes afterward. The run's lease expiration also admits its run token.
- The assistant message append and successful run finish happen in one storage transaction.
- Conversations get `spawn_agent` and `message_agent`; `wait` and `stop` take a child's key
  beside a background command's id. `spawn_agent` takes a tier or one of the exact
  `{ provider, modelId }` pairs of the project catalog, for example
  `{ provider: "vercel-ai-gateway", modelId: "deepseek/deepseek-v4-flash-vision-exp" }`. Its guide
  lists each model from its configured definition: name, description, context limits and
  capabilities, never a price, which is not known. The schema restricts selection to configured
  pairs, the worker rechecks them before creating a child, and omitting `model` uses the default.
  Each child works in a thread of its own, which holds its task and then its work.
  `wait` returns each child's final answer, the text it wrote after its last local tool call
  (else its last text). A child whose call waits for approval pauses, its work in its thread, and comes
  back `awaiting_approval`; the turn pauses once no other child is at work, and the turn that
  resumes it continues the child first (see
  [paused children](../agent/docs/runtime-design.md#paused-children)). A child of a conversation
  with a workspace runs its tools in that workspace, through the parent's session, with its own
  run named in `x-sixb-run` on its parent's token and its own run files, and its continuations
  keep the kind of sandbox it started with (see
  [children in the workspace](../agent/docs/runtime-design.md#children-in-the-workspace)); it takes
  no files and returns none, and `readOnly` takes its `edit` and `write` away. Otherwise
  `spawn_agent`'s `files` copy paths of the parent's sandbox into the child's; what a child that
  succeeds writes to `out/` comes back as files of `wait`'s result, under `.sixb/agent/children/<key>/` for the turn and in
  `$SIXB_ATTACHMENTS` after, by their `logicalPath` `<key>/<path>`, and what it published is
  installed in the parent's `$SIXB_ARTIFACTS` (see
  [runtime design](../agent/docs/runtime-design.md#child-runs)). It returns once they have all
  ended, or one asks a question.
  `message_agent` sends a queued or running child a message, by its key, through the turn's
  mailbox in the runner; the child reads it
  before its next step, or answers again when it came as it answered, and `wait` lists in
  `unread` what a child has not read, which a paused child reads if it continues (see
  [messages to a child](../agent/docs/runtime-design.md#messages-to-a-child)). Children get
  `ask`, which waits for the parent's answer: `wait` returns as soon as a child of
  the turn asks, with its question in `questions`, and `message_agent` to that child is the
  answer. Before a turn records its end, each child still waiting pauses `awaiting_answer`, the
  next turn reads which children wait, and its `message_agent` to the key continues it with the
  answer (see
  [questions to the parent](../agent/docs/runtime-design.md#questions-to-the-parent)).
- Project context comes from the host definitions that `createSixb()` discovered and validated,
  never from the worker's filesystem: conversations and their children receive `SIXB.md` as their
  instructions and every skill in `definitions.agent.skills`; a workflow agent step receives only
  the skills it selects.
- Every agent run renders one ontology reference doc per object type its execution can see, from
  its authorized view, flagging marked properties it is not cleared for, and installs them with the
  project's other `ontology/` docs and scripts under `SIXB_ONTOLOGY_DIR`. Runs with the same view
  (visible types, restricted properties, requestable actions) share one rendering. A
  conversation's and a child's prompt list the files, as a tree; past 150 files the tree shows
  folders with file counts. A workflow step's own instructions can point to them.
- Reasoning supports `provider-default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`,
  and `max`. The chat picker uses the configured model's catalog-supported levels. Sixb's native
  providers validate and translate the requested effort without silently lowering it.

## Usage accounting

Every completed conversation, compaction-summary, and workflow-agent provider call is appended to `storage.aiUsage`,
including individual calls in tool loops and calls completed before later cancellation, tool
failure, output validation, or execution ownership loss. Workflow nodes use their own durable
execution and inherit the parent workflow's admission-time group snapshot. Usage writes are
intentionally not fenced: a stale worker cannot finalize the execution, but a provider call it
completed remains billable.

The model loop awaits accounting before it can make another billable call. The worker retries the
idempotent, atomic usage-and-cost transaction and hands any persistent infrastructure failure to a
durable job in `queues.agents`. Recovery uses bounded backoff and cannot trigger another provider
call. If the durable handoff also fails, the owning agent run or workflow fails closed rather than
silently losing usage. This local path cannot close a process-crash window before a completed stream
is observed; provider-side reconciliation is the appropriate later layer for that guarantee.

Recovery also accepts queued jobs from older workers that captured only a pricing context. Their
usage is recorded idempotently without assigning a historical cost from current model prices.

Valuation is captured at call completion. Provider-reported totals are authoritative when present;
otherwise the core model runtime rates exact token meters against the model's immutable rate card.
Missing rate cards or incomplete cache/token meters remain explicitly unpriceable. Routed provider
and model identities are stored separately from the gateway identity. Catalog discovery is never on
the inference or accounting path.

## Attachments and artifacts

A file a tool returns, from a project tool or `read`, stays in that tool's result and shows in
the work trace. What the user receives is what the Agent publishes.

Earlier files in the retained conversation are discoverable through the sandbox's
`$SIXB_ATTACHMENTS` manifest and readable with `read` when materialized. Current user
attachments and file-producing tool results retain their model-input projections.

`publish_artifact` creates an artifact by its `kind`, or writes the latest version of one by its
`id` (`../agent/src/artifacts/publish-tool.ts`): the open version's content is replaced, or the
next version opens after one the user created; only people create versions. An empty id, or
"null", is no id, which a model sends for nothing. Offered only
to conversations whose storage holds artifacts, it reads a file or directory from the sandbox,
stores its bytes against the run's file budget, which counts identical content once, and publishes
it with the thread and run as its origin, authored by whoever asked for the turn: a new artifact
for the thread's owner, or an update of one the requester owns or this conversation already
shares, so a turn never shares someone else's artifact in another conversation. The turn installs,
revises and refers to artifacts through the requester's own `sixb.artifacts`, so it reaches nothing
they could not. Validation runs first; the write commits in a transaction that checks the run still
holds its execution token and asks core's access rule again, so a run another execution took, or
a requester removed meanwhile, writes nothing. A child writes as its parent's turn:
the turn's first write to an existing artifact keeps a restore point, and its writes are recorded
under the turn. The write exists when the tool returns: the conversation shows it mid-turn, a
cancelled run keeps it, and retrying the run undoes it with the run's messages, unless anyone else
changed the artifact since the turn's first write to it, between its writes included, or created
the version that write replaced. After a deck publishes, the
layout check (`../agent/src/artifacts/layout-check/`) lays it out in the sandbox's Chromium, serving only
the files the version holds; it bounds every wait on the page and exits before its command's
timeout, so a deck that hangs costs a partial report rather than a browser left running.

Before each conversation run, `../agent/src/artifacts/materialize.ts` installs the latest version of each
artifact the thread shares under `$SIXB_ARTIFACTS_DIR/<id>/` and lists them in `$SIXB_ARTIFACTS`,
newest first within a byte budget; an artifact whose files cannot be read is listed without them.
Each entry names the revision its copy holds, which the next update is based on, and a pinned
address only for a version the user created. Each publish replaces its artifact's copy and entry,
so both stay at the latest revision during the run; after `wait`, what the turn's children
wrote is installed the same way.
The built-in `sixb-artifacts` skill (`../agent/src/skills/`) describes the formats the publisher accepts; its
examples are published in the tests.

## Memory

Before each conversation run, `../agent/src/conversation-memory.ts` reads the requester's `user` repo and
the `project` repo, which every conversation builds up, through `sixb.agent.memory`, so the
requester's own access decides what is installed, and installs their latest files under
`$SIXB_MEMORY_DIR/<repo>/`, with a starter `MEMORY.md` while a repo has none.
`context/memory.json` records the revision and each file's SHA-256 as installed; `sixb memory
save` (`@sixb/cli`'s `src/commands/memory.ts`) sends the files that differ from it with the run
token, which records the run's thread as the save's source. `@sixb/cli`'s `src/memory.ts` holds
that layout for both sides. A requester with no repo of its own, such as a service account, gets
the project's alone.

The `<memory>` section closes the system prompt with when and how to save, then each repo's
`MEMORY.md`, as a `<file path>`, as it was at the thread's start, or at its latest checkpoint once compacted, so a save
mid-thread leaves the prompt, and the prompt cache, unchanged; the installed files are always the
latest. Its examples are each one command that edits `MEMORY.md` and saves it: given the edit and
the save as two steps, small models stop after the edit or save without one. Organizing topic files
and merging a conflict is the `sixb-memory` skill (`../agent/src/skills/sixb-memory/`): it is installed with
the memory and named by the section rather than listed in the skill catalog, so runs without memory
keep their prompt as it was. Compaction estimates the section like the rest of the prompt, and the
continuation after a checkpoint shows the memory as of that checkpoint.

## Live Stream

Each run has a broker stream named `agents.runs.${runId}`.

The default `StreamSink` writes:

- `agent.run.started`
- `agent.compaction.started`
- `agent.compaction.completed`
- `agent.compaction.failed`
- `agent.ui.chunk`
- `agent.inbox.read`
- `agent.message.finalized`
- `agent.run.finished`

`agent.inbox.read` carries the steers a step read from the thread's inbox, published by the run
session as it claims them, after what streamed before: a viewer shows each message where the
conversation will hold it once the turn ends.

Live model UI chunks are broker records only. They are not inserted into `agent_messages`.
`agent_messages` stores the finalized assistant message after the model turn completes or is
interrupted with coherent partial progress, including completed tool steps when cancellation happens
while preparing the next model request.

The default sink is created with `createBrokerStreamSink(...)`. Tests can pass `NOOP_STREAM_SINK` or
a custom `streamSink`.

## Run Fate

The terminal run state is stored on the run record:

- Model or tool failure: `failed`
- Sandbox provisioning failure during a conversation or workflow agent node: `failed`, even if the
  model never invokes a sandbox tool; in-flight inference is aborted with the original failure reported
- User cancel during a turn: `cancelled`
- A model call that sends nothing for 10 minutes (`MODEL_CALL_IDLE_MS`): `failed`. Nothing else
  limits a run's steps or time: it runs until the model answers, the user cancels it, or its
  runner loses it
- Model output limit reached: a conversation turn is `succeeded` with `finishReason: "length"` and
  an `output_limit_reached` diagnostic. It keeps what the model produced; tool calls the model was
  still writing are dropped, never executed. A workflow agent node or subagent fails instead with
  `agent.execution_failed`, naming the cause, so a cut-short answer is never passed on as complete
- Worker shutdown during a conversation turn: `cancelled` with `finishReason: "interrupted"`,
  coherent partial work kept as the assistant message so the user can continue from it
- Lease lost mid-turn (another execution holds the run, or renewals failed until the lease nearly
  ended): the turn is aborted and its stale durable writes are fenced
- Conversation turn whose runner stopped renewing it (a crash, a lost lease): once the lease
  lapsed, the repair pass, through core's `endLapsedAgentRuns`, ends it `cancelled` with
  `finishReason: "interrupted"` without calling the model. It already billed its model calls and
  may have run actions or published, so it is retried only on request
  (`POST .../runs/:runId/retry`). A child left running is ended the same way, as it runs under its
  parent's lease; a parent spawns its child again if it still needs it.
  Workflow agent nodes are replayed instead: the next claim takes a node whose lease lapsed
- Preparation dependency failure (storage, model catalog) before the first model call: retried in
  place with a short backoff, up to 10 tries, then `failed`
- Finalization storage failure: a turn's runner logs it and the repair pass ends the turn
  interrupted once its lease lapsed; a workflow agent node is handed back and tried again

## Options

- `apiBaseUrl`: required for agent execution; the Sixb server origin the run's commands call. The
  run's token is one of the sandbox's request credentials, so commands get the sandbox's
  credentialed address as `SIXB_API_URL`, never the token; the worker refuses to start on
  sandboxes that cannot add credentials. A child in its parent's workspace calls with the parent's
  token and names its own run (`x-sixb-run`), which the server acts as. The worker installs the self-documenting `sixb` CLI on `PATH`, writes the run's project skills into
  `SIXB_SKILLS_DIR` and ontology docs into `SIXB_ONTOLOGY_DIR`, and creates the sandbox with a
  restricted network policy allowing the server origin. The run token opens only the routes marked
  `agentApi`, as the run, while the run holds its execution; it carries no other credential.
- `concurrency`: conversation turns and workflow agent nodes this worker runs at once; defaults to
  `8`.
- `subagentConcurrency`: maximum number of child agents this worker runs at once, across its turns;
  defaults to `4`. Children run in their parent's worker, under the parent's lease; one over
  the limit waits queued for a slot.
- `subagentConcurrencyPerRun`: maximum number of child agents one conversation turn keeps queued or
  running at once; defaults to `4`.
- `streamSink`: stream sink override; defaults to a broker-backed sink.
