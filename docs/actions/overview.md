# Actions

An action is a typed command that changes your domain model or calls an external system. Define
its inputs and behavior, then run it from your app, an agent, or a workflow.

## Define an action

Export an action from `actions/`. Sixb discovers it automatically. Use `.on()` to bind it to an
object type, `.params()` to declare its inputs, and `.edits()` to change objects.

File: `actions/mark-paid.ts`

```ts
import { defineAction } from "@sixb/core"
import { Invoice } from "../ontology/invoice"

export const markPaid = defineAction("markPaid")
  .on(Invoice)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Invoice).byId(subject.primaryId).update({ status: "paid" })
  })
```

`subject.primaryId` identifies the invoice the action runs on. Edits are saved together when the
handler succeeds. Keep `.params({})` when there are no inputs.

For a global action, omit `.on(...)`. Use one for a command that creates an object or works across
several objects without a single target.

## Parameters

Use `param()` for required inputs and wrap it in `optional()` for optional inputs. Both come from
`@sixb/core`. For example, extend the invoice action to accept a payment method and an optional note:

```ts
.params({
  paymentMethod: param("string"),
  note: optional(param("string", { nullable: true })),
})
```

Handlers receive validated, typed values through `params`. Use `params.paymentMethod` in the
handler and pass `{ paymentMethod: "card" }` when requesting this version of the action.

`optional()` allows an input to be omitted. `{ nullable: true }` allows an explicit `null` value.
Your handler decides how each affects the edit, such as leaving a note unchanged or clearing it.

Use `ref()` from `@sixb/core` for an object-reference input:

```ts
.params({
  customer: param(ref(Customer)),
})
```

Callers pass `{ objectTypeId: "Customer", primaryId: "cus-1" }` for `customer`. In a handler,
read its ID from `params.customer.primaryId` or pass the reference to a link edit.

