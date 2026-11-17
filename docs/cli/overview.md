# CLI

`sixb` runs, builds and deploys a Sixb project, and works with a running API: query data and run
operations.

A project installs it as the `@sixb/sixb` package, which a new project already lists. Run it with
`bun sixb`, or through the project's scripts such as `bun dev`:

```bash
bun sixb dev
bun sixb objects list --type Customer
```

Outside a project, for CI or a deployed instance, install the CLI alone; it has no dependencies:

```bash
bun add --global @sixb/cli
```

It runs API, account and help commands itself. In a project, it hands every other command to the
project's `sixb`, at the version the project pins.

Use `sixb <command> --help` for command-specific arguments and options.

## Run the agent on your computer

A conversation can run on your computer, in a folder you choose, through the
[desktop app](../apps/desktop.md#run-the-agent-on-this-computer) or `sixb connect`. The agent's
commands run in the folder as you, with your tools and network. They can't read your Sixb sign-in,
`~/.ssh`, or `~/.aws`, and never hold a credential: the CLI adds the run's own to its requests to
your API. A command the agent runs in the background, such as a dev server, keeps running after its
turn, until it exits, the agent stops it, or what runs the folder stops.

The agent also follows the folder's `AGENTS.md` (or `CLAUDE.md`), and those of the folders above it
up to the repository's root: see
[project instructions](../models/overview.md#give-it-project-instructions).

In the app, such a conversation shows its computer and folder, and whether that folder is running
now. A message you send from the app waits until it is, then runs in the permission mode the app
sends it with. The place in the conversation's header moves it between the cloud and a folder on
any of your computers, as often as you need: only the folder it works in now holds its files, and
the transcript marks each move. Moving a waiting message to the cloud asks first, as it then runs
without the folder's files. A conversation moves only once no turn is running or waiting for your
approval.

Messages run only in folders you've allowed on that computer. Once a folder is allowed, whoever is
signed in as you can send it messages, and the agent's commands run there without asking.

To keep a computer available without the desktop app, such as a machine that stays on, run:

```bash
bunx @sixb/sixb@latest connect ~/projects/notes
```

It asks once before allowing each folder for the project you're connected to, runs turns sent to
conversations in your allowed folders, one at a time per folder, and stops on `ctrl+c`, ending a
running turn as interrupted. Whatever keeps it running decides how long it stays connected. With no
folder it uses the ones you've allowed for that project; `--yes` allows those named without asking,
and `--json` prints status as JSON lines. Keep to one of the desktop app or `sixb connect` holding a
folder: each runs its own turns one at a time, not each other's.

```json
{"type":"folders","folders":["/Users/you/projects/notes"]}
{"type":"turn.started","folder":"/Users/you/projects/notes","threadId":"…","runId":"…"}
{"type":"turn.ended","folder":"/Users/you/projects/notes","threadId":"…","runId":"…","ran":true}
{"type":"session.lost","folder":"/Users/you/projects/notes","message":"…"}
{"type":"session.back","folder":"/Users/you/projects/notes"}
```

If your sign-in ends it exits with code `3`. `sixb connect --forget <folder>` takes a folder back, and
connects nothing; with `--json` it prints `{"type":"forgotten", …}`. Forgetting one that
`sixb connect` holds also ends a turn running there.

While a turn runs on your computer, it keeps a Mac awake, on battery too. Closing the lid still
puts it to sleep, and a turn asleep for more than a minute ends interrupted, keeping the steps it
finished: send `continue` to go on from there.
`sixb connect --no-keep-awake` lets the computer sleep. On Linux and Windows, your computer's own
sleep settings apply.

## Project commands

Run these from your project root:

| Command | Purpose |
| --- | --- |
| `bun create sixb my-app` | Create a new project. |
| `sixb dev` | Start the local API, app, and workers. |
| `sixb dev --branch [name]` | Run your local code on [your own copy of production's data](../deployment/branches.md#work-on-a-branch), for a git branch (default: the current one), with [production's values](../deployment/branches.md#what-a-branch-runs-with). Your computer must reach production's database and storage. `--refresh` takes a new copy first. |
| `sixb branches` | List the branches next to production with their copies: whose each is, its data's age, and where it runs. `delete [name]` deletes one with everyone's copies; it asks first unless `--yes`. |
| `sixb preview [name]` | Open a branch's [deployed preview](../deployment/branches.md#deploy-a-preview) in your browser, signed in. `--local` opens the one `sixb dev --branch` runs on this computer. |
| `sixb use <branch>` | Send the [instance commands](#query-and-operate) to a branch instead of production, until `sixb use production`; `sixb use` alone says where they go. [More](../deployment/branches.md#query-a-branch-from-the-cli). |
| `sixb build` | Build the runtime and browser assets into `.sixb/dist`. |
| `sixb desktop build` | Package the deployed app as a [desktop app](../apps/desktop.md) for this machine. |
| `sixb desktop release` | Build, sign and publish the desktop app to the deployment, for this machine's system. |
| `sixb desktop status` | Show which desktop app version the deployment serves. |
| `sixb typegen` | Generate the types of your ontology and [user attributes](../auth/members.md#add-what-your-project-knows). |
| `sixb check` | Validate the project and check provider health. `--migrate` first does what `sixb db migrate` does, and `--lake` checks the lake too, in one load, as a deploy does. |
| `sixb run <script> [args...]` | Run a [script](../fundamentals/scripts.md) against the project; with `--deployed`, on its deployment. |
| `sixb db migrate` | Apply storage migrations, prepare declared query indexes on supported providers, and collect the values of newly unique properties. |
| `sixb db migrate --check` | Report pending storage migrations and [object type changes](../deployment/object-type-changes.md) without applying them. Exits `0` when the stored objects fit, `1` when they don't, `3` when the services must stop first (storage migrations or a narrowing), and `4` while a migration run is under way. |
| `sixb db prepare` | Prepare declared query indexes; schedule initial PostgreSQL backfills as maintenance. |
| `sixb lake check` | Validate dataset definitions against the lake catalog. |
| `sixb lake rejected` | Print, as JSON, the [ingested changes](../datasets/ingestion.md#where-it-runs-and-what-can-fail) refused after `ingest` answered, kept for a week. `--dataset <id>` shows one dataset's. |
| `sixb lake cleanup --dry-run` | Preview which replaced lake versions and files [retention](../datasets/overview.md#storage-maintenance) would remove; without `--dry-run`, remove them now. It keeps what `lakeMaintenance` keeps unless its flags say otherwise. |

`dev` serves the app and the API on port 3000, the API under `/api`. The app runs even without an `app/`
folder, with its built-in pages. Backend changes restart the local stack; app changes use hot
reload. Restart manually after changing environment variables. With `--desktop`, `dev` also opens
the app in a [desktop window](../apps/desktop.md).

Common project options:

| Option | Purpose |
| --- | --- |
| `--entry <path>` | Use a different configuration file. |
| `--port <port>` | Set the HTTP port (default: `3000`). |
| `--host <host>` | Bind host. Development defaults to loopback. |
| `--outdir <path>` | Change the build output directory. |

## Production services

Each command runs one service. See [Deployment](../deployment/overview.md) for the complete setup.

| Command | Purpose |
| --- | --- |
| `sixb serve web` | Unified web server: built app, HTTP API, WebSockets, and OpenAPI docs on one port (`--api-only` serves the API without the app). |
| `sixb serve orchestrator` | Run cron schedules, dispatch event-triggered work, and keep the project healthy. |
| `sixb serve agents` | Run the agent's turns and the agent steps of workflows. |
| `sixb serve worker` | Run all other background work: syncs, pipelines, projections, workflows, storage maintenance and rendering. |

`sixb serve worker` starts the types of work your project has:

| Type | Runs |
| --- | --- |
| `sync`, `pipeline`, `projection`, `workflow` | The ones your project defines. |
| `lake` | [Storage maintenance](../datasets/overview.md#storage-maintenance) and [ingested changes](../datasets/ingestion.md). |
| `render` | With a sandbox provider: pictures of canvas boards, [documents printed to PDF](../artifacts/overview.md#print-a-document-to-pdf), and [posters, proxies and transcripts of videos and sounds](../artifacts/overview.md#videos-and-sounds). |
| `branches` | With providers that can branch their data: the copies of production that [branches](../deployment/branches.md) run on. |

Actions have no worker: they run in the process that requests them.

Public-origin flags have matching environment variables:

| Flag | Environment variable |
| --- | --- |
| `--public-origin` | `SIXB_PUBLIC_ORIGIN` |
| `--trusted-proxies` | `SIXB_TRUSTED_PROXIES` |

`sixb serve web` accepts `--trusted-proxies` to choose which proxies identify the client address; see [Run behind a proxy](../deployment/overview.md#run-behind-a-proxy).

The web server, the agents, and a worker that renders or creates [download URLs](../server/overview.md#share-a-file-with-an-external-service) need `SIXB_PUBLIC_ORIGIN`. Flags override environment variables.

Schema-using services migrate storage and prepare declared query structures at startup. Unchanged query declarations are checked without rebuilding. Use `--no-migrate` or `SIXB_SKIP_MIGRATION=1` when `sixb db migrate` ran both steps in a separate release step. Initial PostgreSQL text backfills can block writes; allow maintenance time or prepare before starting the release.

## Worker options

Set how many jobs run at once, per type for the worker:

```bash
sixb serve agents --concurrency 4
sixb serve worker --concurrency sync=2 --concurrency pipeline=1
```

`sixb serve agents` runs 8 turns at once by default. The worker runs 4 `lake` jobs, 2 `render` jobs, 2 `branches` copies, and one of each other type, or more when its providers allow it:

| Type | Default with `sixb serve worker` |
| --- | --- |
| Pipelines, syncs | One per operation the [dataset storage](https://github.com/sixb-ai/sixb/tree/main/storage/ducklake#runtime-and-connections) runs at once: 2 for a lake with a PostgreSQL catalog, up to 4 with more [connections](../deployment/overview.md#database-connections) and [memory](../deployment/overview.md#memory) |
| Workflows | With PostgreSQL, its connection pool less 2: 4, from a pool of 6 of the worker's [12 connections](../deployment/overview.md#database-connections) |
| Projections | With PostgreSQL, half of the workflows, at most 2 per core: 2 |

`sixb dev` takes the same `--concurrency <type>=<count>`, with `agent=<count>` for the agent's turns. With `sixb deploy`, set [`concurrency`](../deployment/servers.md#services) in `sixb.deploy.ts`. Each replica runs that many.

The orchestrator indexes [vector profiles](../ontology/properties.md#configure-vector-search) and conversations for search, and checks on video generations, up to 8 at once. An embedding call the provider refuses over its rate limit waits and is sent again.

Agent turns have no time or step limit: a turn runs until the agent answers or someone stops it. Set [AI limits](../models/usage-and-limits.md) to cap what a turn can spend.

When the agent [delegates](../models/overview.md#it-delegates), its sub-agents run in the same process as its turn. Each process runs up to 4 sub-agents at once, and one turn keeps up to 4 at work. Change them with `--subagent-concurrency` and `--subagent-concurrency-per-run`, or `SIXB_SUBAGENT_CONCURRENCY` and `SIXB_SUBAGENT_CONCURRENCY_PER_RUN`, on `sixb serve agents` and `sixb dev`.

## Environment variables

Keep a project's values in one place. See [Environment variables](../deployment/environment-variables.md).

| Command | Purpose |
| --- | --- |
| `sixb env init [project]` | Upload `--dev <file>` and `--prod <file>` to the source. Given a Doppler project, it writes `sixb.env.ts`; without one, it uses the source `sixb.env.ts` names and fills in its empty `vars: {}`. |
| `sixb env pull` | Write `.env` from the source. |
| `sixb env set <name> --env <dev\|prod>` | Set one value, from a hidden prompt or standard input. |
| `sixb env status` | Show which variables have values, without showing them. |

## Deploy commands

Run these from a project with a `sixb.deploy.ts`. See [Deploy to a server](../deployment/servers.md).

| Command | Purpose |
| --- | --- |
| `sixb deploy` | Deploy the committed `HEAD`, or `--ref <ref>`. `--dry-run` shows what would run. |
| `sixb deploy check` | Check the server against the [host requirements](../deployment/host-requirements.md). |
| `sixb deploy status` | Show the running processes and the deployed commit. |
| `sixb deploy logs [service]` | Print recent log lines; `--follow` keeps printing. |
| `sixb deploy restart [service]` | Restart services. Also `stop` and `start`. |

## Connect to an instance

Sign in to an API and save it as a profile:

```bash
sixb login https://api.example.com --profile production
sixb status
sixb profile list
sixb profile use production
```

For an authenticated API, login opens the browser for approval and signs the CLI in as you. The sign-in renews itself while you use it and ends after the API's idle timeout (30 days by default) without use. It appears in your sessions on **Settings › Personal** in the app, and `sixb logout` signs it out. Use `--token-stdin` to supply an existing token without browser approval. A local API with authentication disabled needs no token.

Use `--profile <name>` on a remote command to select another saved instance. For automation, set `SIXB_API_URL` and `SIXB_API_TOKEN`. Use `sixb logout` to remove the selected profile. In a project, with none of these, commands talk to the project's `bun sixb dev` at `http://localhost:3000`.

A profile's instance commands go to production unless [`sixb use <branch>`](../deployment/branches.md#query-a-branch-from-the-cli) sends them to a branch. Each command then names it on stderr, `→ feature/churn`, never in `--json` output.

## Query and operate

Remote commands use the selected API and its permissions:

```bash
sixb project show
sixb ontology list
sixb objects inspect Invoice inv-1
sixb objects get-by Customer email ada@example.com
```

| Command group | Purpose |
| --- | --- |
| `objects` | Read, search, and query objects, or find one by a [unique property](../ontology/properties.md#unique-values). |
| `telemetry` | Read current and historical values. |
| `actions`, `action-runs` | Request actions and inspect runs. |
| `workflows`, `workflow-runs` | Start workflows, inspect runs, and cancel one: `sixb workflow-runs cancel <id>`. |
| `files` | Upload and download files. |
| `users` | List and search the [member directory](../auth/members.md#read-the-member-directory), for example `sixb users search ava`. |
| `artifacts` | [Publish a folder as an artifact, or download one to change it](../artifacts/overview.md#publish-from-the-command-line): `sixb artifacts publish <folder>`, `sixb artifacts pull <id> <folder>`. [See it as its readers do](../artifacts/overview.md#check-what-a-reader-sees): `sixb artifacts check <id>`. Read, resolve and reply to comments: `sixb artifacts comments list <id>`. Render a video to MP4: `sixb artifacts export <id> --output film.mp4`. Read what is derived of a video's footage, and download its proxy or transcript: `sixb artifacts media <id> --path media/talk.mp4 --part proxy --output talk.mp4`. |
| `models` | List the project's models with their prices, and call them: text, images, speech, transcription. |
| `datasets` | Read datasets, their versions and rows, for example `sixb datasets rows orders --limit 10`. Columns your clearances don't cover are left out. |
| `syncs`, `sync-runs`, `pipelines`, `pipeline-runs` | See the syncs and pipelines you may run and their run history, and start one: `sixb syncs run <id>`, `sixb pipelines run <id>`. |
| `schedules` | Run a cron schedule now: `sixb schedules run <id>`. |
| `threads`, `memory` | Read the agent's conversations, find earlier ones with `sixb threads search <text>`, and read or save its memory. |
| `shares` | List, create and revoke [share grants](../auth/shared-access.md). |
| `logs`, `activity`, `connectors` | Read project logs and activity, and a connector's accounts. |

These commands return JSON. Use scoped help for the operation you need, such as
`sixb objects --help`.

## Tokens and service accounts

Create and revoke credentials from a profile signed in with `sixb login`:

```bash
sixb tokens create "Local script" --expires-in 30d
sixb tokens list
sixb tokens revoke token-id

sixb service-accounts create "Finance integration" --id finance-integration --group finance-team
sixb service-accounts tokens create finance-integration "Production" --expires-in 30d
```

Use `--group` to select permitted groups and `--expires-in` or `--expires-at` to set expiration. Tokens are shown only when created. Service-account commands need a [membership policy](../auth/members.md#manage-members) with the `serviceAccounts` operation.

Creating a token requires that sign-in. A personal access token, whether passed with `--token`, set in `SIXB_API_TOKEN`, or saved with `--token-stdin`, can list and revoke tokens and manage service accounts but cannot create tokens, so no token can produce one with more access or a later expiry than its own. Service-account tokens cannot manage credentials at all.

Use `--json` for machine-readable output from profile and credential commands. See [Members & service accounts](../auth/members.md) for the access model.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success or help. |
| `1` | Command or runtime failure. |
| `2` | Invalid arguments. |
| `3` | API failure. |
| `4` | The request waits for the user's approval and did not run (Agent sandbox). |
