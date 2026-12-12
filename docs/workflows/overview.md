# Workflows

A workflow runs a sequence of steps, passing data from one step to the next. Combine code, AI
tasks, and actions into a process that Sixb runs and tracks.

## Define a workflow

Export a workflow from `workflows/`. Sixb discovers it automatically. Define steps with
`defineWorkflowStep()`, then add them to a workflow with `.then()`.

A step declares its input, output, and the code to run. This step reads an invoice and prepares a
reminder:

File: `workflows/invoice-reminder.ts`

```ts
import { defineWorkflow, defineWorkflowStep, ref } from "@sixb/core"
import { Invoice } from "../ontology/invoice"

export const prepareReminder = defineWorkflowStep("prepare-reminder")
  .input({ invoice: ref(Invoice) })
  .output({ invoice: ref(Invoice), message: "string" })
  .run(async ({ input, sixb }) => {
    const invoice = await sixb.objects(Invoice).get(input.invoice.primaryId)
    if (!invoice) throw new Error("Invoice not found.")

    return {
      invoice: input.invoice,
      message: `Please arrange payment for invoice ${invoice.properties.number}.`,
    }
  })

export const invoiceReminder = defineWorkflow("invoice-reminder")
  .input({ invoice: ref(Invoice) })
  .then(prepareReminder)
```

`ref(Invoice)` declares an invoice reference containing `objectTypeId` and `primaryId`.
The step's `sixb` context gives you access to objects, connectors, and other framework APIs.

