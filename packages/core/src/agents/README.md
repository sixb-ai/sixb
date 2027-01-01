# Run sessions

A run's session is the one way its runner reads and writes shared state for it. The agent worker
opens one per claimed run and calls nothing else on a run's path. A runner outside the worker
reaches the same operations over HTTP, so none of them may assume they share a process with storage.

```text
run-session.ts             AgentRunSession: conversation turns and child agents
run-session-children.ts    a turn's children
run-liveness.ts            ending a run whose lease lapsed
run-fence.ts               AgentExecutionLostError, and the writes that report it
run-turn.ts                what a turn or child starts from: AgentRunContext
run-stream.ts              the stream sink a session publishes live records through
workflow-node-session.ts   WorkflowAgentNodeSession: workflow agent steps

run-session-http.ts        the session over HTTP, as its runner calls it
run-session-request.ts     how a runner's request gets through a connection that drops or goes silent
run-session-serve.ts       the session over HTTP, as the server answers it
run-session-heartbeat.ts   how the server says it still works on an answer
run-session-wire.ts        paths, and values and errors as they cross
```

## Claiming

`claimAgentRun` starts a queued run, or reclaims one whose lease lapsed, with a fresh execution
token, and `claimNextAgentRun` does it for the oldest queued conversation turn the cloud runs: the
agent worker's claim. `openAgentRunSession` opens the session of a run already claimed. A workflow
agent node is claimed from its table (`agentNodes.claimNext`), and
`openWorkflowAgentNodeSession` opens its session.

## Liveness

A run is held by whoever renews its lease. Once the lease recorded on it lapses, its run token
fails closed, and `endLapsedAgentRuns` (`run-liveness.ts`) may end it: it reclaims the run, which
rotates its token, then records it `cancelled` and `interrupted`. The orchestrator runs it every
30 seconds, in its `agent-liveness` pass (`repairAgentLiveness` in `repairs.ts`), for every runner,
in a worker or on a computer: nothing claims a running turn again, so this is how a lost one ends.
Held calls, inboxes and indexing are its `agent-work` pass (`repairAgentWork`), kept apart
because a held call runs its action and can take minutes. Both run whether or not an agent worker
does, so none of the repairs is a worker's.

A runner saves its run's work as it goes (`saveWork`), a row per step in `agent_run_work`. A step is
saved when it ends, and once before its tools run unless they all only read: its calls then say they
may have run, until the end of the step replaces it. A run that ends this way keeps its steps, with
the messages it read between them, as its answer (`joinRunWork`), so the turn that continues it
checks on a call it never heard from instead of doing it again. A runner that ends its own run joins
the same steps and sends them with `finish`, which drops the saved ones. Saving is never waited for,
and a save that failed is made again: a call goes unrecorded only if its runner disappears before one
gets through. While storage fails, whoever ends a run keeps its steps for the next pass. It ends it
without them once they are refused, or after five passes, so a conversation never stays blocked.

What follows a turn's end, its children still at work stopped, its unread steers released and a turn
paused on calls already decided resumed, is `afterAgentRunFinished` (`run-after-finish.ts`): the worker's session host and
the API's both run it. It also asks for the conversation's turn vectors to catch up
([turn-vectors](turn-vectors/README.md)).

A cancel is recorded on the run (`requestAgentRunCancel`) before the broker carries it. The run
token stops working at once, and a runner that never hears the broker reads the cancel at its next
lease renewal, which aborts the session's `cancelled`. That is the only signal a run hears from
outside its runner: a turn and its children share one, so their messages and questions, and a
child's end, stay in it (`FamilyMailbox` in `@sixb/agent`).

## Fencing

Every durable write carries the session's token, and storage refuses it once another execution
reclaimed the run: finishing, saving its work, the context checkpoint, workspace transitions, spawning a child and
clearing a child's dead attempt. `assertOwned` checks the same before a side effect storage cannot
fence, such as a sandbox action.

Whichever write finds the run gone throws `AgentExecutionLostError` (`run-fence.ts`), never a
storage error, so a runner checks for one error.

## Artifacts

A run's artifacts are its conversation's: a child's are its parent's. The run publishes them through
the API, as anyone does: a request with its token reads as its requester, and what it publishes goes
through `publishRunArtifact` (`run-artifacts.ts`). That is owned by the conversation's owner,
authored by the requester, and names the run and the conversation as its origin. It checks the run
still holds its execution, and a child's parent still runs, before it prepares the version and again
in the transaction that stores it.

Storage records each write under its turn, and every reader learns of it from that record, never from
what the command printed, which a pipe or a redirection may hide:

```text
stored                 agent.artifact.published on the turn's stream, before the command goes on
                       to check it (best effort)
opened late            agent.ui.steps carries what the turn published so far (`artifacts`)
turn finished          `finish` ends the turn's last reply with an `artifacts` part, which the
                       conversation keeps and a fork copies; the model never reads it
```

## Operations

