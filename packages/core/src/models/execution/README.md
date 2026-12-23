# Model execution accounting

Internal execution and accounting shared by language, embedding, decision, reranking, web search, image, video and speech calls. Application usage is
documented in [Usage and limits](../../../../../docs/models/usage-and-limits.md).

## Execution boundary

`ModelExecutionSession` binds one execution attempt and cancellation signal. Its lazy recorder
uses the durable execution's requester-group snapshot, so redelivery cannot change attribution.
Language execution and the scoped embedding catalog share that recorder and its failure state.
Object authorization happens before embedding inference; wrapping a catalog does not grant access.

## Language flow

```text
recorder.wrapModel(model).stream(request)
  → admit the call: reserve capacity before the provider sees it
  → provider stream, handed on event by event (reportModelCalls, ../language-call.ts)
  → at its finish: record usage and valuation, then pass the finish on
  → cancelled, failed or unfinished: record it with its usage unknown
  → refused before it answers (a 4xx, failed-call.ts): record it as costing nothing
  → output never counted, or its cost never known: count it toward its limits as its input and what
    it wrote, not as its reservation
```

The model records each call itself, whoever reads its stream: the Agent's loop, direct generation,
or a server that streams it to a remote runner. A call whose record cannot be written fails before
its reader sees it finish.

Bindings retry an HTTP refusal (429, 5xx) inside the call: nothing was billed, so it stays one
call. An interrupted call is ambiguous: a dropped connection, or a response its provider broke off
(an overloaded or server error event, a stream closed before its end, which the protocols mark
`interrupted`). The model loop (`../../agents/model-loop.ts`) makes it again as a new call,
admitted and recorded on its own. What the lost call cost stays unknown: a call lost before it
answered keeps its reservation, and one that had started streaming is recorded with its usage unknown.

## Embedding flow

```text
Authorized index / text search
  → Scoped embedding model
  → Resolve model and pricing; verify identity and dimensions
  → Reserve capacity atomically
  → Call provider once
  → Record usage, valuation, and reconcile reservation
  → Check cancellation; return for vector validation and object write
```

`embedding.ts` snapshots inputs and combines caller, execution, and 30-second cancellation
signals. Providers must propagate the signal to their transport; cancellation is cooperative.
Input reservation uses UTF-8 bytes divided by four, rounded up per text. Output allowance and
actual output tokens are zero. Missing input usage remains unknown.

An optional provider `resolve()` pins pricing before admission. The response can include `usage`,
`providerIds`, `responseModelId`, `reportedCost`, and `route`. Provider charges take precedence;
the local estimate is retained separately. `EmbeddingModelResponseError` preserves this evidence
when a provider rejects an invalid response.

Accounting precedes cancellation propagation, vector validation, and the optimistic object write:
a rejected result or stale write does not erase a billable call. A provider's 4xx refusal, such as
a 429, did no work and is recorded with zero usage, so it releases its reservation. Other
provider failures, a 5xx among them, are ambiguous: a gateway can answer one after its upstream
billed. They retain unknown input usage and unresolved capacity.
Inference is never retried here.

## Failures and boundaries

`AiModelCallRecorder` retries the atomic accounting write for about a minute, from 50 ms up to
20 s apart, and not at all when the error is one a retry cannot fix (`isPermanentAccountingError`):
the provider already billed the call, so a database that fails over or restarts meanwhile does not
lose it from usage and costs. A call it still cannot record fails with `ModelUsageRecordingError`,
and its failure state prevents further billable calls in the session. Inference is never retried here; see
[usage accounting](../../../../agent-worker/docs/usage-accounting.md).

An Agent run binds its own recorder to its SDK, so calls from its tools share the run's admission,
failure state and cancellation. A request with the run's token is served by the server,
not by the run's worker: it gets its own recorder on the run's execution and current attempt, and
only its own request cancels it. Direct provider calls bypass this session. Webhook handlers have no
bound model execution attempt; they must dispatch an action for accounted calls. A process crash
before accounting is captured can still leave provider billing outside the ledger.

## Reranking flow

`reranking.ts` binds the registered catalog to the same session. Object queries resolve only that
catalog, after semantic authorization and before query embedding. The query executor retrieves
authorized vector candidates first and sends only profile source text; inference holds no storage
transaction. Outer limits and property selection apply after ranking.

Admission estimates the UTF-8 bytes of each query/document pair divided by four, rounded up, with
zero output allowance. Actual provider meters are preserved. This is a heuristic, not a tokenizer or provider context guarantee. Calls have
the shared 30-second cancellation bound, with no inference retry. Accounting precedes cancellation
and ranking validation. A complete permutation with finite scores is required; ties preserve the
candidate order. `RerankingModelResponseError` carries metadata from malformed billable responses.

Provider charges remain distinct from token usage: absent tokens stay unknown. Token limits
neither admit nor count reranking, web search, transcription, image, video or speech calls (`aiLimitMeterApplies` in
the limit storage helpers), so their unmetered records cannot make a token meter unavailable. Reported
costs reconcile monetary reservations; missing tariffs fail admission under cost limits. Recovery
remains the existing accounting-only replay.

## Web search flow

`web-search.ts` binds the catalog to a session the way `reranking.ts` does; an Agent run can bind
it to its own recorder, since it needs only a signal and accounting. The catalog's default is
`models.webSearch[0]`, else the default language binding's `webSearch`, else the first language
binding's.

The request is snapshotted, `maxResults` clamped to 1–10, and the call bounded at 30 seconds with
no retry. Admission reserves the binding's `estimateReservation({ maxResults })`; without one, cost
limits refuse the search. No rate card prices a search, so its cost is what the provider reports.
The call is recorded before its hits are checked: a malformed reply, or a
`WebSearchModelResponseError` carrying its metadata, is still accounted. Results must be a list of
hits with a title and a snippet; a hit without an http(s) URL is dropped, not the reply. Sixb cuts
snippets to 300 characters and keeps only dates that parse.