Steps run in order. Sixb validates their inputs and outputs. A step that throws tries again, up to
3 attempts, and a step that still fails stops the run: see [Retries](runs.md#retries).

## Pass data between steps

The first step receives the workflow's input. Each following `.then(step)` receives the fields it
declares from the previous step's output; any others are left out, and a missing one fails the run.

To change that input, pass a mapper as the second argument to `.then()`. It receives the original
workflow `input` and earlier outputs in `steps`. Step IDs become camelCase keys:
`prepare-reminder` becomes `steps.prepareReminder`. A mapper returns exactly the step's input: a
field the step does not declare fails the run.

## Run an action

Add an [action](../actions/overview.md) with `.then(action, mapper)`. The mapper returns the action's
`subject` and `params`. The workflow runs the action and continues once it succeeds; a failed action
stops the run.

For a project action named `sendReminder` that accepts a `message` parameter, extend the workflow
above like this:

```ts
import { sendReminder } from "../actions/send-reminder"

export const invoiceReminder = defineWorkflow("invoice-reminder")
  .input({ invoice: ref(Invoice) })
  .then(prepareReminder)
  .then(sendReminder, ({ input, steps }) => ({
    subject: input.invoice,
    params: { message: steps.prepareReminder.message },
  }))
```

For a global action, return only `params`.

On a [branch](../deployment/branches.md), the action's writeback is
[simulated](../actions/overview.md#test-on-a-branch). To try other replies, decide them by step key
when you request the run:

```ts
await sixb.workflows.request(invoiceReminder, {
  input: { invoice },
  simulate: {
    sendReminder: { fail: "Mailbox full" }, // or { writeback: { … } }, or false to run it for real
  },
})
```

```bash
sixb workflows start invoice-reminder --file input.json --fail sendReminder="Mailbox full"
```

- A child workflow's steps nest under its own step's key: `{ escalate: { notifyOwner: { fail: "…" } } }`,
  or `--fail escalate.notifyOwner="…"`.
- Steps you leave out use their action's `.simulate()`. The keys and replies are typed by the
  workflow, and the decision applies on every retry of the run.
- It is part of the request: the same `runId` with another decision is refused, and the run joins
  no [queued run](concurrency.md).
- `false` calls a step's writeback [for real](../actions/overview.md#test-on-a-branch)
  (`--no-simulate sendReminder`).
- Production refuses any other decision with
  [`action.simulated_in_production`](../errors/overview.md#error-catalog).

## Add an AI task

Use `defineAgentStep()` when a task needs an AI model to work with tools. Declare the input and
expected output, then provide instructions and a prompt:

```ts
import { defineAgentStep, ref } from "@sixb/core"
import { Invoice } from "../ontology/invoice"
import { finance } from "../security/groups/finance"

export const draftReminder = defineAgentStep("draft-reminder", {
  instructions: "Read the invoice and draft a reminder. Do not send it.",
  groups: [finance],
})
  .input({ invoice: ref(Invoice) })
  .output({ message: "string" })
  .prompt(({ input }) => `Draft a reminder for invoice '${input.invoice.primaryId}'.`)
```

Add it with `.then(draftReminder)`, just like a regular step. The workflow waits for its validated
output before continuing.

The task uses your [default language model](../models/configuration.md#language-models) and built-in sandbox
tools. Pass `model` to run another one, listed in `models.language` or not, or a
[tier](../models/configuration.md#tiers) such as `model: "light"`. `groups` controls its
access to project data; grant the example's `finance` group permission to read invoices. Without
groups, it has no project grants. Actions the task requests keep the
workflow run's requester, if any (a scheduled or event-triggered run has none), while its access
stays its `groups`. To add custom tools, select them with `tools: [...]` and register them in
`createSixb({ tools })`. To give it
[skills](../models/tools-and-authorization.md#add-a-skill), list their names in
`skills: ["invoice-review"]`. A task receives no tools and no skills unless it selects them.
A task that has not answered after 500 model calls fails with `agent.step_limit_reached`; set
`maxSteps` to change that limit.

For a single model call that does not need tools, use an ordinary step with
[`sixb.models.language.generate()`](../models/configuration.md#generate-a-response).

## Work in a repository

Give an AI task its own `sandbox` to work in a checkout of a repository, for example to fix a bug
and open a pull request. Pass a [sandbox factory](../sandboxes/overview.md) with a static recipe:

File: `lib/app-repo.ts`

```ts
import { githubApp } from "@sixb/connector-github/sandbox"
import { VercelSandboxFactory } from "@sixb/sandboxes-vercel"

export const appRepo = new VercelSandboxFactory({
  image: "sixb-agent:<version>",
  sessionTimeoutMs: 15 * 60_000,
  source: { type: "git", url: "https://github.com/acme/app.git", access: "write" },
  setup: ["bun install"],
  network: { mode: "restricted", allow: [{ name: "npm", origin: "https://registry.npmjs.org" }] },
  auth: githubApp({
    appId: process.env.GITHUB_APP_ID!,
    privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
  }),
})
```

Vercel's default runtime has neither `gh` nor `bun`, so the factory boots the Sixb agent image,
which has both: push it to your Vercel project as shown in
[Use with a sandbox provider](https://github.com/sixb-ai/sixb/tree/main/sandboxes/agent-image#use-with-a-sandbox-provider)
(Vercel). The task has no time limit, so set `sessionTimeoutMs` to cover the longest task you
expect: Vercel's default session lasts 5 minutes.

File: `workflows/incident-to-pr.ts`

```ts
import { defineAgentStep, ref } from "@sixb/core"
import { appRepo } from "../lib/app-repo"
import { Incident } from "../ontology/incident"
import { engineering } from "../security/groups/engineering"

export const fixIncident = defineAgentStep("fix-incident", {
  instructions:
    "Fix the bug and add a test. Push to the branch named in the request, then open a pull request from it unless one is already open.",
  groups: [engineering],
  sandbox: appRepo,
})
  .input({ incident: ref(Incident) })
  .output({ pullRequestUrl: "string", summary: "string" })
  .prompt(
    ({ input }) =>
      `Fix incident ${input.incident.primaryId} on branch fix/incident-${input.incident.primaryId}.`
  )
```

Each run gets a fresh sandbox: Sixb clones the repository, runs `setup`, and destroys the sandbox
when the run ends, including after a failure or a cancellation. Nothing carries over between runs,
so setup runs every time, inside the sandbox's session.

If a worker stops mid-task, the task runs again in a fresh checkout. Write instructions that are
safe to repeat, as above: a branch name derived from the input, and a check for an existing pull
request. Protect the default branch, since write access covers every branch.

The sandbox always reaches the Sixb API, the repository and the origins `auth` issues
credentials for; without `network`, nothing else. A `restricted` network lists what the project
adds, here the registry `bun install` downloads from.

With `access: "write"`, the task can push branches and open pull requests with `git` and `gh`.
`githubApp` keeps the credentials outside the sandbox and revokes them when the run ends; after a
worker crash, they stay valid until they expire, within an hour. An authenticated repository
needs a provider that injects credentials outside the sandbox, such as Vercel. The recipe must be
static: factories with `params` or `resolve` are not supported here.

Vercel sandboxes run remotely and call your Sixb API at its
[public origin](../deployment/overview.md#configure-public-origins), so it must be an HTTPS
address reachable from the internet. In local development, expose the API through a tunnel and
set `SIXB_API_PUBLIC_ORIGIN` to the tunnel's URL.

`createSixb({ sandboxes })` is still required for tasks without `sandbox` and for conversations.

## Start a workflow

Run a workflow from its page in your app's [Console](../apps/overview.md#console), such as
`/console/workflows/review-deal`, or request it from your own pages with the
[Client SDK](../client/typed-queries.md#react-hooks). Use `requestWorkflowRunMutation()` from
`@sixb/client/hooks` to submit its input from a React component.

From server code, such as a step that starts a run per thread, call `sixb.workflows.request`. Name
the run after its work so that the same work requested twice runs once:

```ts
const { created } = await sixb.workflows.request(classifyThread, {
  runId: `classify-thread-${thread.id}`,
  input: { threadId: thread.id },
})
```

- A request whose `runId` already exists returns that run with `created: false`, and queues nothing.
- The same `runId` with a different input is refused.
- Requests can be sent many at once; none of them needs retrying.

To start automatically, attach a [schedule](../schedules/overview.md) with `.when()` before the first
step. For an event schedule, map the event into the workflow's input. Using the `highValueInvoice`
schedule from the [Schedules guide](../schedules/overview.md#run-on-an-event):

```ts
import { highValueInvoice } from "../schedules/invoices"

export const invoiceReminder = defineWorkflow("invoice-reminder")
  .input({ invoice: ref(Invoice) })
  .when(highValueInvoice, ({ event }) => ({
    invoice: { objectTypeId: Invoice.id, primaryId: event.object.primaryId },
  }))
  .then(prepareReminder)
  .then(sendReminder, ({ input, steps }) => ({
    subject: input.invoice,
    params: { message: steps.prepareReminder.message },
  }))
```

Cron schedules do not supply input, so workflows attached to them must declare `.input({})`.

To run a step only for some inputs, or end a run early, see [Conditions](conditions.md). See
[How runs behave](runs.md) for run IDs, retries, time limits, sleeps, waits and cancellation, and
[One run at a time per key](concurrency.md) to keep runs of one thread from overlapping. To run
another workflow, once or per item, see [Run another workflow](children.md).

## Change a workflow while runs wait

A run waiting on an AI task, a sleep or a step's next attempt resumes on the code you deploy next,
not the code it started on. Before it goes on, it checks that nothing it already did has moved:

| Change to a node the run already started | The run |
|---|---|
| None to its position, kind, id or key | Resumes |
| An enum value added to what it returned | Resumes: what it stored still fits |
| Moved, removed, renamed, or replaced by another node | Fails |
| A field added to or removed from its output, or a value it returned no longer allowed | Fails |
| The same change to the input of a step waiting for its next attempt | Fails |

Nodes the run hasn't reached yet can change freely: add, remove or reorder them. A change to an
action's code, or to an AI task's instructions, never stops a run.

A run that can't resume ends `failed` with the code `workflow.definition_changed`, and its message
names the node, such as `Node 2, agent 'draft-reminder', is now step 'check-amount'.`
Request it again, under a new run id, to start over on the new version.

During a deploy, a worker leaves some runs to another one instead of ending them:

- A run of a workflow it doesn't define, one you removed or one an older worker doesn't know yet,
  goes back to the queue until a worker that defines it takes it.
- A run a newer release ran last goes back to the queue for that release, for 30 minutes after a
  worker of the newer release last started, so a release deployed again after a rollback gets its
  30 minutes again. Past that, the older code is a rollback, and the run fails as above.

A run left this way still cancels with `POST /api/workflow-runs/:runId/cancel`. One waiting to start,
or due to resume, that no worker takes up ends `cancelled` after a week.