A signed-in user or a service account can only pass an object it could read itself, as for the
subject: Sixb answers `403` when the caller cannot view its type. Where a
[condition](../auth/authorization.md#grant-only-some-objects) hides the object from the caller,
Sixb answers `404`, as for a missing one.

Use `ref.user()` for an input that names a project member:

```ts
.params({
  assignee: param(ref.user()),
})
```

Callers pass `{ type: "user", id: "usr_1" }`. Sixb rejects the request when the user does not exist
or is suspended. Store the value in a [user reference property](../ontology/properties.md#reference-a-user)
or compare it with one. In the app, the action form lets you pick the member by name when you can
read the [member directory](../auth/members.md#read-the-member-directory), and asks for the user ID
otherwise. `ref.group()` does the same for a [group](../ontology/properties.md#reference-a-group), and
`{ type: "array", items: ref.group() }` for several.

Use `ref.artifact()` for an input that names an artifact. Callers pass
`{ type: "artifact", id: "art_k3m9q2x7tp" }`, and Sixb rejects the request when the caller cannot
change that artifact, as it does when it does not exist. The handler may then store it in an
[artifact property](../ontology/properties.md#reference-an-artifact). In the app, the action form
lists the artifacts the person can change, and takes a pasted link to one.

Other input types use the [property schemas](../ontology/properties.md#choose-a-schema), including
enums and structured values. Date and timestamp inputs arrive in handlers as `Date` values.

## Validate a request

Add `.validate()` after `.params()` to check the request before any external call or edit. For an
object action, `target` contains the current object. Return an error to reject the request:

```ts
.validate(({ target }) => {
  if (target.properties.status === "paid") {
    return { error: "This invoice is already paid." }
  }
})
```

The run fails with `run.error.code` set to `"action.rejected"`, and the caller reads
`"This invoice is already paid."` in `run.error.message`. A rejection is a business outcome, so it is
not reported to [`onError`](../logging/overview.md#report-failures). An error thrown by a handler
fails the run as `action.phase_failed`, without its message: the caller gets
`"Action execution failed."`, and the error goes to `onError`.

Validation checks are read-only. You can attach more than one validator.

A rule that reads other objects first can refuse from `.writeback()` or `.edits()` instead: throw
an `ActionValidationError` from `@sixb/core`. The caller reads its message, as a validator's:

```ts
.edits(async ({ objects, read, subject, params }) => {
  const post = await read.objects(Post).get(subject.primaryId)
  if (post?.properties.edit) {
    throw new ActionValidationError("This post already has an edit.", {
      actionId: "attachEdit",
      subject,
    })
  }
  objects(Post).byId(subject.primaryId).update({ edit: params.edit })
})
```

## Know who requested the run

Every handler receives `user`, the person the run happens for, or `null` when no person requested
it. For example, let only a ticket's assignee, its team or a manager close it:

```ts
import { defineAction } from "@sixb/core"
import { Ticket } from "../ontology/ticket"
import { managers } from "../security/groups/managers"

export const closeTicket = defineAction("closeTicket")
  .on(Ticket)
  .params({})
  .validate(({ target, user }) => {
    const { assignee, team } = target.properties
    if (user?.is(assignee) || user?.inGroup(team) || user?.inGroup(managers)) return

    return { error: "Only the ticket's assignee, its team or a manager can close it." }
  })
  .edits(({ objects, subject, user }) => {
    objects(Ticket).byId(subject.primaryId).update({ status: "closed", closedBy: user })
  })
```

| `user` | |
| --- | --- |
| `user.is(assignee)` | Whether they are this [user](../ontology/properties.md#reference-a-user), or one of a list |
| `user.inGroup(managers)` | Whether they are in this [group](../auth/authorization.md#define-a-group), or in one of a list: definitions, or the value of a [`ref.group()`](../ontology/properties.md#reference-a-group) property |
| `user.id`, `user.email`, `user.displayName`, `user.avatarUrl`, `user.groupIds` | Their profile and groups |

- Pass `is` and `inGroup` a property as it is: an empty one matches no one.
- `user` is itself a user reference: store it in a `ref.user()` property, which keeps only its ID.
- When they request the action with an
  [access token](../auth/members.md#service-accounts-and-tokens), they have only the groups the
  token allows. When a workflow they started requests it, or an agent running with its own
  permissions, they have all their groups.

A role's `can.apply` decides who may request the action at all, before the run starts. Use `user`
for the rules that depend on the object. In the app,
[`useCurrentUser()`](../apps/overview.md#know-who-is-signed-in) returns the same object, so one
rule can also decide whether to show the button.

### Recognize a service account

`user` is `null` for a [service account](../auth/members.md#service-accounts-and-tokens). Handlers
also receive `requestedBy`, the principal behind the run: `{ type: "user", id }`,
`{ type: "serviceAccount", id }`, or `undefined`.

| The run was requested by | `user` | `requestedBy` |
| --- | --- | --- |
| A signed-in user, from the app or the API | That user | That user |
| A service account or its token | `null` | That service account |
| A workflow step or the agent | Whoever started the workflow or the agent conversation | The same |
| A schedule, an event, a [shared link](../auth/shared-access.md), or a project without `auth` | `null` | `undefined` |

Both say on whose behalf the run happens, not that this person approved this exact request: when
the agent requests an action, in a conversation or a workflow AI task, it is still the person who
started that conversation or workflow.

## Know where the request came from

Every handler also receives `client`, the browser or program behind the HTTP request that
requested the run: `{ address, userAgent }`. It is there for a signed-in user, a service account
token, and a [shared link](../auth/shared-access.md) alike, so an action can record where a
signature or an approval came from:

```ts
.edits(({ objects, subject, client }) => {
  objects(Signature).create({
    contract: subject.primaryId,
    signedAt: new Date(),
    ipAddress: client?.address,
    userAgent: client?.userAgent,
  })
})
```

`address` is the client's IP address, read from the connection or from the `x-forwarded-for`
entries your [trusted proxies](../deployment/overview.md#run-behind-a-proxy) add; it is `undefined`
when the server could not resolve one. `userAgent` is the request's `User-Agent` header, cut to 512
characters.

`client` is `undefined` when no HTTP request asked for the run directly: a schedule, an event, a
workflow step, the agent, or an action another action requests. Sixb never stores it, in the run or
anywhere else: store what you need yourself, and only what you need.

## Call external systems

Use `.writeback()` before `.edits()` when a change depends on an external call. Return the data
your edit needs; Sixb passes it to the next handler as `writeback`.

This example uses a project [connector](../connectors/overview.md#custom-connectors) whose
`recordPayment()` method accepts an invoice number and idempotency key, and returns a receipt ID:

```ts
import { defineAction } from "@sixb/core"
import { billing } from "../connectors/billing"
import { Invoice } from "../ontology/invoice"

export const recordPayment = defineAction("recordPayment")
  .on(Invoice)
  .params({})
  .writeback(async ({ target, sixb, run }) => {
    const client = await sixb.connector(billing)
    const receipt = await client.recordPayment({
      invoiceNumber: target.properties.number,
      idempotencyKey: run.idempotencyKey,
    })
    return { receiptId: receipt.id }
  })
  // On a branch, which calls no external system: see "Test on a branch".
  .simulate(({ simulated }) => ({ receiptId: simulated.id("rcpt") }))
  .edits(({ objects, subject, writeback }) => {
    objects(Invoice).byId(subject.primaryId).update({
      status: "paid",
      receiptId: writeback.receiptId,
    })
  })
```

To call a service with a person's own account, open their
[personal connection](../connectors/authentication.md#act-with-a-persons-account) instead.

Return JSON-compatible values or no value from `.writeback()`. For example, return an ID or a
string timestamp rather than an SDK client or `Date` instance. An action can use `.writeback()`
without `.edits()` when it only needs to call an external system.

External calls are not part of the local atomic commit, and Sixb cannot undo one that succeeded.
Once `.writeback()` succeeds, the run always goes on to its edits and commit, even past its
[time limit](#request-an-action); an error thrown by `.edits()` still fails the run and leaves the
external change unrecorded. Pass `run.idempotencyKey` to the external API, as above, so that a call
retried after a lost response applies once.

For notifications or other work after saving, add `.effects()` after `.edits()`. Its handler gets
`writeback` and `commit`, which describes the saved changes: of the links that came or went with an
object, `commit.changes.links` has the first 5,000 and `omittedLinks` counts the rest. Effects run after the request returns
the run, which does not wait for them, and only for a run that committed edits. Their outcome is
recorded later in `run.effects`, when the run's `phase` becomes `effects`; an effects error does not
undo the edits or make the committed action fail. If the process stops, or their outcome cannot be
recorded, a succeeded run may never get `run.effects`, so do not wait for it indefinitely. Pass
`run.idempotencyKey` to these calls as well.

### Test on a branch

A [branch](../deployment/branches.md) reaches no system outside the project, so it never calls a
writeback. A writeback that returns nothing needs nothing more: the branch answers with no reply,
and the edits run as in production. When the edits read what the writeback returns, add
`.simulate()` right after `.writeback()` to answer in its place: it returns what the writeback
would, and the edits, and everything that reacts to them, run on that reply.

```ts
export const recordPayment = defineAction("recordPayment")
  .on(Invoice)
  .params({})
  .writeback(async ({ target, sixb, run }) => { … }) // returns { receiptId }
  .simulate(({ target, simulated }) => ({
    receiptId: simulated.id("rcpt"),
  }))
  .edits(({ objects, subject, writeback }) => { … })
```

- It gets the writeback's context except `sixb`: `params`, `target`, `run`, `read`. Its reply must
  have the writeback's type.
- `simulated.id("rcpt")` returns an id such as `sim_rcpt_3f9c2a71b04e`, so a simulated id is never
  mistaken for a real one. Each call returns another; a repeated run gets the same ones.
- After a writeback that returns a value, `.edits()` does not compile until `.simulate()` is
  declared. Without `.edits()`, nothing reads the reply, and `.simulate()` is optional.
- In production, `.simulate()` never runs.

The run records its writeback as `{ status: "simulated", source: "declared", result }`, with
`result: null` when there is no `.simulate()`. Its effects are recorded as skipped, as on any branch.

To try another reply, or a failure, decide it when you request the run:

```ts
await sixb.objects(Invoice).requestAction({
  id: "inv-1",
  action: recordPayment,
  params: {},
  simulate: { writeback: { receiptId: "rcpt_declined" } }, // or { fail: "Card declined" }
})
```

```bash
sixb actions request recordPayment --subject inv-1 --writeback '{"receiptId":"rcpt_declined"}'
sixb actions request recordPayment --subject inv-1 --fail "Card declined"
```

- `writeback` is typed as the writeback's reply. A writeback that returns nothing has no reply to
  decide: only `fail`. `fail` fails the run as a failed writeback would: in its writeback phase,
  with no edits.
- It works without `.simulate()` too, and the run records `source: "request"`.
- Production calls the writeback: it refuses `simulate` with
  [`action.simulated_in_production`](../errors/overview.md#error-catalog).

In the Console, a branch's request form and its run page say the writeback is simulated, and the
agent says so too. A writeback on a branch never reaches the real system: try that integration with
`sixb dev` and a test account of that system, before you merge.

### Use an artifact

`sixb.artifacts` in `.writeback()` and `.effects()` reaches [artifacts](../artifacts/overview.md)
as whoever requested the run, with their rights: a person's run reads only what they read, and
publishes as them. A run that a schedule, an event or a workflow requests reaches every artifact.

This action gives a post the MP4 of the video it was edited in, without the browser downloading
it and uploading it again:

```ts
export const useEditAsMedia = defineAction("useEditAsMedia")
  .on(Post)
  .params({ edit: param(ref.artifact()) })
  .writeback(async ({ sixb, params, subject }) => {
    const mp4 = await sixb.artifacts.video(params.edit.id, { render: false })
    if (mp4?.status !== "ready") {
      throw new ActionValidationError("Export the edit first.", {
        actionId: "useEditAsMedia",
        subject,
      })
    }
    return { media: mp4.file }
  })
  // A branch has no rendered video to hand the post.
  .simulate(() => {
    throw new Error("Use an edit as media in production.")
  })
  .edits(({ objects, subject, writeback }) => {
    objects(Post).byId(subject.primaryId).update({ media: writeback.media })
  })
```

A video renders in about as long as it plays, and a run has 30 seconds: ask for the
[export](../artifacts/overview.md#export-a-video) first, and request the action once it is ready.
Requested before, it is refused with `Export the edit first.`, as a
[validator's refusal](#validate-a-request) is.

The order is `validate` → `writeback` → `simulate` → `edits` → `effects`. Only add the handlers you need, with
at least `.writeback()` or `.edits()`. The object and link [events](../websockets/overview.md) of the
saved edits carry `origin: { kind: "action", actionId, runId }`. The run itself emits no event: its
record is returned to the requester and listed in `GET /api/action-runs`.

## Edit objects and relationships

Inside `.edits()`, use `objects(Type)` to create an object or get an edit handle with `.byId(id)`.
These methods stage changes synchronously; all edits commit together after the handler returns.
Use `read.objects(Type)` when you need to read existing values or relationships.

| Method | Purpose |
| --- | --- |
| `objects(Type).create(properties)` | Create an object; fails if its ID already exists |
| `handle.update(properties)` | Set the given properties and leave others unchanged |
| `handle.unset(...propertyIds)` | Explicitly clear properties |
| `handle.reset(...propertyIds)` | Release action overrides so projected values can apply |
| `handle.delete()` / `handle.restore()` | Delete an object or restore its projected state |
| `handle.link(link, target)` / `handle.unlink(link, target)` | Add or remove a relationship |
| `handle.resetLink(link, target)` | Release an action's override of a relationship |

`create()` generates a stable ID for the run if you omit the primary property. Provide the other
required properties from your object type.

For a link with cardinality `"one"`, remove its existing target before linking a different one.
An action with a `customer: param(ref(Customer))` input can reassign an invoice like this:

```ts
.edits(async ({ objects, read, params, subject }) => {
  const invoice = objects(Invoice).byId(subject.primaryId)
  const existing = await read.objects(Invoice).byId(subject.primaryId)
    .listLinks(Invoice.l.customer)

  for (const current of existing) {
    invoice.unlink(Invoice.l.customer, {
      objectTypeId: Customer.id,
      primaryId: current.targetId,
    })
  }
  invoice.link(Invoice.l.customer, params.customer)
})
```

Both changes commit together.

When a [projection](../projections/overview.md) also supplies an object, action values take
precedence by default. A projection using `mostRecent` can make a newer source value effective.
Use `reset()` to return a property to its projected value. For a cardinality-one relationship,
unlinking also hides later projected targets. Use `resetLink()` to return the choice of target
to the projection.

## Concurrent changes

Action runs execute at the same time, including several runs of one action. If data the action
read through `read` changes before the commit, or the database aborts the commit because of a
concurrent one, Sixb runs `.edits()` again against the new data.
An action without a writeback also reruns `.validate()`; one with a writeback reuses its result
and never calls the external system twice. After three conflicting attempts, nothing is committed
and the run fails with [`action.read_conflict`](../errors/overview.md#error-catalog).
Request a new run; if the action has a `.writeback()`, its external call already ran.

| Checked | Not checked |
| --- | --- |
| The target object and `get()`, even for a missing object | Objects that start matching a query later |
| `list()`, `query()`, and expanded objects | `count()`, `exists()`, and `facets()` |
| `listLinks()` | Telemetry history and file content |
| `getBy()`, even when no object holds the value | |

To depend on an object not existing yet, give it a deterministic ID and read it with `get()`, or
look it up by a [unique property](../ontology/properties.md#unique-values) with `getBy()`: when two
runs create the same customer by email, the second runs again and finds the first one's object.
A condition on an unchecked read, such as a limit on `count()`, does not hold across runs that
execute at the same time: both can pass it and commit.

## Request an action

`sixb.actions.request()`, and `requestAction()` on an object handle, run the action in the
requesting process and return its finished run:

```ts
const run = await sixb.objects(Invoice).byId("inv-1").requestAction({
  action: markPaid,
  params: {},
})
if (run.status === "failed") {
  console.error(run.error?.message)
}
```

A run that fails comes back with `status: "failed"` and its `error`; it is not thrown. The call
throws when no run was requested, such as for an unknown action, invalid params, or a missing
permission. It can also throw `internal.unexpected` after a run started, when that run's record
could not be written: request it again with the same `runId` to get the record, or to run the
action again if it was never written.

A run is recorded once, when it ends. Its record holds the request (`params` and `subject`), how it
ended (`status`, and `error` when it failed), the last `phase` it reached, its writeback's result
(or, on a branch, its simulated reply),
and when it started and finished. A run that commits edits is recorded with them, so no edits are
ever saved without their run. A run cut short, for example by a crash, leaves no record.

Pass a `runId` to make a request safe to retry. A repeated request with a `runId` that is recorded
returns that run without running the action again. While the same process still runs it, a repeated
request fails with [`action.run_in_progress`](../errors/overview.md#error-catalog). Two processes
can both run the same `runId`: the one that records it second returns the first one's record, and
both may have called the writeback, which is why it should pass `run.idempotencyKey` along.

A run has 30 seconds to get through validation and a successful writeback, or through validation
and edits when it has no writeback. A run that runs out of time before then stops, commits nothing,
and fails with [`action.timeout`](../errors/overview.md#error-catalog); if its writeback was cut
short, check the external system before requesting a new run. Handlers receive a `signal` that
aborts at the limit: forward it to the calls they await so they stop in time. The run stops waiting
at the limit for a `.validate()` handler, and for `.edits()` when the action has no writeback, even
if the handler keeps going. It always waits for `.writeback()`, whose result alone says whether the
external change happened: a writeback that never returns holds its request open. Effects get 30
more seconds after the commit, and are not waited for past them. Move longer work into a
[workflow](../workflows/overview.md).

## Use your action

Call an action from your app or include it in a workflow.

- [Running actions in apps](../apps/actions.md): Connect an action to a React interface.
- [Workflow action steps](../workflows/overview.md#run-an-action): Run an action as part of a larger process.
