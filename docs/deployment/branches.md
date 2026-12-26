# Branches next to production

Run a git branch of your project on a copy of production's data: on your computer with
`sixb dev --branch`, or in a preview people open. Each gets **a copy of its own**, so your local
work, a colleague's and the preview go on side by side and never meet. Sixb never changes
production's data on a branch: the copies live inside production's own storage, apart from
production's data, and what a branch writes stays in its copy.

| | Code | Data |
|---|---|---|
| Preview | What you pushed | The preview's copy |
| `sixb dev --branch` | Your local files | Your own copy |

## What a copy holds

All of production's data at one moment, not narrowed to the person who asks for it: every object,
marked properties included, every link and member, every dataset and uploaded file. Asking for one
takes `can.manage(project.source)`: grant it only to people trusted with all of it.

| Data | In a copy |
|---|---|
| Objects (`@sixb/pg`) | Copied into a schema of production's database, owned by a database login of its own |
| Datasets (`@sixb/ducklake`) | A catalog of its own beside production's. It reads production's files in place and writes its own to a folder of its own |
| Uploaded files | Read from production's storage in place; new ones go to a folder of its own |
| Sessions, access tokens, connections, agent threads, run history | Not taken: they stay in production |

Production gives each copy a **database login of its own**, which reads and writes that copy and
nothing of production's. The runtime that opens the copy gets it. Refreshing the copy changes its
password, deleting it ends it.

## What is off on a branch

A branch holds production's keys, so the framework keeps its effects inside the branch. Each of
these refuses with a message that says why:

| Off | Why |
|---|---|
| Connectors and syncs | A connector would first have to declare what it reads and writes. A branch reads what production ingested |
| Action effects, emails | They reach a system outside the project |
| Inbound webhooks | Providers call production |
| Cron schedules | They run only when you run one: `sixb schedules run <id>` |
| Access tokens and share links | A branch lets people in only through production's sign-in |

