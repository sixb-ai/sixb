# Projections

A projection maps dataset rows to objects, relationships, or time-series readings in your domain
model. It runs automatically when the source dataset updates.

## Define a projection

Export a projection from your project's `projections/` folder. Choose its dataset and object type,
then map object properties to dataset columns with `.properties(...)`.

Each row represents one object. Map its primary property to a column with a unique, nonblank ID.

File: `projections/customers.ts`

```ts
import { defineProjection } from "@sixb/core"
import { customers } from "../datasets/customers"
import { Customer } from "../ontology/customer"

export const customerProjection = defineProjection("customers", Customer)
  .fromDataset(customers)
  .properties({
    id: "customer_id",
    name: "contact_name",
    email: "contact_email",
  })
```

Use a [pipeline](../pipelines/overview.md) first if the rows need cleaning or reshaping.
Removing a dataset row removes the object it projected, with its links. App edits to that object
are kept and apply again if the row comes back. An object an Action created stays: see
[Objects that Actions create](#objects-that-actions-create).

If the object type defines [vector search profiles](../ontology/properties.md#configure-vector-search),
projections also refresh their embeddings in the background. Objects become searchable once the
embeddings are ready; generation counts toward the [project's AI limits](../models/usage-and-limits.md#embeddings).

## Add relationships

Use `.withLinks(...)` when a row contains another object's ID. Here, `customer_id` identifies the
customer linked to each invoice through the `customer` link defined on `Invoice`.
A blank foreign key creates no link.

File: `projections/invoices.ts`

```ts
import { defineProjection } from "@sixb/core"
import { invoices } from "../datasets/invoices"
import { Customer } from "../ontology/customer"
import { Invoice } from "../ontology/invoice"

export const invoiceProjection = defineProjection("invoices", Invoice)
  .fromDataset(invoices)
  .properties({
    id: "invoice_id",
    number: "invoice_number",
  })
  .withLinks({
    customer: {
      link: Invoice.l.customer,
      sourceField: "customer_id",
      target: Customer,
    },
  })
```

## Point to members

When a column names a project member by email, map a [`ref.user()`](../ontology/properties.md#reference-a-user)
property with `userRef.fromEmail(column)`. The property holds that member's user reference, so
queries can match it with `currentUser()` and expand it into the member's profile.

File: `projections/calendar-events.ts`

```ts
import { defineProjection, userRef } from "@sixb/core"
import { calendarEvents } from "../datasets/calendar-events"
import { CalendarEvent } from "../ontology/calendar-event"

export const calendarEventProjection = defineProjection("calendar-events", CalendarEvent)
  .fromDataset(calendarEvents)
  .properties({
    id: "event_id",
    organizerEmail: "organizer_email",
    organizer: userRef.fromEmail("organizer_email"),
  })
```

- The column must be a `string` column, and the property a single `ref.user()` property that is not
  required.
- Emails match regardless of case. A suspended member still matches, and so does one who
  [has not signed in yet](../auth/members.md#name-someone-before-they-sign-in).
- A row whose email no member has leaves the property empty. Map the column to a string property
  as well, like `organizerEmail` here, to keep the address.
- A row is matched when a run projects it. Someone added later is matched the next time a dataset
  version changes their row.

When the column holds member user ids instead, such as the owner of a
[personal connection](../connectors/authentication.md#bring-each-persons-data-in), map it with
`userRef.fromId(column)`. The same rules apply, and an id no member has leaves the property empty.

## Point to groups

When a column names one of your project's [groups](../auth/authorization.md#define-a-group), map a
[`ref.group()`](../ontology/properties.md#reference-a-group) property with `groupRef.fromId(column)`.
Queries and roles can then match it with `currentGroups()`.

File: `projections/tickets.ts`

```ts
import { defineProjection, groupRef } from "@sixb/core"
import { tickets } from "../datasets/tickets"
import { Ticket } from "../ontology/ticket"

export const ticketProjection = defineProjection("tickets", Ticket)
  .fromDataset(tickets)
  .properties({
    id: "ticket_id",
    team: groupRef.fromId("team_id"),
    sharedWith: groupRef.fromId("shared_team_ids"),
  })
```

- For a single `ref.group()`, use a `string` column. For a list, use a `json` column that holds an
  array of IDs, such as `["support", "field"]`.
- The column holds the group's ID in your project. If the source has its own codes, translate them in
  a [pipeline](../pipelines/overview.md) first.
- A blank ID leaves the property empty. An ID your project does not define is kept, but matches no
  one until you define that group. `sixb check` counts these objects.

If a role matches the property with `currentGroups()`, changing the team in the source
[changes who sees the object](../auth/authorization.md#show-each-team-its-own-objects).

## Project relationships from a separate dataset

For many-to-many relationships, target a link instead of an object type. Each row identifies the
two objects to connect. The source and target columns must contain their primary IDs as strings.

File: `projections/project-members.ts`

```ts
import { defineProjection } from "@sixb/core"
import { projectMembers } from "../datasets/project-members"
import { Project } from "../ontology/project"

export const projectMembersProjection = defineProjection(
  "project-members",
  Project.l.members
)
  .fromDataset(projectMembers)
  .sourceField("project_id")
  .targetField("employee_id")
```

## Change the source dataset

To read a projection from a different dataset, point `.fromDataset(...)` at it and keep the
projection ID. The next run rebuilds the projection from the new dataset: values from rows it no
longer contains are withdrawn, and app edits are kept.

## Source updates and app edits

By default, an app edit to a projected property takes precedence over later source updates until
the app resets that edit.

To use the most recent value instead, append `.resolveConflicts(...)` to the object projection:

```ts
.resolveConflicts({
  strategy: "mostRecent",
  sourceTimestamp: "updated_at",
})
```

`updated_at` must be a non-null `timestamp` column containing the source record's update time,
not its ingestion time. For each property, a source value replaces an app edit when its timestamp
is equal to or newer than the edit's timestamp.

For timestamped readings, see [Telemetry projections](telemetry.md).

## Objects that Actions create

An object an Action created stays until it is deleted, even when the dataset never holds its row.
When the dataset is the source of truth for those objects too, such as customers an Action creates
in an invoicing system, append `.whenMissing("remove")`:

```ts
export const customerProjection = defineProjection("customers", Customer)
  .fromDataset(customers)
  .properties({ id: "customer_id", name: "contact_name" })
  .whenMissing("remove")
```

A run then removes such an object, with its links, once the dataset no longer holds its row. It
only decides from data read after the Action last wrote the object:

| Dataset version                                  | Object                             |
| ------------------------------------------------ | ---------------------------------- |
| Read before the Action wrote the object          | Stays: the sync has not caught up  |
| Read after, with the object's row                | Stays                              |
| Read after, without the object's row             | Removed, with its links            |

- A version is read when the [sync](../syncs/overview.md) run that wrote it started; through
  pipelines, when the earliest of their input syncs started. When that is unknown, such as for rows
  a webhook wrote, the object stays.
- The values the Action set are kept as app edits: if the row comes back, the object comes back
  with them. An object the app deleted stays deleted.

## Runs

Each committed dataset version starts one run per projection that reads it. An object or link
projection runs one version at a time: a version committed while a run is in progress waits for it.

An object or link run works through its version in commits of about 1,000 rows. Objects, their links
and their events appear commit by commit, and app edits and Actions go on between them:

- **While a run is in progress**, some objects show the new version and others still the previous
  one. A workflow that needs the whole version waits for the run to end `succeeded`.
- **Links past 5,000 in one commit**, such as those of a country with every invoice, commit right
  after their objects. When an object goes, they go before it.
- **A run that fails keeps what it applied.** Its next attempt, or the run of the next version,
  finishes the work without writing the applied objects again.
- **A run that ended `failed` starts over when the project starts**, once. So after you roll back a
  release, its objects return to what the previous code projects.

A run that fails for a transient reason, such as a lost database connection, is retried. While it
retries, the run is `running` and its `error` says why the last attempt failed. The error is
cleared if the run succeeds. An object or link run whose attempts read nothing new five times in a
row, over an hour, ends `failed`.

Cancel a queued or running run from the [Console](../apps/overview.md#console), with
`POST /api/projection-runs/:runId/cancel`, or with `sixb.projections.runs.cancel(runId)`. It takes
`can.manage(project.source)`. The objects it already updated keep their new values. The rest are updated
by the run of the dataset's next version, or when you retry the run.

**Run again** applies the same dataset version once more, after a run that was cancelled or failed. It
takes the same grant, over HTTP with `POST /api/projection-runs/:runId/retry`, or in code:

```ts
await sixb.projections.runs.retry(runId)
```

Only the projection's latest run can be retried.

A run usually applies only the rows that changed since the version the projection last applied.
On DuckLake, an object projection whose primary property maps to the dataset's primary key reads
just those changes, at a cost that follows their number; other projections compare both versions
in full.

A run that would give one [unique value](../ontology/properties.md#unique-values) to two of its
objects, or to an object while another keeps it, fails and names both. A value can move from one
object to another within a version, in any order of rows. Only an exchange where more than 20,000
objects (or 64 MiB of them) take from each other in one circle is refused, and its error says how to
make it in two versions. With the default conflict strategy, a value an app edit set stays with its
object until the edit is reset.

When several versions wait, only the newest runs. The others end `superseded`, because their output
would be stale.

A run that has started finishes, even when a deploy interrupts it, as long as it keeps reading
further. One whose attempts read nothing new twice in a row gives way to the newest waiting version.

Telemetry runs append readings, so every version is projected, side by side. The latest run shown
for a projection is never a superseded run.

