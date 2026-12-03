# Branches next to production

Run a git branch of your project next to production, on production's data as it was when the
branch opened: its API and its app. Production's data is never changed by the framework on a
branch: the branch's data lives inside production's own storage, apart from production's, and
what the branch writes stays there.

## What a branch holds

All of production's data at one moment, not narrowed to the person who opens it: every object,
marked properties included, every link and member, every dataset and uploaded file. Opening a
branch takes `can.manage(project.source)`: grant it only to people trusted with all of it.

| Data | On a branch |
|---|---|
| Objects (`@sixb/pg`) | Copied into a schema of production's database, owned by a role of the branch's own |
| Datasets (`@sixb/ducklake`) | A catalog of its own beside production's. It reads production's files in place and writes its own to a folder of its own |
| Uploaded files | Read from production's storage in place; new ones go to a folder of the branch's own |
| Sessions, access tokens, connections, agent threads, run history | Not taken: they stay in production |

A branch runs with production's configuration and values: the same database login, the same
storage keys. Whoever may push to the repository and holds the grant is trusted with them.

## What is off on a branch

A branch holds production's keys, so the framework keeps its effects inside the branch. Each of
these refuses with a message that says why:

| Off | Why |
|---|---|
| Connectors and syncs | A connector would first have to declare what it reads and writes. A branch reads what production ingested |
| Action writebacks and effects, emails | They reach a system outside the project |
| Inbound webhooks | Providers call production |
| Cron schedules | They run only when you run one: `sixb schedules run <id>` |
| Access tokens and share links | A branch lets people in only through production's sign-in |

## Set it up

Name the project's repository, and give production a sandbox provider that keeps a branch's code
away from production's host:

```ts
// sixb.config.ts
export default createSixb({
  source: { repository: "acme/shop" }, // or any URL git clones; `path` for a project in a folder
  sandboxes: new VercelSandboxFactory({
    credentials,
    auth: githubApp({ appId, privateKey }), // a private repository needs it
  }),
  storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),
  lakeStorage: new DuckLakeStorage({ catalog, dataPath }),
  // …
})
```

Then run the branch worker beside production's other workers, from the project production runs:

```bash
sixb serve worker branches
```

| Needs | Why |
|---|---|
| `@sixb/pg`, PostgreSQL 16+, with a login that may `CREATEROLE` | Production creates and drops each branch's role. Managed admin users such as `doadmin` may |
| `@sixb/ducklake` for datasets, and a blob storage that supports branches | They branch what they hold |
| `@sixb/sandboxes-vercel` or `@sixb/sandboxes-smolvm` | A branch serves from it. smolvm also needs a [preview domain](#use-a-branch-in-the-browser). Production refuses `@sixb/sandboxes-local`, which would run branches on its own host |
| The sandbox factory's `auth` for a private repository | `githubApp(...)`, or `githubOAuth(...)`, which clones as the branch's creator. smolvm cannot clone with it, so production refuses that pair |
| Production's values on the worker | A branch gets the project's `.env` (`sixb env pull --env prod` writes one) and every variable `sixb.env.ts` declares that the worker's environment sets |
| A sandbox recipe without `env` | A branch runs with production's values only |
| Production's database and storage reachable from the sandbox | On Vercel, from Vercel's addresses. Use a direct connection: a pooler bound to one user (DigitalOcean's pools) refuses the branch's role |
| Bun 1.4.2+ in the sandbox | Boot it from the [Sixb agent image](https://github.com/sixb-ai/sixb/tree/main/sandboxes/agent-image#use-with-a-sandbox-provider); otherwise the branch installs Bun first |
| `SIXB_APP_PUBLIC_ORIGIN` on the worker (optional) | Production's app, which every page of a branch links back to |

A branch's sandbox reaches production's database, lake and file storage, broker and queues, the git
host, the package registries, DuckDB's extensions, the project's model providers, and what
`SIXB_BRANCH_ALLOW` adds: nothing else, no private address and no cloud metadata endpoint.
`SIXB_BRANCH_ALLOW` on the worker takes a comma-separated list of `https://` origins and `host:port`
services, such as a search engine production's values point at
(`SIXB_BRANCH_ALLOW=search.shop.example:9200`). It keeps a branch, which holds production's keys,
from making live side effects outside the project's own services.

A provider of your own (storage, lake, blob storage, broker or queues) declares where it connects
on its `endpoints`, as an `https://` origin or `host:port`, and branches reach it with nothing to
allow:

```ts
import type { Broker, BranchEndpoint } from "@sixb/core/broker"

export class KafkaBroker implements Broker {
  readonly endpoints: readonly BranchEndpoint[]

  constructor(options: { readonly host: string; readonly port: number }) {
    this.endpoints = [{ name: "Kafka", url: `${options.host}:${options.port}` }]
  }
  // …
}
```

On Vercel, addresses are resolved again each time a branch's runtime starts, so after a database
failover the branch reaches the new address once its runtime restarts. A provider's host that does not resolve stops the branch, naming it; a
`SIXB_BRANCH_ALLOW` host that does not resolve is left out, with a warning on the worker.

## From code

```ts
await sixb.branches.start("feature/invoices")   // branch production's data, then run it
await sixb.branches.refresh("feature/invoices") // branch it again: what the branch wrote goes
await sixb.branches.stop("feature/invoices")    // its data stays
await sixb.branches.delete("feature/invoices")  // its sandbox and its data go
const { url } = await sixb.branches.signIn("feature/invoices") // open within a minute, signed in
```

The API has the same: `GET /api/branches`, `POST /api/branches` with `{ name }`,
`POST /api/branches/refresh`, `POST /api/branches/stop`, `DELETE /api/branches?name=…` and
`POST /api/branches/sign-in`. Each takes `can.manage(project.source)`.

- Push the branch first: a name the remote never had is refused.
- A production process branches two at a time, one per person: the next one waits.

## Use a branch in the browser

**Console › Branches** lists the branches with their state, how old their data is and who opened
each. **Open** signs you into a branch in a new tab; the menu refreshes, stops or deletes it.
Every page of a branch's app opens under a thin bar: the branch, how old its data is, and **Back to
production**.

You sign in from production only (**Open**): the one-time link works once, for you, within a minute,
and lets you in as production has you now. A branch's session lasts 4 hours at most.

A branch has an origin of its own: `<branch>.<previewDomain>` when the project names one, else its
sandbox's URL (Vercel's own domain). smolvm needs a preview domain.

```ts
source: { repository: "acme/shop", previewDomain: "shop-preview.dev" },
```

- Register a domain apart from production's: `shop-preview.dev` beside `shop.dev`, never
  `preview.shop.dev`. Production refuses a preview domain on its own site, which would hand its
  cookies to a branch's pages.
- Point a wildcard record, `*.shop-preview.dev`, at production's API server, with a wildcard
  certificate. Production forwards each host to its branch, WebSockets included.

## Limits

| When | The branch |
|---|---|
| You push | Reloads its code within about 10 seconds, and installs again when `package.json` or a lockfile changed. Its data stays |
| Nobody uses it for 20 minutes | Stops. Its data stays |
| A deploy drains its worker | Stops, and starts again on the next worker |
| Nobody opens it for 14 days | Loses its data; the next start gets production's data again |
| Its git branch is deleted | Is deleted. A merge alone deletes nothing |
| Its checkout fails | Fails with the step and its output (clone, install: 10 minutes each) |
| Vercel ends its session at your plan's limit | Stops, and says so |
| A request runs long | It has 30 s to start answering and 5 min to finish; a WebSocket lasts an hour |

Not on a branch yet: syncs and connectors, PostgreSQL connection pooling.
