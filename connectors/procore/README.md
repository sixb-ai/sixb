# @sixb/connector-procore

Work with Procore from Sixb: the companies an account reaches, and in each company its projects,
project stages, the roles held on projects, and the users of its directory.

The connector follows the [Procore REST API](https://developers.procore.com/reference/rest). Inputs
and results keep Procore's field names, so Procore's reference describes every value.

## Create the Procore app

1. In the [Developer Portal](https://developers.procore.com), create an app and add a **Data
   Connector** component to its version.
2. Choose how the connector signs in:

   | Mode | Acts as | Set up in the component |
   | --- | --- | --- |
   | Service account | The app, with no one signed in: syncs and background work | Service Account Authentication, with the company and project permissions the project needs |
   | OAuth | Each Procore user who connects their account | User Level Authentication |

3. For OAuth, add your Sixb API's callback on the **Credentials** tab:

   ```text
   https://<sixb-api-origin>/auth/connectors/callback
   ```

4. Copy the client ID and secret from **Credentials**. The Developer Sandbox has its own pair; the
   production pair also serves the Monthly and On-Demand Sandboxes.
5. Have a company administrator install the app in their company (App Management, then custom
   install with the version's installation key). A service account reaches the projects the
   administrator allows; a user reaches what their own Procore permissions allow.

## Define the connector

As the service account:

```ts
// connectors/procore.ts
import { defineConnector } from "@sixb/core"
import { procore } from "@sixb/connector-procore"

export const construction = defineConnector("procore", procore({
  auth: {
    clientId: process.env.PROCORE_CLIENT_ID!,
    clientSecret: process.env.PROCORE_CLIENT_SECRET!,
  },
}))
```

As each user who connects, write `auth: { oauth: { clientId, clientSecret } }` instead, and follow
[OAuth connectors](https://docs.sixb.ai/connectors/authentication) to set
`connectorConnections.encryptionKey` and connect an account. The connection is named after the
Procore user; Sixb stores and refreshes their tokens.

| Option | Default | |
| --- | --- | --- |
| `environment` | `production` | `sandbox` (Developer Sandbox), `monthly-sandbox` or `federal` |
| `timeoutMs` | `30000` | Timeout of one request |
| `maxRetries` | `2` | Retries after a network error, a 429 or a 5xx |

## Use it

Every resource but the list of companies belongs to a company. `company(id)` opens it, and sends
the `Procore-Company-Id` header Procore requires on each request:

```ts
const client = await sixb.connector(construction)

for await (const company of client.companies.listAll({ companyId: 7 })) {
  const acme = client.company(company.id)

  for await (const project of acme.projects.listAll({ filters: { by_status: "Active" } })) {
    const roles = await acme.projectRoles.list(project.id)
  }
}
```

A service account names a company where the app is installed in `companies.list({ companyId })`;
a connected user needs none.

Sync what changed since the last run with a date range:

```ts
const since = `${lastRun.toISOString()}...${new Date().toISOString()}` as const

for await (const user of acme.users.listAll({ filters: { updated_at: since } })) {
  // …
}
```

Create or update up to 1,000 records in one call, matched on Procore's `id` or your `origin_id`:

```ts
const { entities, errors } = await acme.projects.sync([
  { origin_id: "erp-1042", name: "Tower A", project_stage_id: 3 },
])
```

`errors` holds each record Procore refused, as sent, with its reasons by attribute.

## What the connector covers

| Resource | Methods | Procore version |
| --- | --- | --- |
| `companies` | `list`, `listAll` | v1.0 |
| `projects` | `list`, `listAll`, `listIds`, `get`, `create`, `update`, `sync`, `filters`, `filterValues`, `createLogo`, `deleteLogo` | v1.1 lists, v1.0 others |
| `projectStages` | `list`, `listAll`, `get`, `create`, `update`, `delete` | v1.0 |
| `projectRoles` | `list`, `listAll`, `create`, `delete` | v1.0 |
| `users` | `list`, `listAll`, `listIds`, `get`, `me`, `create`, `update`, `sync`, `invite` | v1.3 |
| `users`, bulk¹ | `bulkAdd`, `bulkRemove`, `bulkUpdateProjectDetails`, `bulkRemoveProjectDetails`, `bulkStatus` | v2.0 |
| `webhooks`, `projectWebhooks(id)` | `resources`, `hooks.*`, `triggers.*`, `deliveries.*`, `ensureHook` | v2.0 |

¹ Beta in Procore, and the only version with project roles and queued batches; v1.1 to v1.3 keep
an older bulk add and remove. A request of more than 50 rows (1,000 for the project details
endpoints) is queued: `data` then holds a `batch_id` to follow with `bulkStatus`.

Procore answers a different set of fields from each endpoint and view, such as
`view: "extended"`. Each resource has one type holding them all, every field but `id` optional,
with a note on those only some answers carry.

### Lists

`list` returns one page as `{ items, total, perPage, nextPage }`, from Procore's `Total`,
`Per-Page` and `Link` headers; pass `nextPage` back as `page`. `listAll` walks the pages for you.
`listIds` collects every matching id with Procore's ids view.

Filters, sorting and views keep Procore's names: `filters: { by_stage: [3, 4] }` is sent as
`filters[by_stage][]=3&filters[by_stage][]=4`, and `sort: "-name"` sorts descending. As Procore's
reference says, `id` and `vendor_id` go comma-joined, and `custom_fields` as JSON keyed by
definition id: `filters: { custom_fields: { 5: [4, 3] } }`.

## Webhooks

Procore tells the service account what changed in a company, near real time. It needs the app's
**Webhooks API** permission at Standard.

```ts
export const construction = defineConnector("procore", procore({
  auth: { clientId: process.env.PROCORE_CLIENT_ID!, clientSecret: process.env.PROCORE_CLIENT_SECRET! },
  webhookSecret: process.env.PROCORE_WEBHOOK_SECRET!,
  async onEvent({ event, sixb }) {
    if (event.resource_type === "Company Users") await sixb.syncs.request({ syncId: directory.id })
  },
}))
```

`onEvent` registers the route `/api/webhooks/procore/events` (the connector's id). Then have each
company deliver there, once or on each deploy: `ensureHook` creates the namespace's hook for this
URL, or brings its settings back, and makes its triggers exactly those listed.

```ts
await client.company(7).webhooks.ensureHook({
  namespace: "acme-sync",
  destination_url: "https://<sixb-api-origin>/api/webhooks/procore/events",
  secret: process.env.PROCORE_WEBHOOK_SECRET!,
  triggers: [
    { resource_name: "Company Users", event_type: "create" },
    { resource_name: "Company Users", event_type: "update" },
  ],
})
```

- **Verification.** Procore signs nothing: it sends back the `Authorization` header the hook was
  created with, and the route accepts only `Bearer <webhookSecret>`. Until `ensureHook` runs with a
  rotated secret, deliveries are refused and Procore sends them again later.
- **What can be heard.** `webhooks.resources({ payload_version: "v4.0", include_project_resources:
  true, all: true })` lists a company's resources and their events. A company hook hears project
  resources across every project; `projectWebhooks(id)` sets one up for a single project.
- **Events** come in Procore's v4.0 format, the one `ensureHook` sets: string ids, `reason`,
  `resource_type`. An event says what changed, not how; `company()` opens its company.
- **Keep the handler short.** Procore gives up after 5 seconds and sends the event again: request a
  sync rather than read records. Once a delivery succeeded, the same event is not handled twice.
- **A failure holds the hook.** Procore delivers nothing more until the event is answered, for up to
  12 hours, then discards the queue. A `ProcoreApiError` 4xx in the handler, such as a deleted
  record, is logged and the event answered; any other error is sent again.
- **Keep a sync.** Delivery is best effort. A sync on `filters.updated_at` fills the gaps;
  `webhooks.deliveries.list(hookId, { filter: { status: "discarded" } })` shows them.
- **Skip your own writes.** An event carries the `user_id` of whoever made the change; compare it
  with the service account's, `users.me()`, to avoid a loop.
- **A new URL is a new hook.** `ensureHook` leaves the namespace's hooks for other URLs alone, as
  another deployment's: delete the old one with `hooks.delete` when the address moves.

## Failures, retries and rate limits

- A `ProcoreApiError` carries the HTTP `status`, Procore's `detail`, its `errors` by attribute,
  and its answer as `body`.
- Procore counts requests per user, or per company for a service account, over 10 seconds and over
  an hour. Once a window is spent, the requests it counts wait for it to reset.
- A 429 is retried after the window resets, reads and writes alike: Procore refuses the request
  before doing anything. A wait longer than a minute, the hourly limit, is not sat through: until
  the window resets, requests fail without being sent, and `retryAfterMs` says when to try again.
- A read is retried after a network error or a 5xx, and replayed once with a new token after a
  401. A write is sent once more only after a 429: any other failure may already have written.
- Every method accepts a `signal`. Stopping the connector cancels its requests.

The connector does not cover the deprecated `/users` routes, nor the `view`
and `all` parameters of List Companies, whose answers Procore does not document. An avatar goes
with `users.create` and `users.update`, not with `users.sync`.

## Verification

```bash
bun test ./connectors/procore/tests/
```

The tests use mocked HTTP responses; no Procore account is required. Check sign-in and real
account access by hand with the setup above, in a Developer Sandbox.
