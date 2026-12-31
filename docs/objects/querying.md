# Querying

Queries filter, search, and follow relationships between objects. Start with
`sixb.objects(Type).query()`, then call `list()`, `first()`, `count()`, or `exists()` to read results.
For an object whose ID you already know, use [`get()`](overview.md#read-an-object).

The same query methods are available in [React apps](../apps/querying-data.md).

## Filter objects

Use `where()` to filter by property values. Filtered properties must declare
`query: { searchable: true, filterable: true }` in the ontology. See
[property query metadata](../ontology/properties.md#enable-queries).

```ts
import { Invoice } from "./ontology/invoice"

const { objects } = await sixb
  .objects(Invoice)
  .query()
  .where((invoice) => invoice.p.status.eq("overdue"))
  .limit(25)
  .list()

for (const invoice of objects) {
  console.log(invoice.properties.number)
}
```

`list()` returns `{ objects, total, hasMore, nextPageToken? }`. Use `first()` to return one object
or `null` instead.

| Predicate | Matches |
| --- | --- |
| `p.status.eq("paid")` / `neq("paid")` | Equal / unequal values. |
| `p.amount.lt(100)` / `lte` / `gt` / `gte` | Ordered comparisons. |
| `p.status.in(["sent", "overdue"])` | Any value in the list. |
| `p.dueDate.exists()` / `exists(false)` | Present / missing properties. |
| `p.number.contains("INV")` | A substring; also works for array elements and map keys. |

Primary-ID comparisons with `eq` or `in` do not need query metadata. To match a
[user reference](../ontology/properties.md#reference-a-user), pass `userRef(id)`, for example
`task.p.assignee.eq(userRef("usr_1"))`, or `currentUser()` to match
[the user reading](#match-the-reading-user).

Return an array to require all conditions. Use `or(...)` for alternatives and `not(...)` to negate
one condition:

```ts
.where((invoice) => [
  invoice.p.status.eq("overdue"),
  invoice.or(invoice.p.currency.eq("EUR"), invoice.p.currency.eq("USD")),
  invoice.not(invoice.p.amount.lt(1_000)),
])
```

A present `null` differs from a missing property: `exists()` includes `null`, while `eq(null)`
matches only explicit nulls. `neq(...)` also matches missing properties. Ordered comparisons
exclude both null and missing values.

### Match the reading user

`currentUser()` stands for the user who runs the query. Compare it with a `ref.user()` property
using `eq`, `neq`, or `in`, or find it in a list of user references with `contains`:

```ts
import { currentUser } from "@sixb/core"

const { objects: myTasks } = await sixb
  .objects(Task)
  .query()
  .where((task) =>
    task.or(task.p.assignee.eq(currentUser()), task.p.reviewers.contains(currentUser()))
  )
  .list()
```

Sixb resolves it on the server when the query runs:

| The query runs for | `currentUser()` matches |
| --- | --- |
| A signed-in user: HTTP requests, React apps, the agent in their conversations | That user. |
| An action or a workflow | The user who requested it, if a user did. |
| A service account, a schedule, an event, or a shared link | No one. |
| Any caller while auth is disabled | No one. |

When it matches no one, `eq`, `in`, and `contains` match no objects, and `neq` matches every
object. Over HTTP and in `sixb objects query`, write it `{ "type": "currentUser" }`. It only
exists in queries: a write cannot store it.

A [role's condition](../auth/authorization.md#grant-only-some-objects) can use it too, to decide
which objects each user can read at all.

### Match the reader's groups

`currentGroups()` stands for the [groups](../auth/authorization.md#define-a-group) of whoever runs
the query. Match a [`ref.group()`](../ontology/properties.md#reference-a-group) property with `in`,
and a list of groups with `contains`, which finds any of them:

```ts
import { currentGroups } from "@sixb/core"

const { objects: ourTickets } = await sixb
  .objects(Ticket)
  .query()
  .where((ticket) =>
    ticket.or(ticket.p.team.in(currentGroups()), ticket.p.sharedWith.contains(currentGroups()))
  )
  .list()
```

It follows the same caller as `currentUser()`, with one difference: a service account has groups, so
its requests match them. A request made with an access token matches the groups the token carries.
Someone in no group matches nothing.

Over HTTP and in `sixb objects query`, write it `{ "type": "currentGroups" }`: among the `values` of
`in`, or as the `value` of `contains`. A write cannot store it.

## Search text

`search()` searches the object's `search.defaultText` fields. Each field needs
`query: { searchable: true, text: true }`:

```ts
import { Customer } from "./ontology/customer"

const { objects: customers } = await sixb
  .objects(Customer)
  .query()
  .search("acme industries")
  .limit(10)
  .list()
```

Pass `fields` to search specific text-enabled properties:

```ts
.search("acme", { fields: [Customer.p.company, Customer.p.name] })
```

Each search term must match somewhere in the selected fields. To sort by relevance, add
`orderByRelevance("desc")`; this requires a storage provider that supports ranking.

## Search by meaning

Use `vector()` with a [named profile](../ontology/properties.md#configure-vector-search) and search
text. Sixb embeds the text on the server and returns the nearest authorized objects:

```ts
import { Product } from "./ontology/product"

const { objects: products } = await sixb
  .objects(Product)
  .query()
  .vector("content", "lightweight running shoes", { k: 10 })
  .list()
```

Results are ordered by similarity, highest first, with a `score` on each object. `k` accepts
1–1,000. Search text must be nonempty and at most 8,000 characters. The same call works with
`objects(Product)` in [React apps](../apps/querying-data.md).

Projections generate and refresh embeddings in the background. Objects become searchable once
their embeddings are ready. When the embedding provider refuses calls over its rate limit, indexing
waits and sends them again, for up to a day. Indexing that fails for good, such as a provider
rejecting the model's credentials, is reported to `onError` as `vector.indexing.failed` with an
[error code](../errors/overview.md). Once you've fixed the cause, send an object type's failures
again. It takes permission to edit the type and to view all of its objects:

```bash
sixb ontology retry-vectors Product
sixb ontology retry-vectors Product --code vector.rate_limited
```

To index an existing object after adding or changing a profile, or to explicitly retry indexing,
call this from an action's writeback/effects handler or a workflow step:

```ts
await sixb.objects(Product).byId("product-1").vector("content").index()
```

Changing a profile does not automatically reindex existing objects. Source changes invalidate
stale embeddings so searches do not use out-of-date content. Indexing requires edit access to
the object. Both indexing and search require read access to every source property in the profile.

Vector queries use one profile and one concrete result type. Apply `where()` or `traverse()` before
`vector()` to narrow candidates, for example to search messages linked to a project. Pagination,
traversal after ranking, expansion, and combining keyword and vector search are not supported.
Counts and facets describe the selected top `k` results.

```ts
import { Collection } from "./ontology/collection"

const { objects: products } = await sixb.objects(Collection).query()
  .where((collection) => collection.p.id.eq(collectionId))
  .traverse(Collection.l.products)
  .vector("content", "lightweight running shoes", { k: 10 })
  .list()
```

Choose source fields containing useful search content; avoid mixing unrelated material into one
profile. Sixb sends the document/query role to models that distinguish them. Similarity scores
are relative rankings, not probabilities that a result answers the question.

Storage must support vector search. See [PostgreSQL setup](https://github.com/sixb-ai/sixb/tree/main/storage/pg#vector-profiles)
or [SQLite setup](https://github.com/sixb-ai/sixb/tree/main/storage/sqlite#vector-profiles), including
SQLite's macOS requirements. A search is exact while its filters leave at most 10,000 objects
(fewer past 1,600 dimensions). On PostgreSQL, a search over more reads the profile's vector index,
which `sixb db migrate` builds: it is fast at any size, and approximate, so it can miss one of the
nearest objects. SQLite always searches exactly. Indexing and each search call count toward
[AI usage and limits](../models/usage-and-limits.md#embeddings).

### Rerank search results

To refine the order of vector results, explicitly select a [registered reranking model](../models/configuration.md#reranking-models):

```ts
import { relevanceModel } from "./lib/models"

const { objects: products } = await sixb.objects(Product).query()
  .vector("content", "lightweight running shoes", { k: 50 })
  .rerank({ model: relevanceModel })
  .limit(10)
  .list()
```

Sixb retrieves up to 50 authorized candidates, sends their profile source text and the query to
the chosen model, then returns the best 10. `score` is now the model's relevance score, not cosine
similarity. Reranking cannot recover a relevant object missing from those candidates.

Reranking adds a model call, latency and [AI usage](../models/usage-and-limits.md#reranking).
Without `.rerank()`, no reranking call occurs. Place it immediately after `vector()`; use at most
100 candidates and 1 MiB of combined query/document text. Model-specific context limits still apply.
Counts and facets describe the vector candidates and do not call the reranker.

## Sort and paginate

Use `orderBy()` to sort and `limit()` to cap the result count. Sorted properties need
`query: { searchable: true, sortable: true }`. Chain `orderBy()` calls to break ties:

```ts
const { objects } = await sixb
  .objects(Invoice)
  .query()
  .orderBy(Invoice.p.dueDate, "asc")
  .orderBy(Invoice.p.amount, "desc")
  .limit(25)
  .list()
```

Null and missing values sort last in both directions. Objects that tie on every sorted property
keep a fixed order, reversed when the last `orderBy()` is `"desc"`: a descending list is the
ascending one backwards, null values aside.

Strings sort and compare (`lt`, `gte`, …) by Unicode code point, the same in every storage and
whatever the database's collation: uppercase before lowercase, accented letters after `z`
(`"B" < "a" < "z" < "é"`).

For multiple pages, pass the previous result's `nextPageToken` to `page()`. Keep the query and page
size the same between requests. Use `includeTotal: false` when you do not need a total count:

```ts
const query = sixb.objects(Invoice).query().orderBy(Invoice.p.dueDate, "asc")

const firstPage = await query.page({ pageSize: 25 }).list({ includeTotal: false })

if (firstPage.hasMore) {
  const nextPage = await query
    .page({ pageSize: 25, pageToken: firstPage.nextPageToken })
    .list({ includeTotal: false })
}
```

## Follow relationships

`traverse()` follows a link and returns the related objects. This query starts from an invoice
and returns its customer:

```ts
const customer = await sixb
  .objects(Invoice)
  .query()
  .where((invoice) => invoice.p.id.eq("inv-001"))
  .traverse(Invoice.l.customer)
  .first()
```

Use `direction: "incoming"` to follow a link in reverse. After traversal, filters and sorting apply
to the new result type:

```ts
const { objects: openInvoices } = await sixb
  .objects(Customer)
  .query()
  .where((customer) => customer.p.id.eq("cust-001"))
  .traverse(Invoice.l.customer, { direction: "incoming" })
  .where((invoice) => invoice.p.status.in(["sent", "overdue"]))
  .limit(25)
  .list()
```

The token identifies which relationship to follow. Use a link with a single target type for
outgoing typed traversal; wildcard links cannot be traversed with this builder.

Traversal through a [`link.ref()`](../ontology/links.md#other-targets) is typed from generated
ontology types. Run `bun sixb typegen` before a standalone TypeScript check.

## Include related objects

`expand()` keeps the objects you queried and includes related objects under `.links`.
A `"one"` link returns one object or `null`; a `"many"` link returns an array:

```ts
const { objects: invoices } = await sixb
  .objects(Invoice)
  .query()
  .where((invoice) => invoice.p.status.eq("overdue"))
  .expand(Invoice.l.customer)
  .limit(25)
  .list()

const customer = invoices[0]?.links.customer
console.log(customer?.properties.name)
```

Nest a callback to include another level of relationships:

```ts
.expand(Invoice.l.customer, (customer) => customer.expand(Customer.l.region))
```

For a `"many"` link, limit and sort the related objects returned for each parent:

```ts
.expand(Customer.l.invoices, {
  limit: 5,
  orderBy: [{ property: Invoice.p.dueDate, direction: "asc" }],
})
```

Relationship properties, when present, are available as `linkProperties` on the related object.

### Include the members a property names

Pass a [`ref.user()` property](../ontology/properties.md#reference-a-user) to `expand()` to
include each member's profile under `.users`: their `id`, `email`, `displayName`, `avatarUrl`,
`status`, and [`attributes`](../auth/members.md#add-what-your-project-knows). The property value
itself stays `{ type: "user", id }`:

```ts
const { objects: tasks } = await sixb
  .objects(Task)
  .query()
  .expand(Task.p.assignee)
  .expand(Task.p.reviewers)
  .expand(Task.l.team, (team) => team.expand(Team.p.lead))
  .limit(25)
  .list()

console.log(tasks[0]?.users.assignee?.displayName)
console.log(tasks[0]?.links.team?.users.lead?.email)
```

- A single reference gives a profile, or `null` when the property is empty or no member has
  that ID. Suspended members are included, with their status.
- An array of references gives the members found, in order.
- A query that projects its properties must also project the expanded user properties.
- Profiles come from the [member directory](../auth/members.md#read-the-member-directory), so
  they require `can.view(project.users)`. Without it, or when the reader cannot read the property,
  its entry is absent from `.users` and the query still succeeds. Shared links never include
  profiles.

## Pass queries around

Type a query parameter as `ObjectQueryBuilder`. It accepts any query that returns that type,
including one with `expand()` or one reached through `traverse()`:

```ts
import type { ObjectQueryBuilder } from "@sixb/core"

async function countOverdue(invoices: ObjectQueryBuilder<typeof Invoice>) {
  return invoices.where((invoice) => invoice.p.status.eq("overdue")).count()
}

await countOverdue(sixb.objects(Invoice).query().expand(Invoice.l.customer))
await countOverdue(
  sixb
    .objects(Customer)
    .query()
    .where((customer) => customer.p.id.eq("cust-001"))
    .traverse(Invoice.l.customer, { direction: "incoming" })
)
```

## Count and group results

Use `count()` for the number of matches and `exists()` to check whether any match:

```ts
const overdue = sixb
  .objects(Invoice)
  .query()
  .where((invoice) => invoice.p.status.eq("overdue"))

const count = await overdue.count()
const hasOverdueInvoices = await overdue.exists()
```

`facets()` groups counts by a property. The property needs
`query: { searchable: true, facet: true }`, and each facet requires a bucket limit:

```ts
const result = await sixb
  .objects(Invoice)
  .query()
  .facets([{ property: Invoice.p.status, limit: 10 }])

console.log(result.total) // 51, including any values beyond the bucket limit
console.log(result.facets[0]?.buckets)
// [{ value: "paid", count: 42 }, { value: "overdue", count: 9 }]
```

Facets count the whole matching set. Row limits and pagination do not restrict their counts;
vector queries count only their selected top `k` results.

## PostgreSQL indexes

Declare `query.indexes` inside `defineObjectType`, alongside `properties` and `links`.
Property capabilities cover ordinary queries; these optional declarations optimize recurring
combinations of filters, sorting and text counts:

```ts
import { defineObjectType, prop } from "@sixb/core"

export const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
    prop("createdAt", "timestamp", { query: { searchable: true, sortable: true } }),
    prop("searchText", "string", { query: { searchable: true, text: true } }),
  ],
  query: {
    indexes: [
      { kind: "sort", fields: [{ propertyId: "createdAt" }], filters: ["status"] },
      { kind: "text", propertyId: "searchText", filters: ["status"] },
    ],
  },
})
```

`sortable` already serves all customers by `createdAt`; the sort declaration serves customers
filtered by status. Each serves both directions, newest or oldest first. An index on several fields
serves only the directions it declares. `filters` accepts string equality filters. The text declaration accelerates exact counts and
facets; ordinary substring search only needs the property's `text` capability.

Sixb prepares indexes automatically after startup migrations, never during requests.
Initial text preparation rewrites the objects table and blocks writes: run `bun sixb db migrate`
ahead of deployment when needed. `--no-migrate` / `SIXB_SKIP_MIGRATION=1` skips preparation too.
Removed declarations do not automatically drop indexes. Physical preparation currently applies
to PostgreSQL only. See the [PostgreSQL storage guide](https://github.com/sixb-ai/sixb/tree/main/storage/pg#preparing-queries) for maintenance details.
