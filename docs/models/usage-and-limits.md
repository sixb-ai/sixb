# Usage and limits

Sixb records model usage across generation, conversations, AI workflow steps, embeddings, decisions, transcription, reranking, and web search.
View consumption in your app and set monthly limits for your project or specific users and groups.

## View usage

Open **Settings › Usage** from your app's user menu to see what models were called and what
they cost over the last 24 hours, 7, 30 or 90 days. **Spend** shows:

| Part | What it shows |
| --- | --- |
| Summary | Spend and its change from the period before, tokens and how much was read from cache, model calls, conversations and runs, and the project's monthly cost limit |
| Chart | Cost, tokens or calls per day, stacked by model |
| Breakdown | Spend by model, source (agent chats, each workflow, actions), person or kind of model, with its change and trend |
| Conversations and runs | Every conversation, workflow run and action run that called a model. Open one for its turns or steps, then a call to see how it was priced |

Days, weeks and hours follow the browser you read the page in, so the last bar is your today and a
picked day is one of your days. Limits are the exception: they reset on UTC calendar months.

Clicking a day, a model or a breakdown row filters the whole page to it. The filters are kept
in the address, so a filtered page can be shared. A conversation's title and turns show only to
people who can open it; everyone who can see usage sees its totals.

Seeing usage requires `can.observe(agent.usage)` in a [role](../auth/authorization.md); adding
and changing limits on the **Limits** tab requires `can.manage(agent.usage)`.

Usage and cost depend on what the provider reports and the available pricing. Missing values
remain unknown rather than being counted as zero.

When a call is interrupted, its connection dropped, its provider overloaded or failing mid-answer, or
its stream cut short, Sixb makes it again as a new call, up to four times within 15 seconds. A call
interrupted while it streamed stays in usage with its usage unknown, since the provider may have
billed it.

Every call is recorded before its answer is returned. When storage cannot record it after a few
quick retries, the call fails, and the agent run or request that made it fails with it.

## Set a monthly limit

In **Settings › Usage › Limits**, choose **Add limit**:

1. Choose the project, user, service account, or group the limit applies to.
2. Select **Cost** or **Tokens** and enter the monthly amount.
3. Choose **Add limit** to save it.

Limits reset at the start of each UTC calendar month. Editing a limit does not reset consumption.
Every applicable limit must allow a call before it starts. Once a limit is reached, further calls
are blocked.

Token limits count calls billed by tokens: generation, embeddings, and decisions. Transcription,
reranking, web search, image and video generation, and speech are billed by audio duration, search,
image, second of video, or character, so only cost limits apply to them.

A call can end without Sixb knowing what it cost or how many tokens it used, as when it fails
mid-answer or someone stops it. It does not block the calls after it, and the limit shows that it
includes such calls:

| The call ran | It counts as |
| --- | --- |
| Under the limit, and it began to answer | Its input, and about what Sixb saw it write |
| Under the limit, without a reply | The estimate Sixb reserved for it |
| Before the limit was added, or while it was off | Zero |

Before an answer starts, Sixb reserves its input and 4,096 output tokens, or its `maxOutputTokens`
when lower. Once it ends, only what it used counts. Reasoning a provider keeps hidden is not seen, so
an answer stopped after such reasoning may have cost more than it counts as.

A request that carries a file, such as an image attached to a chat, has no estimate: while a cost or
token limit applies, the call is blocked.

