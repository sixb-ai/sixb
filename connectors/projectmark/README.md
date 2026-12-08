# @sixb/connector-projectmark

Work with [ProjectMark](https://www.projectmark.com), the CRM for construction firms, from Sixb:
read and write opportunities, projects, companies, contacts and professionals, with their custom
fields, addresses, teams and links, and manage the webhooks ProjectMark posts to.

The connector follows ProjectMark's public API, `/api/v2`. Inputs and results keep ProjectMark's
field names, so its API reference describes every value. That reference, at
`https://api.projectmark.com`, sits behind a login ProjectMark gives its customers; its
[guide to the API](https://customerhub.projectmark.com/contents/public-api-tokens-common-requests-and-limits)
is public.

## Define the connector

In ProjectMark, go to **Settings > Integrations > Integration Tokens** and click **Create Token**.

```ts
// connectors/projectmark.ts
import { defineConnector } from "@sixb/core"
import { projectmark } from "@sixb/connector-projectmark"

export const crm = defineConnector("projectmark", projectmark({
  token: process.env.PROJECTMARK_TOKEN!,
}))
```

| Option | Description |
| --- | --- |
| `token` | **Required.** The integration token, or a function that returns it. |
| `baseUrl` | Defaults to `https://app.projectmark.com/api/v2/`. |
| `timeoutMs` | Timeout of one request. Defaults to 30 seconds. |
| `maxRetries` | Retries after the first attempt. Defaults to 2. |
| `minDelayMs` | Minimum time between two requests. Defaults to none. |

- A token acts as the user who created it: the client reads and changes what that user can in
  ProjectMark.
- ProjectMark allows 500 requests an hour per company.

## Use it

Read what changed since the last run, then move an opportunity to another stage:

```ts
const projectmark = await sixb.connector(crm)

for await (const opportunity of projectmark.opportunities.listAll({ updatedAt: lastRun })) {
  // opportunity.stage, opportunity.customFields, opportunity.companiesInvolved…
}

const stages = await projectmark.opportunityStages.list()
const won = stages.find((stage) => stage.name === "Won")
if (!won) throw new Error("The pipeline has no Won stage.")

const opportunity = await projectmark.opportunities.get(id)
await projectmark.opportunities.update(id, { ...opportunity, stageId: won.id })
```

Create a company, then attach it to the opportunity with its role:

```ts
const company = await projectmark.companies.create({
  id: crypto.randomUUID(),
  name: "Hartwell Builders",
  companyWebsite: "https://hartwell.example",
})

await projectmark.opportunities.companies.add(id, company.id, { opportunityRole: "Owner" })
```

## Lists

- `list()` reads one page: `page` starts at 1 and `amount` goes up to 500.
- `listAll()` walks every page, 500 records a request, and stops on the first page that is not full.
- `updatedAt` and `createdAt` keep the records updated or created at or after an instant. They take
  a `Date` or an ISO 8601 string.
- Editing a custom field moves its record's `updatedAt`, so a read filtered by `updatedAt` also
  returns the records whose custom fields changed.
- A full read of 10,000 opportunities costs 21 requests of the hourly 500.

## Writes

- **Ids.** The caller chooses a record's id, a UUID, when it creates an opportunity, a project, a
  contact or a team. Keeping that id before the request lets a failed create be read back instead
  of sent twice.
- **Updates.** An update is a `PUT`. ProjectMark documents the whole record as its body and does
  not say what happens to a field left out, so send the record you read with your changes, as in
  the example above. The connector sends the id from the call's argument.
- **Duplicates.** ProjectMark answers 409 to a contact whose email, or a company whose website,
  already exists.
- **Links.** `contacts.remove`, `companies.remove` and `contacts.removeCompany` end a link. Both
  records stay.
- **Business ids.** `assignIdentifier(id)` has ProjectMark give an opportunity or a project its
  next id, such as `OPP-0001`.
- **Retries.** A read retries after a network error, a 429 or a 5xx. A write is sent again only
  after a 429: any other failure may have applied it.

## Webhooks

`webhooks.create` subscribes a URL to the `create`, `update` and `delete` events of one kind of
record. With a `secret`, ProjectMark signs each delivery with HMAC-SHA256 in `X-Webhook-Signature`.

```ts
await projectmark.webhooks.create({
  url: "https://example.com/hooks/projectmark",
  resourceType: "opportunity",
  events: ["create", "update", "delete"],
  secret: process.env.PROJECTMARK_WEBHOOK_SECRET!,
})
```

The connector does not receive the deliveries. See [What is not covered](#what-is-not-covered).

## Errors

A response with an error status throws a `ProjectMarkApiError`:

| Property | Description |
| --- | --- |
| `status` | The HTTP status. |
| `code` | ProjectMark's error name, such as `NotFoundError`. |
| `operation` | What was attempted, such as `GET crm/opportunities`. |
| `responseBody` | The body as ProjectMark sent it. |
| `retryAfterMs` | How long ProjectMark asked to wait, when it said so. |

A 429 that asks to wait more than a minute is not retried: the hourly quota is spent, and
`retryAfterMs` says when to come back.

## What the connector covers

Routes are relative to `https://app.projectmark.com/api/v2`. `{record}` stands for
`/crm/opportunities/{id}` under `opportunities` and `/crm/company-projects/{id}` under
`companyProjects`, which have the same methods.

| Client | Routes |
| --- | --- |
| `opportunities` | `GET`, `POST /crm/opportunities`<br>`GET`, `PUT`, `DELETE /crm/opportunities/{id}`<br>`POST /crm/opportunities/{id}/identifier/assign`<br>`GET /crm/opportunities/custom-fields/all` |
| `opportunityStages` | `GET /crm/stages/opportunity` |
| `companyProjects` | `GET`, `POST /crm/company-projects`<br>`GET`, `PUT`, `DELETE /crm/company-projects/{id}`<br>`POST /crm/company-projects/{id}/identifier/assign`<br>`GET /crm/company-projects/custom-fields/all` |
| `….contacts` | `POST`, `PUT`, `DELETE {record}/contacts/{contactId}` |
| `….companies` | `POST`, `PUT`, `DELETE {record}/companies-involved/{companyInvolvedId}` |
| `….workforceTeams` | `GET`, `POST {record}/workforces`<br>`GET`, `PUT`, `DELETE {record}/workforces/{workforceId}` |
| `….workforceTeams.members` | `POST {record}/workforces/{workforceTeamId}/member`<br>`PUT`, `DELETE {record}/workforces/{workforceTeamId}/member/{id}` |
| `companies` | `GET`, `POST /crm/companies-involved`<br>`GET`, `PUT`, `DELETE /crm/companies-involved/{companyInvolvedId}`<br>`GET /crm/companies-involved/custom-fields/all` |
| `contacts` | `GET`, `POST /crm/contacts`<br>`GET`, `PUT`, `DELETE /crm/contacts/{id}`<br>`PUT`, `DELETE /crm/contacts/{id}/company-involved/{companyInvolvedId}`<br>`GET /crm/contacts/custom-fields/all` |
| `….addresses` | `GET`, `PUT /crm/{entity}/{id}/addresses`, on `opportunities`, `companyProjects`, `companies` and `contacts` |
| `professionals` | `GET`, `POST /portfolio/professionals`<br>`GET`, `PUT`, `DELETE /portfolio/professionals/{id}`<br>`GET /portfolio/professionals/custom-fields/all` |
| `webhooks` | `GET`, `POST /crm/webhooks`<br>`DELETE /crm/webhooks/{id}` |

## What is not covered

ProjectMark's public guide names these without describing their requests or their records, so the
connector leaves them out rather than guess:

- **Tasks and task stages**, at `/crm/tasks` and `/crm/stages/task`.
- **Adding and removing the options** of a custom field.
- **Receiving webhook deliveries.** The body of a delivery and the encoding of its signature are
  not published. Subscribe with `webhooks.create`, and receive the deliveries with a
  [webhook](https://docs.sixb.ai/connectors/webhooks) of your own.
- **Webhooks on tasks**, whose `resourceType` is not published.

No route is published for the activity log, notes, emails, users, offices or files.
