# Branches next to production

Run a git branch of your project on a copy of production's data: on your computer with
`sixb dev --branch`, or in a deployed preview people open. Each gets **a copy of its own**, so your local
work, a colleague's and the preview go on side by side and never meet. Sixb never changes
production's data on a branch: the copies live inside production's own storage, apart from
production's data, and what a branch writes stays in its copy.

| | Code | Data |
|---|---|---|
| Deployed preview | The commit it was deployed from | The preview's copy |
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
| Sessions, access tokens, connections, agent threads | Not taken: they stay in production |
| Run history | Not taken, except what goes on from it: the runs of telemetry projections, which say which rows are applied, and each sync's last one, which says where it stopped reading |

Production gives each copy a **database login of its own**, which reads and writes that copy and
nothing of production's. The runtime that opens the copy gets it. Refreshing the copy changes its
password, deleting it ends it.

## What is off on a branch

A branch holds production's keys, so the framework keeps its effects inside the branch. Each of
these refuses with a message that says why:

| Off | Why |
|---|---|
| Connectors, outside a [sync](#run-a-sync) | A connector would first have to declare what it reads and writes |
| Syncs of [connected accounts](../syncs/overview.md#sync-connected-accounts) | The accounts stay in production |
| Action effects, emails | They reach a system outside the project |
| Inbound webhooks | Providers call production |
| Cron schedules | They run only when you run one: `sixb schedules run <id>`. What it starts, syncs included, runs |
| Access tokens and share links | A branch lets people in only through production's sign-in |

An action's writeback is never called on a branch either: the action
[answers in its place](../actions/overview.md#test-on-a-branch), and its edits run on that reply.

Your project's own code is not stopped: a `fetch` it makes, or a client it opens with production's
values, reaches the real service.

## Set it up

Branches need production's providers to branch their data:

```ts
// sixb.config.ts
import { githubApp } from "@sixb/connector-github"

export default createSixb({
  storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),
  lakeStorage: new DuckLakeStorage({ catalog, dataPath }),
  // Optional: the project's repository, as `owner/name` on GitHub or any URL git clones.
  source: {
    repository: "acme/shop",
    auth: githubApp({
      appId: process.env.GITHUB_APP_ID!,
      privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
    }),
  },
  // …
})
```

| Needs | Why |
|---|---|
| `@sixb/pg`, PostgreSQL 16+, with a login that may `CREATEROLE` | Production creates and drops each copy's login. Managed admin users such as `doadmin` may. A database made before PostgreSQL 15 also needs `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, once |
| `@sixb/ducklake` for datasets, and a blob storage that supports branches | They branch what they hold. A PostgreSQL catalog must be on the same server as the project's database: a copy has one login for both |
| A direct connection to the database | A pooler bound to one user (DigitalOcean's pools) refuses the copy's login |
| `source` (optional) | Production reads the repository every minute: a branch deleted there is deleted here, and the Console says when a push isn't deployed. A private one takes an `auth` |

`source.auth` lets production read a private repository, and nothing more:
[create a GitHub App](../sandboxes/overview.md#repository-authentication) with Contents: Read, and
install it on the repository. Agents never get this access: theirs is the `auth` in their
[sandbox's own `source`](../sandboxes/overview.md#repository-authentication). The two can be the same
App.

`sixb serve worker` then makes the copies, beside production's other work.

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
| Deploy a preview for others | [`sixb deploy --preview <branch>`](#deploy-a-preview), or a push your CI deploys |
| Open a branch's preview, signed in | `sixb preview [name]` |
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
- It needs no push.
- Your copy runs on one computer at a time: a second one is refused, naming the first. One that
  crashed lets go within a minute.
- Your project's own `fetch` calls and the agent's web tools go out from your computer.
- Plain `sixb dev` stays on your local dev data, and says once when the git branch is also a
  branch next to production.

## Run a sync

A sync reads its source on a branch as it does in production, when you run it:

```bash
sixb syncs run import-invoices   # after `sixb use feature/churn`
```

- [An event schedule](../schedules/overview.md) starts its syncs too, after an event of the branch's
  own. Only the clock is off.
- An [incremental sync](../syncs/incremental.md) reads on from where production stopped, so you get
  what is new since the copy. Its rows and its checkpoint stay in your copy.
- The run reads the real source, with production's key. **A sync whose `read` also writes there, such
  as one that marks messages as read, does so from the branch too.**
- An `"append"` sync says to take fresh data when production ran it at the moment your copy was made:
  it would add those rows twice.

## Deploy a preview

Say [where previews run](servers.md#deploy-previews-of-git-branches) in `sixb.deploy.ts`, then
deploy a git branch:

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
  [your CI](github-actions.md#previews-of-git-branches). Its data stays from one deploy to the next.
- `sixb deploy --preview <branch> --refresh` deploys it on a new copy.
- People open it signed in, from production only: [Console › Branches](#in-the-console) or
  `sixb preview`. The link works once, for you, within a minute, and lets you in as production has
  you now. A session there lasts 4 hours at most.

## Query a branch from the CLI

`sixb use` sends the instance commands (`sixb objects`, `sixb actions`, `sixb datasets`…) to a
branch instead of production, as you, until you go back. It is the profile's choice, never git's.

```txt
$ sixb use feature/churn
Commands now go to feature/churn
Profile   : shop
Reached at: https://feature-churn-a3e71090.shop-previews.dev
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
  rest of the time they go to the deployed preview, and say so when there is none.
- Production signs the CLI in for you; your production sign-in never reaches the branch. A
  personal access token limited to some of your groups is refused.
- `--api-url`, `SIXB_API_URL` and `--token` always reach production.

## From code

```ts
const branches = await sixb.branches.list() // each with its deployment and its copies
await sixb.branches.delete("feature/invoices") // everyone's copies go
const { url } = await sixb.branches.signIn("feature/invoices") // open within a minute, signed in
```

The API has the same: `GET /api/branches`, `DELETE /api/branches?name=…` and
`POST /api/branches/sign-in`. Each takes `can.manage(project.source)`. A copy's `data.state` reads
`copying`, then `ready`, or `failed` with why, until it is asked for again.

## In the Console

**Console › Branches** lists each branch with who created it and its copies: the preview's, with the
commit it was deployed from, then those people run it on, how old their data is, what they take in
production's database and on which computer. **Open** signs you into the preview in a new tab. You
can delete anyone's copy, or the branch with all of them.

Every page of a branch's app opens under a thin bar: the branch, how old its data is, how to refresh
it, and on a preview **Back to production**.

## When the branch changes an object type

A branch starts on the shapes production's objects fit. Its own start, by `sixb dev --branch` or a
preview's deploy, checks its copy against its code as a deploy does, and runs the migrations its code adds
([Migrations](../ontology/migrations.md)):

- They rewrite its copy only. Production's objects, and the migrations it has run, stay.
- A change no migration covers is a warning, as in `sixb dev`: the branch starts, and the migration
  runs once you add it.
- A migration run production left open goes with the copy, and the branch finishes it on its own.
- A run that stops on the branch resumes at the branch's next start. `sixb db migrate` doesn't
  reach the branch.

## Limits

Each copy takes the room of production's objects in its database: datasets and uploaded files are
read in place. Nothing limits how many there are: size the database's disk for the people and the
previews you expect, and watch it as you do production's. The Console and `sixb branches` say what
each copy takes.

A copy's login opens 40 connections at most: a process takes 6, unless your `PostgresStorage` sets
its own `max`. `SIXB_DB_CONNECTIONS` and the `SIXB_…_CONCURRENCY` variables size production's
processes: a branch ignores them.

A worker makes two copies at a time, one per person: the next one waits. One that fails leaves
nothing in production's storage.

| When | What happens |
|---|---|
| You don't run it for 7 days | Your copy is deleted |
| Its preview is deployed | The preview's copy stays until you take the preview down |
| Its last copy is deleted | So is the branch. Ask for a copy again to start over |
| Its git branch is deleted | All of its copies are, when production knows the `source`. A merge alone deletes nothing |
| Someone loses `can.manage(project.source)` | Their copies are deleted |

A `pg_dump` of production's database takes the copies with it: leave them out with
`-N '*_branch_*'`. A copy a backup is reading is deleted once the backup is done.

Not on a branch yet: connectors outside a sync, connected accounts, PostgreSQL connection pooling.