Limits control whether calls can start. They are not hard caps on a provider's bill, because a
call's actual usage can exceed its estimate. Use
[`maxOutputTokens`](./configuration.md#model-and-response-controls) to bound the output of an individual call.

Through the Vercel AI Gateway, a call is estimated at its model's catalog price, whatever provider
options it sets, then counted at what the Gateway billed: a service tier, a thinking budget or a
provider tool such as web search shows up there. With fallback models (`gateway.models`), the
estimate is the dearest of them, and a fallback the catalog does not price blocks the call while a
cost limit applies.

## Embeddings

[Vector indexing and semantic search](../objects/querying.md#search-by-meaning) use the same
usage accounting and limits. A completed model call can count toward usage even if its result
cannot be saved, and a call the provider refuses, such as over its rate limit, counts as none.
Calling a provider's `embed()` method directly bypasses these controls.

Automatic projection indexing uses the project's budget. If the budget is exhausted, embedding
generation waits while projections continue updating objects.

So does indexing conversations for the agent to
[find earlier ones](./overview.md#it-finds-earlier-conversations): it counts toward no one's own
usage or limit, and waits while the project's budget is exhausted.

## Audio transcription

Calls to `sixb.models.audio.transcribe()` appear in **AI usage** with their cost and audio duration,
when available.

Under a cost limit, an Azure AI Foundry transcription reserves a price from the file's size, high
enough for any ordinary recording, then counts what the call cost. Vercel Gateway transcription is
blocked, because Sixb cannot estimate its cost before the call.

## Image and speech generation

Calls to `sixb.models.image.generate()` and `sixb.models.audio.speak()` appear in **AI usage** with
their cost.

A cost limit lets a call start only when Sixb can estimate its cost first:

| Model priced | Under a cost limit |
| --- | --- |
| Per image (most image models, Gemini image models) | Runs. Sixb reserves the price of every image requested. |
| Per character (most speech models) | Runs. Sixb reserves the price of the text. |
| By tokens, GPT Image 1, 1 mini, 1.5 and 2 on Azure AI Foundry | Runs. Sixb reserves the most tokens an image of the requested size and quality takes, or of the dearest when the request leaves them to the model. |
| By tokens, other models (GPT Image through the Vercel AI Gateway, Gemini speech, Azure AI Foundry's gpt-4o-mini-tts) | Blocked: the output's size is unknown before the call. |

A call with reference images is also blocked under a cost limit when its model is priced by
tokens. A model whose provider has no published price can only run without a cost limit.

A call its provider refuses, such as over its rate limit, counts as no cost. Any call that fails
without a reply, or is cancelled before one, may have been billed: its cost is unknown, and it counts
toward a limit as its estimate.

## Video generation

A video generation appears in **AI usage** once it ends, with its cost.
Its budget is reserved when it starts: the price per second of the requested resolution, or of
the dearest one when the request names none, times the requested length, or the model's longest.

| Model priced | Under a cost limit |
| --- | --- |
| Per second, by resolution and sound (Veo, Wan, Grok Imagine, Seedance 1.0, MiniMax) | Runs. |
| By tokens or by quality mode (Seedance 2.x, Kling, HeyGen) | Blocked: Sixb cannot match the price before the call. |

A generation that fails is recorded with what the provider billed for it, usually nothing. Sixb
follows every generation itself until it ends, whether anyone asks for it again or not; one still
running after an hour is failed, and its reservation counts as spent until the month ends, since
whether the provider billed it is unknown.

## Reranking

Queries using `.rerank()` add one accounted model call for their candidates. Direct provider
`rerank()` calls bypass Sixb's usage and limit controls.

Gateway rerankers report a cost without token usage. Azure AI Foundry's Rerank v5 is priced by
input tokens, and Rerank v4.0, billed per search, has no price Sixb can apply. Reranking counts
toward cost limits only; a model without pricing cannot run while a cost limit applies.

## Web search

Each search is one accounted call, shown as **Web search** in **AI usage** with the cost its
provider reports. Under a cost limit, a search runs only when its model can price it beforehand,
usually by the number of results asked for; otherwise it is blocked.
A search that fails before its provider replies still counts its reserved amount toward cost
limits, since it may have been billed.

## Permissions

Grant access to view usage and manage limits through a [role](../auth/authorization.md):

File: `security/roles/ai-usage-operators.ts`

```ts
import { agent, can, defineRole } from "@sixb/core"
import { financeAdmins } from "../groups/finance-admins"

export const aiUsageOperators = defineRole("ai-usage.operators", {
  grantedTo: [financeAdmins],
  grants: [can.observe(agent.usage), can.manage(agent.usage)],
})
```

`can.observe(agent.usage)` allows viewing usage and limits. `can.manage(agent.usage)` allows
creating and changing limits. Permission to use the agent does not include either grant.