```text
renewLease · cancelled · assertOwned   ownership, and a cancel of the run or of its parent
models.language(ref)                   the run's model, pinned once: each call is admitted against
                                       the requester's AI limits and records itself, and what it
                                       measured of the tokenizer (context-token-rate.ts), so the
                                       runner never reports what a call used; with
                                       `{ measures: false }`, a tool's own call measures nothing
callTool(call)                         one call of a project tool the run offers, for the runner
                                       that holds the run, run as the run (run-tools.ts): its input
                                       checked against the tool's schema, its model calls billed to
                                       the run and stopped with it, the files it puts stored within
                                       the run's budget and returned for the runner to copy in
events · heldCalls                     live records (best effort) and the approvals that hold a run
inbox.takeSteers()                     the thread's mid-run steers its requester sent, claimed by
                                       this run and step; a conversation's alone, never a child's;
                                       what it claims is published on the run's stream
                                       (`agent.inbox.read`)
plan() · memory                        what a run is set up with, as plain data (run-plan.ts): its
                                       model, SIXB.md, skills, tool names, the requester's ontology
                                       docs, a turn's delegation models and the bytes per token its
                                       model measured lately (context-token-rate.ts); and the
                                       memory it reads
context() · checkpoint                 what a run starts from, in one read (run-turn.ts), and the
                                       compaction write, which answers the history that follows
threads · children                     the conversation's messages and a turn's children; reads
                                       answer only for the run's conversation
files                                  where the run's files are stored and read: its attachments,
                                       its tools' and its children's files
authorization · workspace              for a runner that binds the project in its own process: the
                                       execution's authority, and a persistent workspace's moves
saveWork(steps)                        steps of the run, one that ended over what was saved of it
                                       before, for whoever ends it should its runner disappear
finish                                 messages and the run's end in one transaction, then the
                                       host's afterFinish: children stopped, a decided turn resumed
```

`tests/agent-run-session-contract.ts` is what every session does: the in-process one and the one
over HTTP run the same suite.

## Over HTTP

A runner outside the worker reaches the same session through the API (`run-session-http.ts`, served
by `run-session-serve.ts`). Each operation is one request to `/api/agent-runs/:runId/session/<name>`
with the runner token its claim returned, and the server answers it with the in-process session's
own code: what it checks, fences and records is the same wherever the runner is.

The session reads each body itself, up to `AGENT_RUN_SESSION_BODY_MAX_BYTES` (40 MiB: a model call
with its inline images and a window of text), once the runner is admitted; the server lifts its
1 MiB default for it then. A request past that fails the run with a reason, as the runner could not
record that end itself.

The runner token is not the run token. The sandbox's credential adds the run token to every call
its commands make under `/api/`, so a command that reached the session could finish the run, write
its messages or call its models. Both are signed under the run's execution, for different purposes:
the session refuses a run token, and the rest of the API refuses a runner token.

```text
claim            POST /api/agent-runs/:runId/claim, as the person who asked for the turn
                 children.claim, with the turn's runner token, for a child of that turn
                 a queued run only: one whose runner stopped ends interrupted, never replayed
children.fail    ends a queued child its runner could not claim, as nothing else would start it
                 and its turn waits for it
operations       JSON in, JSON out; dates, bytes and maps tagged (run-session-wire.ts)
models.stream    the provider's events, one JSON line each; the server admits and records the call;
                 an error event crosses as an error; an interrupted call (a lost connection, a
                 response its provider broke off) crosses as one, so the runner's loop asks again
events           live records in batches, best effort
files.*          put, open and stat; a file's id is its content's digest
renewLease       answers whether the run, or the turn a child stops with, was cancelled: the only
                 signal a runner over HTTP hears, at most two minutes apart
```

A connection that is lost loses no run. A request is made again for about a minute, as long as a
lease lasts, so every operation is safe to ask twice:

- A claim names itself (`claimId`), and the run's execution token comes from that name: asked again,
  it answers the run it already holds, its lease started over.
- A lease lasts at least a minute from the server's clock, whatever time the runner names: a request
  that waited out an outage names one that nears or passed.
- `takeSteers` answers a step the messages it already gave it, and the stream publishes a live record
  once.
- `callTool` acts, so it is made again only when the connection never opened. Otherwise the agent
  reads that the call may have gone through, and checks.
- `models.stream` is a new call each time, admitted and recorded on its own: the lost one may have
  been billed.
- `finish` asked again after it was recorded answers that the run is no longer its runner's, which a
  runner takes for its end.
- `renewLease` is never made again: the next one is.

While the server works on an answer it sends a blank line every 10 seconds, which JSON ignores. A
connection silent for three of them counts as lost, so a tool may run for minutes and a dead
connection is still noticed in 30 seconds. An answer that started this way is a 200, whatever error
its body then holds.

Any operation may carry the live records that go before it (`events`), so a step waits for one
request, not two.

A computer's app updates apart from the server, so deploy the server first: it serves the runners of
earlier versions, while a runner newer than its server finishes its turns but shows nothing live.

Once a Stop is recorded on the run, or on the turn a child stops with, its session serves only its
end: `renewLease` answers `cancelled` without extending the lease, the reads between a model step
and the end still answer (held calls, the children's state), so the runner keeps what it wrote, and
`finish` records the end. Anything else answers an aborted call (499). Every answer carries
`x-sixb-agent-run-stopped`, which the runner reads as the Stop. Nothing more runs, writes or bills,
and a runner that ignores the Stop loses its lease to the sweep.

Once a run ended, its runner token reaches nothing, so `finish` over HTTP also announces the end live: its
answer, then the run's end, from the server that recorded them.

The server pins a runner's messages to its run's thread and drops any author they name, and caps
the lease a runner asks for. `authorization()` and `workspace` are not offered: such a runner never
binds the project, and a persistent workspace moves only in the worker, on its run's own thread.

## Outside the session

The worker's loops stay its own: claiming queued turns and nodes, repairing approvals, recovering
model-call records and ending runs whose lease lapsed. A workflow agent step runs only in the cloud, so the
worker runs its project tools itself, through the same `runAgentTool`.
