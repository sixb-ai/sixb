# Deployment

A deployed Sixb project runs as several services, such as the API, your app, and background workers, that share one configuration and the same persistent providers.

There are two ways to run them:

- **[Deploy to a server](servers.md)** with `sixb deploy`. Describe the deployment in `sixb.deploy.ts`, and the CLI sends each commit to a Linux server you reach over SSH, then runs and routes every service for you, without downtime. It can also [deploy from GitHub Actions](github-actions.md) on every push.
- **Run the services yourself** on the platform of your choice, as the rest of this page describes.

Either way, start by preparing your configuration.

## Prepare your configuration

Use shared [infrastructure providers](../infrastructure/overview.md) for storage, datasets, and files. In-memory providers cannot share state between production processes, and production services refuse to start on in-memory storage.

A shared `broker`, such as `PostgresBroker` on the same database, is optional: without one, agent replies show in the app once they end, not word by word. See [Live text](../infrastructure/overview.md#live-text).

Configure [authentication](../auth/authentication.md), and provide the same project ID, credentials, and OAuth encryption key to each service. Keep these settings in your deployment environment.

## Configure public origin

Set the public address where browsers and clients reach your web server:

```bash
export SIXB_PUBLIC_ORIGIN=https://app.example.com
```

An origin contains only the scheme, host, and optional port, with no path. It configures browser access, authentication redirects, and worker callbacks; it is separate from the host and port the process binds to.

Serve this public origin over HTTPS. `sixb serve web` serves your built app and the `/api`, `/ws`, `/auth`, and `/docs` routes on it.

To call the API from a browser app served somewhere else, list that app's origin, comma-separated with any others:

```bash
export SIXB_ALLOWED_ORIGINS=https://shop.example.com
```

To open [shared links](../auth/shared-access.md#open-links-on-a-domain-of-their-own) on a domain of their own, set `SIXB_SHARE_PUBLIC_ORIGIN` on the web server, such as `https://share.example.com`. Proxy that domain straight to the web server and keep the request's `Host` header: a shared session's cookies belong to that domain alone, so its pages reach the API through it.

If your pages show another site in an `<iframe>`, set `SIXB_APP_FRAME_ORIGINS` on the web server as well; see [Embed another site](../apps/overview.md#embed-another-site).

## Run behind a proxy

The API records each client's IP address for sessions and access tokens, limits CLI login requests per address, and passes it to [actions](../actions/overview.md#know-where-the-request-came-from). Behind a reverse proxy or load balancer, it reads the client from `X-Forwarded-For`, but only the entries appended by proxies it trusts. Entries a client sends itself are ignored.

By default the API trusts proxies on loopback, private, and link-local networks. This covers a proxy on the same host (such as Caddy or nginx), Docker and Kubernetes networking, and most hosting platforms. If a proxy with a public address sits in front, such as a CDN, add its ranges:

```bash
export SIXB_TRUSTED_PROXIES=private,173.245.48.0/20,103.21.244.0/22
```

The value is a comma-separated list of IP addresses, CIDR ranges, and `private`; it replaces the default. If sessions show your proxy's address instead of the client's, that proxy is missing from the list.

## Build and validate

Build the runtime and browser assets, then validate the deployed configuration. This example runs migrations as a separate release step:

```bash
bun sixb build
bun sixb db migrate --entry .sixb/dist/sixb.config.js
bun sixb check --entry .sixb/dist/sixb.config.js
bun sixb lake check --entry .sixb/dist/sixb.config.js
```

Run these with the production provider settings. `check` verifies project configuration and provider health; `lake check` validates dataset definitions against the lake catalog. `db migrate` also refuses object type changes the stored objects don't fit: see [Changing object types](object-type-changes.md).

Run `bun sixb db migrate --check` first. On exit `3` or `4`, stop the old version before `db migrate`; once a run has started (`4`), don't start the old version again ([exit codes](object-type-changes.md#during-a-deploy)). [`sixb deploy`](servers.md) does this for you.

Deploy `.sixb/dist`, installed dependencies, and any files your application reads at runtime. Start services from the project root. Production commands use `.sixb/dist/sixb.config.js` when present; use `--entry` for a different build location.

## Start services

Run each needed command as a separate managed process or container:

| Command | Purpose |
| --- | --- |
| `bun sixb serve web` | Serve your built app, HTTP API, WebSockets, and API docs on one port (pass `--api-only` to serve the API alone). |
| `bun sixb serve orchestrator` | Run cron schedules, dispatch event-triggered work, and keep the project healthy. |
| `bun sixb serve agents` | Run the agent's turns and the agent steps of workflows. Only for a project that uses them. |
| `bun sixb serve worker` | Run all other background work: syncs, pipelines, projections, workflows, rendering, [storage maintenance](../datasets/overview.md#storage-maintenance) and [ingested changes](../datasets/ingestion.md). |

Keep the orchestrator running even when the project has no schedules: it starts what events trigger, repairs triggers that were lost, purges expired records, and requests lake cleanup.

Agents have a process of their own because someone waits on each turn: a heavy pipeline next to it doesn't slow it down.

Start the web server, then the agents and the worker, then the orchestrator. Stop them in this order too: the web server, the agents and the worker once they have finished their work, and the orchestrator last, a few seconds later, so that it reads what they reported as they stopped.

In development, `bun sixb dev` starts these services together. Use the separate commands in production so your process manager can restart and scale them independently.

## Migrations

Two versions of your project don't run side by side when the new one brings storage migrations: stop every process of the old one first, the orchestrator last. [`sixb deploy`](servers.md) does this for you.

Every service applies storage migrations at startup. If your release step already ran them, pass `--no-migrate` or set `SIXB_SKIP_MIGRATION=1` on those processes.

PostgreSQL serializes concurrent migrations. With SQLite, run migrations separately before starting multiple processes against the same file.

## Memory

A process sizes its dataset engine, and how many pipelines and syncs it runs at once, from the memory it can use:

- **In a container with a memory limit**: all of it. Run one service per container.
- **Otherwise**: a third of the machine's, so that the services fit on one server.

When another number of Sixb processes share that memory, set `SIXB_HOST_PROCESSES` to it on each one: `1` for workers alone on their server, for example. [`sixb deploy`](servers.md) does this for you, and gives the worker its own [memory limit](servers.md#services).

The worker also uses the temporary directory of its system, for the rows of a dataset that have to wait for others while its objects are updated, and for the index of a large dataset's rows while a new version is compared with it (up to 150 bytes a row, for each projection that runs). Give it as much room as your largest dataset, on a disk rather than a `tmpfs`, or set `TMPDIR` to a directory that has it. [`sixb deploy`](servers.md) sets it to `/var/tmp`, since `/tmp` is a `tmpfs` on Debian 13.

## Database connections

Each process opens at most a fixed number of PostgreSQL connections, set by its service:

| Service | Connections |
| --- | --- |
| `serve web` | 8 |
| `serve orchestrator` | 6 |
| `serve agents` | 6 |
| `serve worker` | 12 |
| Each `sixb dev --branch` | 6 |
| Each [deployed preview](servers.md#deploy-previews-of-git-branches): 4 processes of 6 | 24, and 36 during a push |
| Anything else (`sixb dev`, scripts) | 20 |

Add up the processes, and count the old ones while a deploy replaces them: [`sixb deploy`](servers.md) starts the new web server and agents beside the old ones, which finish what they run for up to 5 minutes. The orchestrator and the worker are never doubled.

| Services | Connections | During a deploy |
| --- | --- | --- |
| web, orchestrator | 14 | 22 |
| web, orchestrator, worker | 26 | 34 |
| web, orchestrator, agents, worker | 32 | 46 |
| web, orchestrator, agents, 2 worker instances | 44 | 58 |

Previews and `sixb dev --branch` connect to production's database, where [their data](branches.md) is: count them beside production's processes, whose worker opens up to 8 more while it makes copies. Beside production's 46:

| Managed PostgreSQL | Connections | Room for |
| --- | --- | --- |
| 2 GB | 47 | Production alone |
| 4 GB | 97 | 1 preview, and 1 person on `sixb dev --branch` |
| 8 GB | about 197 | 4 previews, and 5 people on `sixb dev --branch` |

On a larger database, give a process more with `SIXB_DB_CONNECTIONS`: a worker that runs many projections, for example.

```ts
services: {
  workers: { env: { SIXB_DB_CONNECTIONS: "30" } },
},
```

- **How they divide**: 1 connection hears of queued work and live text, 1 renews leases, 2 for each lake operation at once on a PostgreSQL catalog, and the pool gets the rest. `30` gives a pool of 20 and 4 lake operations.
- **Provider options**: `PostgresStorage({ max })` and `DuckLakeStorage({ maxConcurrentOperations })` win over a service's number. With `SIXB_DB_CONNECTIONS`, a process whose options need more stops at startup and says how many to set.
- **More than 4 lake operations**: `SIXB_DB_CONNECTIONS` gives the lake 4 at most, and refuses a `maxConcurrentOperations` above it. Leave it unset and set both options: the process then opens `max`, plus 2, plus 2 for each lake operation.
- **A catalog elsewhere**: the lake's share is counted even when its catalog lives on another database. Leave `SIXB_DB_CONNECTIONS` out and set `max` to give the pool those connections.
- **Branch copies**: while it copies production's data, the worker opens up to 4 more for each copy, two copies at a time by default: 8 at most. Give it a larger budget to copy faster: with `SIXB_DB_CONNECTIONS=30`, a copy runs on 4 lanes and opens up to 10 more.
- **Live text on a branch**: with `PostgresBroker`, a branch holds up to 2 more while someone follows an agent reply or a shared artifact there, and keeps 1 of them afterwards. Leave room for them when you count branches.
- **Slow work**: transactions, searches, lists and counts leave one connection of each pool free, so opening an object and `/ready` stay fast beside them. From a pool of 4, slow searches always leave room for an edit too, and waiting edits for a list.
- **Slow agent tools**: chats go on while one's tool runs a slow search or edit, but those of several chats take turns. `SIXB_DB_CONNECTIONS: "8"` under `services.agents.env` runs up to 3 at once, and takes 4 more connections during a deploy.

Each connection's `application_name` says which service opened it, such as `sixb worker`, and `sixb worker lake` for the lake's catalog, so `pg_stat_activity` shows where they go.

### Behind PgBouncer

Use session mode, with a `default_pool_size` that holds the connections above. In transaction mode, `LISTEN` hears nothing, so workers look for queued work every second instead of starting it at once, and live text from `PostgresBroker` shows in small bursts.

PgBouncer refuses a connection that starts with settings it was not told to ignore:

```ini
ignore_startup_parameters = search_path, enable_incremental_sort, jit
```

Ignored, they no longer reach PostgreSQL, so give them to the database user. Without its `search_path`, the storage's schema, migrations succeed and everything else fails with `relation "objects" does not exist`. The two others keep searches fast.

```sql
ALTER ROLE app IN DATABASE app SET search_path = sixb;
ALTER ROLE app IN DATABASE app SET enable_incremental_sort = off;
ALTER ROLE app IN DATABASE app SET jit = off;
```

- **Timeouts**: `statementTimeoutMillis` and `idleInTransactionSessionTimeoutMillis` add `statement_timeout` and `idle_in_transaction_session_timeout` to both lists.
- **Branches**: connect the processes that create or run them to PostgreSQL directly. Never ignore `role`: a branch would act as production's user, on production's tables.

## Scaling and health

The web server, the agents and the worker can each run as several replicas. On one machine, raise their [concurrency](../cli/overview.md#worker-options) first.

Run only **one orchestrator** per project. Multiple instances can duplicate work. Two orchestrators overlapping during a rollout are safe: each cron occurrence is recorded once, so it starts one run.

A restart goes on with the events it had not finished with, and picks up what happened meanwhile. A schedule added by a deployment starts with the next event.

`GET /api/status` reports whether the orchestrator keeps up: `degraded` when it stopped reporting, when one of its passes keeps failing, or when it is more than five minutes behind on events; `unknown` when it never reported, which is what a deployment with no orchestrator shows.

Each sync, pipeline, workflow and projection takes its events at its own pace, so a slow one holds back no other. `events.target` names the one furthest behind, and `events.behind`, `events.since` and `events.missed` say how far, and whether it missed some.

Configure your platform's health checks against the API:

| Endpoint | Purpose |
| --- | --- |
| `/health` | Check that the API process is alive. |
| `/ready` | Check that storage is reachable and its schema is current. Returns `503` when unavailable. |

Inspect failed runs in your app's [Console](../apps/overview.md#console), on the sync, pipeline or workflow that ran, and configure [failure notifications](../logging/overview.md#report-failures). A failed external operation may have partially completed; check its outcome before retrying.
