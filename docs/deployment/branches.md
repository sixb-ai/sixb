# Branches next to production

Give a git branch of your project a copy of production's data, as it is when the branch is
created, and run the branch's code on it: on your computer with `sixb dev --branch`, or in a
sandbox next to production, with a preview people open. Production's data is never changed by the
framework on a branch: the branch's data lives inside production's own storage, apart from
production's, and what the branch writes stays there.

## What a branch holds

All of production's data at one moment, not narrowed to the person who creates it: every object,
marked properties included, every link and member, every dataset and uploaded file. Creating a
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
| Action effects, emails | They reach a system outside the project |
| Inbound webhooks | Providers call production |
| Cron schedules | They run only when you run one: `sixb schedules run <id>` |
| Access tokens and share links | A branch lets people in only through production's sign-in |

An action's writeback is not called on a branch either: the action
[answers in its place](../actions/overview.md#test-on-a-branch), and its edits run on that reply,
unless the run asks for the writeback with `simulate: false`.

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
| `@sixb/pg`, PostgreSQL 16+, with a login that may `CREATEROLE` | Production creates and drops each branch's role. Managed admin users such as `doadmin` may |
| `@sixb/ducklake` for datasets, and a blob storage that supports branches | They branch what they hold |
| For previews: `source`, and `@sixb/sandboxes-vercel` or `@sixb/sandboxes-smolvm` | A branch's preview serves from it. smolvm also needs a [preview domain](#use-a-branch-in-the-browser). Production refuses `@sixb/sandboxes-local`, which would run branches on its own host |
| The sandbox factory's `auth` for a private repository | `githubApp(...)`, or `githubOAuth(...)`, which clones as the branch's creator. smolvm cannot clone with it, so production refuses that pair |
| Production's values on the worker | A branch gets the project's `.env` (`sixb env pull --env prod` writes one) and every variable `sixb.env.ts` declares that the worker's environment sets |
| A sandbox recipe without `env` | A branch runs with production's values only |
| Production's database and storage reachable from the sandbox | On Vercel, from Vercel's addresses. Use a direct connection: a pooler bound to one user (DigitalOcean's pools) refuses the branch's role |
| Bun 1.4.2+ in the sandbox | Boot it from the [Sixb agent image](https://github.com/sixb-ai/sixb/tree/main/sandboxes/agent-image#use-with-a-sandbox-provider); otherwise the branch installs Bun first |
| `SIXB_APP_PUBLIC_ORIGIN` on the worker (optional) | Production's app, which every page of a branch links back to |

## Work on a branch

Signed in to production (`sixb login <production api url>`), from your project's checkout:

| I want to… | I type |
|---|---|
| Code on my local dev data | `sixb dev`, unchanged |
| Code on production's data, on a branch | `sixb dev --branch` (the current git branch), or `sixb dev --branch <name>`: creates the branch first when there is none |
| A branch's data, nothing running | `sixb branches create [name]` |
| Run it in its sandbox, from what I pushed | `sixb branches start [name]`; `sixb branches stop [name]` stops it there, its data stays |
| See what I pushed | `git push`: a started preview reloads |
| Open the preview, signed in | `sixb preview [name]`: creates and starts the branch when needed |
| Query the branch from the CLI | `sixb use <branch>`, then `sixb objects list`…; back: `sixb use production` |
| Fresh data | `sixb branches refresh [name]`: what the branch wrote goes |
| List, delete | `sixb branches`, `sixb branches delete [name]` |

## Run your code on a branch's data

```txt
$ sixb dev --branch
[SixbDev] Reading production's values…
[SixbDev] Attaching feature/churn to this computer…
[SixbDev] Copying production's data…
[SixbDev] ▰ feature/churn · production's data from just now

  app      http://localhost:3000
  api      http://localhost:3001/api

^C
[SixbDev] Handed feature/churn back: its data stays next to production.
```

When the branch's preview is started, `sixb dev --branch` also says where it is and each push it
will run once you stop:

```txt
[SixbDev] Preview: https://feature-churn-a3e71090.shop-preview.dev · paused while you run here
[SixbDev] Pushed 4975148 · the preview runs it when you stop.
^C
[SixbDev] Handed feature/churn back: its preview runs your last push again.
```

- **Your computer connects to production's services itself**, with production's values read from
  the project's env source (`sixb.env.ts`) with your own sign-in to it, kept in memory. A project
  without an env source cannot run a branch locally.
- **Reaching them is yours to set up**: an address production's database allows, or the VPN that
  reaches it. The lake and the uploaded files must be on object storage, with a DuckLake catalog in
  PostgreSQL: a lake or files on production's own disk cannot be reached from your computer. When a
  host is out of reach, `sixb dev --branch` names it.
- `sixb dev --branch` opens the app signed in as you, as production does on the preview: your
  roles apply. The link works once; `sixb preview` hands you another while the branch runs on
  your computer, and the page says so when you are signed out. `--desktop` does not open a branch.
- It needs no push and no sandbox, and creates the branch when there is none. A started preview
  pauses while your computer runs the branch, and `ctrl+c` hands it back, on your last push: push
  before you stop.
- Another computer running it is named; `--take-over` moves it to yours, and theirs stops within
  20 seconds. A refresh, a delete or a takeover stops yours, and says why. Stopping the preview
  doesn't.
- Your project's own `fetch` calls and the agent's web tools go out from your computer.
- Plain `sixb dev` stays on your local dev data, and says once when the git branch is also a
  branch next to production.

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
- While `sixb dev --branch` runs the branch on this computer, commands go to it there. While
  someone else's computer runs it, they say so and fail.
- Production signs the CLI in for you; your production sign-in never reaches the branch. A
  personal access token limited to some of your groups is refused.
- `--api-url`, `SIXB_API_URL` and `--token` always reach production.

## From code

```ts
await sixb.branches.create("feature/invoices")  // branch production's data
await sixb.branches.start("feature/invoices")   // run it in its sandbox, from what you pushed
await sixb.branches.refresh("feature/invoices") // branch it again: what the branch wrote goes
await sixb.branches.stop("feature/invoices")    // stop its sandbox: its data stays
await sixb.branches.delete("feature/invoices")  // its sandbox and its data go
const { url } = await sixb.branches.signIn("feature/invoices") // open within a minute, signed in
```

The API has the same: `GET /api/branches`, `POST /api/branches` with `{ name }`,
`POST /api/branches/start`, `/refresh`, `/stop`, `DELETE /api/branches?name=…` and
`POST /api/branches/sign-in`. Each takes `can.manage(project.source)`.

- A branch's data is ready within minutes: `data.state` reads `copying`, then `ready`, or
  `failed` with why, until it is created or refreshed again. A started branch's preview runs once
  its data is ready.
- Push the branch before you start it: a name the remote never had fails its preview, and says so.
- A production process branches two at a time, one per person: the next one waits.

## Use a branch in the browser

**Console › Branches** lists the branches with their state, how old their data is and who created
each. **New branch** creates one, and starts its preview unless you untick it. **Start** runs a
branch in its sandbox, **Open** signs you into it in a new tab; the menu refreshes, stops or
deletes it.
Every page of a branch's app opens under a thin bar: the branch, how old its data is, and **Back to
production**.

You sign in from production only (**Open**, `sixb preview`, `sixb use`): the one-time link works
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

- They rewrite the branch's data only. Production's objects, and the migrations it has run, stay.
- A change no migration covers is a warning, as in `sixb dev`: the branch starts, and the migration
  runs once you add it.
- A migration run production left open goes with the copy, and the branch finishes it on its own.
- A run that stops on the branch resumes at the branch's next start. `sixb db migrate` doesn't
  reach the branch.

## Limits

| When | The branch |
|---|---|
| You push | Its started preview reloads the code within about 10 seconds, and installs again when `package.json` or a lockfile changed. Its data stays |
| Nobody uses it for 20 minutes | Its preview stops. Its data stays |
| A deploy drains its worker | Its preview stops, and starts again on the next worker |
| Nobody uses it for 14 days | Is deleted, data and all |
| Its git branch is deleted | Is deleted. A merge alone deletes nothing |
| Its preview's checkout fails | The preview fails with the step and its output (clone, install: 10 minutes each). Its data stays |
| Vercel ends its session at your plan's limit | Its preview stops, and says so |
| A request runs long | It has 30 s to start answering and 5 min to finish; a WebSocket lasts an hour |

Not on a branch yet: syncs and connectors, PostgreSQL connection pooling.