A search that fails without a reply is recorded by `failedCallMetadata` (`failed-call.ts`), as every
other call is: a provider's 4xx refusal as nothing used, any other failure unpriced, so that its
reservation is kept as unknown. A language call that fails so otherwise keeps its reservation too, but
is not recorded.

## Decision flow

Decision evaluation in `../decision/runtime.ts` uses the same session and recorder. It snapshots JSON input/questions
before yielding, runs the binding the caller passes or the catalog default, checks primitive capabilities,
admits one call, invokes the provider, and records usage before validating or returning answers.
The original question snapshot defines valid answer keys, labels and score levels.

Input reservation uses serialized UTF-8 bytes divided by four; output reserves the shared
4,096-token estimate. Neither is a tokenizer or a provider-enforced ceiling. Decision providers
must preserve their actual output-token meters even when their output price is zero.

`DecisionModelResponseError` carries accounting metadata when protocol translation fails after
a billable response. Other errors are recorded as a search's are.

## Image flow

Image generation in `../image/runtime.ts` snapshots the request, runs the binding the caller passes
or the catalog default, and checks it against the definition's sizes, counts and reference-image
limits before reading any file. Reference images are read with the same size and digest checks as transcription
audio (`../input-file.ts`).

Admission reserves the binding's `estimateReservation`, keyed by the request's size, quality and
style; without one, cost limits refuse the call. The call is recorded before its images are
validated or written: `outputImages` is the number the provider actually returned, whatever its
own usage says, and the same dimensions select the rate-card variant. Generated images are written
to blob storage only after accounting, so a cancelled call is billed but stores nothing. Once
written, they are recorded against the call ID (`aiUsage.recordModelCallFiles`), which is how a
caller outside the process reads them back; the execution that made the call decides who may.

## Speech flow

Speech generation in `../audio/speech.ts` follows the image flow. A request without a voice takes
the binding's `defaultVoice`, and voice, format, length and instructions are checked against the
definition before admission. Sixb never transcodes: a reply in a format other than the one requested
is an invalid response, recorded but not stored.

Characters and voice tiers are provider rules, so the binding owns both: `estimateReservation`
receives the text and voice and counts characters itself, providers report `inputCharacters` in
usage, and `pricingDimensions` in the reply names the tier the provider billed, which selects the
rate-card variant.

## Video flow

A video takes minutes, longer than any request, so `../video/runtime.ts` splits the call across
requests:

```text
start(): admit the call, reserve its budget → keep the operation, queue its check
         → provider start(callId) → keep the provider's handle
get():   provider status(operation) → pending: answer as is
                                    → ended: record it as the attempt that admitted it,
                                      store the videos, settle the operation
```

`start` admits the call like an image, then keeps it in `aiUsage.createModelCallOperation`, with
the execution attempt that admitted it and whether that reserved budget, and queues its check,
all before the provider sees it: a job the provider may bill always has a record, and a check
that settles it. Only then does it ask the provider to start the job, and keep the handle it
returns, with the price variant the provider bills the job at, through `startModelCallOperation`.
The call ID is the provider's idempotency key, so a retried start never bills a second job. A
start that fails, queueing its check included, settles the operation as failed. As for a language
call, one its provider refused is recorded as costing nothing, and any other keeps its reservation
unknown. A process that stops between the provider's start and keeping its handle leaves an operation
with no handle, which its check settles at the ceiling, its reservation unknown.

Any later `get`, from the same request or another process, looks at the job once. The look that
sees it end records the call through `accountingFor` the starting execution and `resumeCall`, so the
ledger row and the reservation it reconciles are that attempt's, then writes the videos to blob
storage, records them against the call ID, and settles the operation with its usage and cost.
Settling is first-wins: two looks that see the end at once record the same ledger identity, keep
the first files, and both answer with the first settlement. A look that fails to ask, such as a
network error, leaves the job pending. `generate` is `start`, then `get` every five seconds.

No client has to come back. The `agent.model-call.check` job `start` puts, keyed by the call, looks
at the job with the same code (`../video/check.ts`) in the orchestrator, then asks for the next
look, a quarter of the generation's age later, between one and five minutes. Since the handle and
the check both live in storage, a process that stops between start and end loses nothing: whichever
orchestrator claims the check finishes it. A check that cannot ask is asked for again with backoff,
twenty times in a row at most: about seventy minutes, past the ceiling below, after which a check
that still fails stops, and the next `get` settles it.

A generation is checked with the catalog entry its model has in `models.video`, so `start` takes
only a listed model. Past `VIDEO_GENERATION_CEILING_MS`, one hour, a look settles a generation
still running, or one it cannot ask about, as failed. The Gateway gives up on a provider's task
after ten minutes and providers time their own out sooner, so an hour is far past any job that
will still finish. Whether the provider billed it is unknown, so its reservation becomes unknown,
as for a language call that never finished, rather than recorded as free.

A generation the ledger already records is different: the look that sees it end keeps its result
on the operation (`recordModelCallOperationResult`) before storing the videos. If they cannot be
stored by the ceiling, it settles as failed with that usage and cost, its budget reconciled, and
the check stops. One whose result could not be kept settles as failed too: the limits store
refuses to mark its reconciled reservation unknown, and the ledger keeps what the provider billed.

Usage is `outputVideoMs`: what the provider reports, else the requested length times the clips
returned, which is what providers bill. The job's price variant, such as `{ resolution: "720p",
audio: "audio" }`, comes from the binding at start, since the binding knows how its catalog names
tiers.

