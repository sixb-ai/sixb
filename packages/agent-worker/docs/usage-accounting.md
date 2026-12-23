# Usage accounting

For contributors working on Sixb internals. Application setup and usage are documented in the
[public documentation](../../../docs/README.md).

## Analytics and reporting

The overview's `usage` sums reported counts; missing meters stay unknown and reported zeroes stay zero.
Its `totalTokens` sums available input and output counts, including one-sided reports.
The app's AI usage page labels partial sums using `usageCoverage`: calls reporting both input and output for totals,
and per-meter counts for individual insights. Ratios require complete reporting for both meters.
Single-call usage and limit enforcement retain their strict completeness checks.

## Enforcement

Before a provider request, Sixb estimates input tokens plus its conservative output allowance and
atomically reserves every applicable token and cost bucket. Concurrent workers cannot knowingly
reserve the same remaining capacity twice.

After the provider returns, immutable usage and valuation records are written and the reservation is
reconciled in the same storage transaction. A call that transaction cannot record fails, and with it
the run or request that made it. Period totals are initialized from the immutable ledger once,
then maintained transactionally; routine admission does not rescan month-to-date records.

A call whose cost or tokens stay unknown never stops the calls after it. Reconciling it moves its
estimate from `reserved` to `unknown`, which counts as spent, and marks the period's
`accountingStatus` as `unavailable`: its total includes calls that could not be measured. A call
that ran before the period had a limit reserved nothing, so it counts as zero.

A language call reserves at most 4,096 output tokens (`reservedOutputTokens`), though an agent allows
its answer all its model can write: a small limit still lets it start, and one call holds little from
the others. A longer answer counts in full once it ends.

An answer stopped or cut off mid-stream, or whose provider reports no token counts, is priced again
as it ends, and reconciling counts that estimate instead of the reservation. So is one whose tokens
are counted but whose cost no price tells, at the model's highest rates. When tokens are not counted:

- **Output:** the text, reasoning and tool input `LanguageModelCallMeter` saw it stream, at four UTF-8
  bytes a token. That misses hidden reasoning, and tool input from Chat Completions models, which
  reaches Sixb only once complete.
- **Input:** what the provider counted, cache reads apart, when it says so as it starts answering, as
  the Messages API does (`inputUsage`). Otherwise, the reservation's own estimate, at the model's
  highest input rate.

The call's recorded usage stays unknown.

Sixb fails closed when an enabled meter cannot be evaluated safely:

- unknown model identity or unsupported pricing dimensions block a cost-limited call;
- unavailable limit storage prevents Agent workers from starting;
- a provider attempt that may have been billed without usable actuals becomes `unknown` and retains
  capacity.

Cost admission uses `model.costEstimator.estimateReservation`. The Anthropic and Vercel Gateway
integrations reserve using their existing rate cards, including cache-write rates and pricing tiers.
Ordinary Anthropic calls need no separate cache-TTL accounting option; both five-minute and one-hour
cache rates are supported. Custom models without a reservation estimator can use token limits,
but cost-limited calls fail closed until a safe estimate is available.

Denied calls use `ai.usage_limit_exceeded`; unsafe evaluation uses
`ai.usage_limit_unavailable`. Direct HTTP requests return 429, and exhausted responses include
`Retry-After` based on the earliest applicable reset.

See [model execution accounting](../../core/src/models/execution/README.md) for the producer flow.
