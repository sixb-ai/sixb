# Deployment

A deployed Sixb project runs as several services, such as the API, your app, and background workers, that share one configuration and the same persistent providers.

There are two ways to run them:

- **[Deploy to a server](servers.md)** with `sixb deploy`. Describe the deployment in `sixb.deploy.ts`, and the CLI sends each commit to a Linux server you reach over SSH, then runs and routes every service for you, without downtime. It can also [deploy from GitHub Actions](github-actions.md) on every push.
- **Run the services yourself** on the platform of your choice, as the rest of this page describes.

Either way, start by preparing your configuration.

## Prepare your configuration

Use shared [infrastructure providers](../infrastructure/overview.md) for storage, datasets, files, and events. In-memory providers cannot share state between production processes, and production services refuse to start on in-memory storage or an in-memory broker.

Configure [authentication](../auth/authentication.md), and provide the same project ID, credentials, and OAuth encryption key to each service. Keep these settings in your deployment environment.

## Configure public origins

Set the public addresses of the API and your app:

```bash
export SIXB_API_PUBLIC_ORIGIN=https://api.example.com
export SIXB_APP_PUBLIC_ORIGIN=https://app.example.com
```

Origins contain only the scheme, host, and optional port, with no path. They configure browser access and authentication redirects; they are separate from the host and port a process binds to. Without `SIXB_APP_PUBLIC_ORIGIN`, the API admits no browser app, which suits a deployment that runs the API alone.

Serve these public origins over HTTPS. The app connects to the API; it does not serve API routes itself.

To open [shared links](../auth/shared-access.md#open-links-on-a-domain-of-their-own) on a domain of their own, set `SIXB_SHARE_PUBLIC_ORIGIN` for the API and the app server, such as `https://share.example.com`. Its proxy sends `/api/*` and `/ws/*` to the API and every other path to the app, and keeps the request's `Host` header: a shared session's cookies belong to that domain alone, so its pages reach the API through it.

If your pages show another site in an `<iframe>`, set `SIXB_APP_FRAME_ORIGINS` for the app server as well; see [Embed another site](../apps/overview.md#embed-another-site).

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
| `bun sixb serve api` | Serve the HTTP API, WebSockets, and API docs. |
| `bun sixb serve app` | Serve your app, with its built-in pages. |
| `bun sixb serve orchestrator` | Run cron schedules, dispatch event-triggered work, start [workers](#workers) as work waits, and keep the project healthy. |

`app` serves the built bundle without loading `sixb.config.ts`, so it needs only the API's public origin, not the project's secrets or database access.

Keep the orchestrator running even when the project has no schedules: it delivers events that could not be delivered when they were saved, repairs triggers and agent turns that were lost, purges expired records, and requests lake cleanup. It starts every worker, [lake cleanup](../datasets/overview.md#storage-maintenance) and [ingested changes](../datasets/ingestion.md) included, so no worker is a service of its own. Stopping, it lets its workers finish what they hold, which takes up to about a minute: give it as long as the API before your process manager kills it.

In development, `bun sixb dev` starts these services together. Use the separate commands in production so your process manager can restart and scale them independently.

## Workers

The orchestrator starts a worker when work waits: one process for one kind of work at one size, which exits once it has had nothing to do for 30 seconds. Five syncs, six pipelines and five workflows queued together run at once when they fit, and the rest as workers free up.

By default, workers run as child processes of the orchestrator, on its machine. Each takes its size's CPU and memory (`small` is 1 CPU and 2 GB) from a budget: every CPU of the machine, or of the orchestrator's container, and its memory less a quarter (at least 1 GB, or half of a machine under 2 GB, and at most 4 GB) kept for the orchestrator, the API and the database. A machine too small for that still runs one worker at a time, held to what it can spare. Set the budget with `@sixb/workers-local`:

```ts
import { LocalWorkers } from "@sixb/workers-local"

export const sixb = createSixb({
  workers: new LocalWorkers({ maxCpu: 6, maxMemoryGb: 24 }),
})
```

When the budget is full, work waits, longest-waiting first, and the orchestrator makes room: workers with nothing left to do, and workers doing newer work of the same kind, finish what they hold and exit. So small pipelines don't keep passing a large one. Other kinds go on, until the waiting work has waited a minute: then newer work of every kind waits too, and the workers doing it finish what they hold and exit, until it starts. Nothing is cut off to make room. The orchestrator refuses to start when a sync or pipeline asks for a size the budget can never hold.

Stopping the orchestrator stops its workers: each lets what it holds finish for up to a minute, and hands the rest back to run again. Give the orchestrator at least 75 seconds before your process manager kills it; `sixb deploy` does. In Docker, set `stop_grace_period: 75s` and `init: true`. A worker whose orchestrator is gone drains the same way on its own.

Each process keeps its own PostgreSQL pool of up to 10 connections, workers included; a busy worker uses about 7. Allow PostgreSQL about `10 + 7 × CPUs` connections for the orchestrator and its workers, plus 10 per API replica: past PostgreSQL's default `max_connections` of 100 from about 12 CPUs. Raise `max_connections`, or lower `max` in the [PostgreSQL storage options](https://github.com/sixb-ai/sixb/tree/main/storage/pg).

While the project has [branches](branches.md), the orchestrator also keeps one branch worker running, which looks after every branch.

## Migrations

API, worker, and orchestrator processes apply storage migrations at startup. If your release step already ran them, pass `--no-migrate` or set `SIXB_SKIP_MIGRATION=1` on those processes.

PostgreSQL serializes concurrent migrations. With SQLite, run migrations separately before starting multiple processes against the same file.

## Scaling and health

API and browser services can run multiple replicas. Workers scale on their own: the orchestrator starts as many as its [budget](#workers) holds.

Run only **one orchestrator** per project. Multiple instances can duplicate work. Two orchestrators overlapping during a rollout are safe: the broker keeps one event per cron occurrence, within its window of two minutes by default, and each counts the other's workers against its budget when they share a machine.

`GET /api/status` reports whether the orchestrator keeps up: `degraded` when it stopped reporting or one of its passes keeps failing, `unknown` when it never reported, which is what a deployment with no orchestrator shows.

Configure your platform's health checks against the API:

| Endpoint | Purpose |
| --- | --- |
| `/health` | Check that the API process is alive. |
| `/ready` | Check that storage is reachable and its schema is current. Returns `503` when unavailable. |

Inspect failed runs in your app's [Console](../apps/overview.md#console), on the sync, pipeline or workflow that ran, and configure [failure notifications](../logging/overview.md#report-failures). A failed external operation may have partially completed; check its outcome before retrying.