An action's writeback is never called on a branch either: the action
[answers in its place](../actions/overview.md#test-on-a-branch), and its edits run on that reply.

Your project's own code is not stopped: a `fetch` it makes, or a client it opens with production's
values, reaches the real service. On `@sixb/sandboxes-smolvm`, a branch goes out through its host,
so it also reaches that host's private network and its cloud's metadata endpoint: give that host
nothing production's values don't already grant.

## Set it up

Branches need production's providers to branch their data. Previews also need the project's
repository and a sandbox provider that keeps a branch's code away from production's host:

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
| `@sixb/pg`, PostgreSQL 16+, with a login that may `CREATEROLE` | Production creates and drops each copy's login. Managed admin users such as `doadmin` may. A database made before PostgreSQL 15 also needs `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, once |
| `@sixb/ducklake` for datasets, and a blob storage that supports branches | They branch what they hold. A PostgreSQL catalog must be on the same server as the project's database: a copy has one login for both |
| For previews: `source`, and `@sixb/sandboxes-vercel` or `@sixb/sandboxes-smolvm` | A branch's preview serves from it. smolvm also needs a [preview domain](#use-a-branch-in-the-browser). Production refuses `@sixb/sandboxes-local`, which would run branches on its own host |
| The sandbox factory's `auth` for a private repository | `githubApp(...)`, or `githubOAuth(...)`, which clones as the branch's creator. smolvm cannot clone with it, so production refuses that pair |
| Production's values on the worker | A branch gets the project's `.env` (`sixb env pull --env prod` writes one) and every variable `sixb.env.ts` declares that the worker's environment sets |
| A sandbox recipe without `env` | A branch runs with production's values only |
| Production's database and storage reachable from the sandbox | On Vercel, from Vercel's addresses. Use a direct connection: a pooler bound to one user (DigitalOcean's pools) refuses the copy's login |
| Bun 1.4.2+ in the sandbox | Boot it from the [Sixb agent image](https://github.com/sixb-ai/sixb/tree/main/sandboxes/agent-image#use-with-a-sandbox-provider); otherwise the branch installs Bun first |
| `SIXB_PUBLIC_ORIGIN` on the worker (optional) | Production's web origin, which every page of a branch links back to |

## What a branch runs with

**Production's values**: there is nothing to fill in for a branch. `sixb dev --branch` reads them from
the project's source as you, and a deployed preview on its server, as production does. So whoever may
push a branch or run one locally is trusted with them.

| | On a branch |
|---|---|
| Database, and a lake's catalog in PostgreSQL | At production's address, with the copy's own login: the user your values name is never used |
| Uploaded files and the lake's | With production's storage key. Sixb writes in `<basePath>-branches/` and `<dataPath>-branches/` only |
| Models | With production's key: what an agent does on a branch is paid for |
| A variable your branch adds | Production has no value for it yet: the branch names it and starts, and only what needs it fails. Set it with `sixb env set <NAME> --env prod` |

## Work on a branch

Signed in to production (`sixb login <production api url>`), from your project's checkout:

| I want to… | I type |
|---|---|
| Code on my local dev data | `sixb dev`, unchanged |
| Code on production's data | `sixb dev --branch` (the current git branch), or `sixb dev --branch <name>` |
| Take fresh data for it | `sixb dev --branch --refresh`: what you wrote to your copy goes |
| A preview of what I pushed, signed in | `sixb preview [name]`: creates and starts it when needed |
| Update the preview | `git push`: a started one reloads |
| Create, start or stop a preview | `sixb branches create\|start\|stop [name]` |
| Fresh data for the preview | `sixb branches refresh [name]`: what it wrote goes |
| Query the branch from the CLI | `sixb use <branch>`, then `sixb objects list`…; back: `sixb use production` |
| List branches and their copies, delete one | `sixb branches`, `sixb branches delete [name]`: everyone's copies go with it |

## Run your code on production's data

```txt
$ sixb dev --branch
[SixbDev] Reading production's values…
[SixbDev] Opening your copy of feature/churn…
[SixbDev] Copying production's data…
[SixbDev] ▰ feature/churn · production's data from just now

  app      http://localhost:3000
  api      http://localhost:3000/api

^C
[SixbDev] Your copy of feature/churn stays next to production: run `sixb dev --branch feature/churn` to go on with it.
```

- The first run makes your copy, within minutes; the next ones open it again, with what you wrote.
  Nobody else runs on it, and the branch's preview goes on beside it.
- **Your computer connects to production's services itself**, with
  [production's values](#what-a-branch-runs-with), read from the source
  [`sixb.env.ts`](environment-variables.md) names with your own sign-in to it, and kept in memory: you
  need access to `prod` there. A project without a source cannot run a branch locally. Your `.env`
  stays `sixb dev`'s, except for the `SIXB_…` variables, which set Sixb itself.
- **Reaching them is yours to set up**: an address production's database allows, or the VPN that
  reaches it. The lake and the uploaded files must be on object storage, with a DuckLake catalog in
  PostgreSQL: a lake or files on production's own disk cannot be reached from your computer. When a
  host is out of reach, `sixb dev --branch` names it.
- It opens the app signed in as you, as production does on the preview: your roles apply. The link
  works once; `sixb preview --local` hands you another, and the page says so when you are signed
  out. `--desktop` does not open a branch.
- It needs no push and no sandbox.
- Your copy runs on one computer at a time: a second one is refused, naming the first. One that
  crashed lets go within a minute.
- Your project's own `fetch` calls and the agent's web tools go out from your computer.
- Plain `sixb dev` stays on your local dev data, and says once when the git branch is also a
  branch next to production.

## Deploy a preview

A project [deployed to a server](servers.md#deploy-previews-of-git-branches) can deploy its previews
too, from its own CI, rather than run them in a sandbox:

```txt
$ sixb deploy --preview feature/churn
Copying production's data…
Deploying the preview of feature/churn 4f1c2ab09d3e to ssh sixb-previews@203.0.113.10
…
Preview of feature/churn deployed
  app  https://feature-churn-a3e71090.shop-previews.dev
```

- It runs like production: the same services, built and supervised the same way, until
  `sixb deploy --destroy-preview <branch>`. It never sleeps, and never expires.
- A push updates it only when something deploys it: put that in
  [your CI](github-actions.md#previews-of-git-branches).
- Nobody signs in at its address: **Open** in Console › Branches, or `sixb preview`, lets you in as
  production has you.
- Production needs no `source` and no sandbox provider for these. Its workers make the copies.
- `sixb branches start`, `stop` and `refresh` are for previews in a sandbox: on a deployed one, they
  say which `sixb deploy` command to run.

## Query a branch from the CLI

`sixb use` sends the instance commands (`sixb objects`, `sixb actions`, `sixb datasets`…) to a
branch instead of production, as you, until you go back. It is the profile's choice, never git's.

```txt
$ sixb use feature/churn
Commands now go to feature/churn
Profile   : shop
Reached at: https://feature-churn-a3e71090.shop-preview.dev
Signed in : until 18:40, then again on its own
$ sixb objects list --type order
→ feature/churn
{"objects":[{"primaryId":"ord-1","properties":{"status":"shipped"}}, …]}
$ sixb use production
Commands go to shop again
```

- Every command says where it goes on stderr while it isn't production; `--json` output stays the
  command's alone.
- While `sixb dev --branch` runs the branch on this computer, commands go to your copy there. The
  rest of the time they go to the preview, and say so when it doesn't run.
- Production signs the CLI in for you; your production sign-in never reaches the branch. A
  personal access token limited to some of your groups is refused.
- `--api-url`, `SIXB_API_URL` and `--token` always reach production.

## From code

```ts
await sixb.branches.create("feature/invoices")  // its preview gets a copy of production's data
await sixb.branches.start("feature/invoices")   // run it in its sandbox, from what you pushed
await sixb.branches.refresh("feature/invoices") // a new copy: what the preview wrote goes
await sixb.branches.stop("feature/invoices")    // stop its sandbox: its data stays
await sixb.branches.delete("feature/invoices")  // its sandbox and everyone's copies go
const { url } = await sixb.branches.signIn("feature/invoices") // open within a minute, signed in
```

The API has the same: `GET /api/branches`, `POST /api/branches` with `{ name }`,
`POST /api/branches/start`, `/refresh`, `/stop`, `DELETE /api/branches?name=…` and
`POST /api/branches/sign-in`. Each takes `can.manage(project.source)`.

- Each branch lists its `copies`. One is ready within minutes: its `data.state` reads `copying`,
  then `ready`, or `failed` with why, until it is asked for again. A started preview runs once its
  copy is ready.
- Push the branch before you start it: a name the remote never had fails its preview, and says so.
- A branch worker makes two copies at a time, one per person: the next one waits.

## Use a branch in the browser

**Console › Branches** lists each branch's preview with its state, how old its data is and who
created it, then the copies people run it on. **New branch** creates one, and starts its
preview unless you untick it. **Start** runs a preview in its sandbox, **Open** signs you into it in
a new tab; the menu refreshes, stops or deletes it.
Every page of a branch's app opens under a thin bar: the branch, how old its data is, and **Back to
production**.

You sign into a preview from production only (**Open**, `sixb preview`, `sixb use`): the one-time link works
once, for you, within a minute, and lets you in as production has you now. A branch's session
lasts 4 hours at most.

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

## When the branch changes an object type

A branch starts on the shapes production's objects fit. Its own start, `sixb dev --branch` or its
preview, checks its copy against its code as a deploy does, and runs the migrations its code adds
([Migrations](../ontology/migrations.md)):

- They rewrite its copy only. Production's objects, and the migrations it has run, stay.
- A change no migration covers is a warning, as in `sixb dev`: the branch starts, and the migration
  runs once you add it.
- A migration run production left open goes with the copy, and the branch finishes it on its own.
- A run that stops on the branch resumes at the branch's next start. `sixb db migrate` doesn't
  reach the branch.

## Limits

Each copy takes the room of production's objects in its database: datasets and uploaded files are
read in place. Its login opens 40 connections at most: a process takes 6, unless your
`PostgresStorage` sets its own `max`. `SIXB_DB_CONNECTIONS` and the `SIXB_…_CONCURRENCY` variables
size production's processes: a branch ignores them.

| When | The branch |
|---|---|
| You push | Its started preview reloads the code within about 10 seconds, and installs again when `package.json` or a lockfile changed. Its data stays |
| Nobody uses it for 20 minutes | Its preview stops. Its data stays |
| A deploy drains its worker | Its preview stops, and starts again on the next worker |
| You don't run it for 7 days | Your copy is deleted |
| Nobody uses it for 14 days | Is deleted, with all of its copies |
| Its git branch is deleted | Is deleted, with all of its copies. A merge alone deletes nothing |
| Someone loses `can.manage(project.source)` | Their copies are deleted |
| Its preview's checkout fails | The preview fails with the step and its output (clone, install: 10 minutes each). Its data stays |
| Vercel ends its session at your plan's limit | Its preview stops, and says so |
| A request runs long | It has 30 s to start answering and 5 min to finish; a WebSocket lasts an hour |

A `pg_dump` of production's database takes the copies with it: leave them out with
`-N '*_branch_*'`. A copy a backup is reading is deleted once the backup is done.

Not on a branch yet: syncs and connectors, PostgreSQL connection pooling.
