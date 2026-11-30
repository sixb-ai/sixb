# CLI

The Sixb CLI creates, runs, and builds projects. It can also connect to a running API to query data and run operations.

Inside a project, use `bun sixb`. To use `sixb` directly from anywhere, install the CLI:

```bash
bun add --global @sixb/cli
```

That covers signing in and every command that works with a running API. Project commands, such
as `sixb dev` and `sixb build`, run on the project's own `@sixb/project-cli`, at the version it
pins; a new project lists it. To open the agent outside a project, with `sixb` alone,
`sixb agent` or `sixb connect`, install it beside the CLI:

```bash
bun add --global @sixb/cli @sixb/project-cli
```

Use `sixb <command> --help` for command-specific arguments and options.

## Work with the agent

Run `sixb` alone to open Sixb in your terminal. Once connected to an instance, ask the agent
anything: it works in the folder you opened it in, as you, with the `sixb` commands and the data
you can see.

```bash
cd ~/work/q3-close
sixb
```

| Key | Does |
| --- | --- |
| `enter` | Send. `shift+enter` starts a new line. |
| `tab` | Where new conversations run: this computer, or the cloud. |
| `ctrl+g` twice | In a conversation, move it to this folder, or one that runs here back to the cloud. `/here` and `/cloud` do it too. |
| `shift+tab` | What the agent may do without asking: Ask first, Allow edits, Full access. In a conversation, it is your mode there, as in the app. |
| `ctrl+o` | The model, and how hard it thinks. `ctrl+t` steps through its effort levels. |
| `ctrl+l` | Open a conversation. `ctrl+n` starts a new one. |
| `ctrl+p` | Every command. Typing `/` in the composer lists them too. |
| `esc` twice | Stop the agent. |
| `ctrl+c` | Clear what you typed. On an empty composer, press it twice to quit. |

On your computer, the agent's commands run in the folder as you, with your tools and network.
They can't read your Sixb sign-in, `~/.ssh`, or `~/.aws`, and never hold a credential: the CLI
adds the run's own to its requests to your API. A conversation that runs on your computer takes
messages from you alone, and works on the computer and in the folder it started in: `sixb` open
there runs its turns. Opened from another folder or another of your computers, it says where it
works; `ctrl+g` moves it here, and only here runs its turns from then on. There, `ctrl+g` hands it
back to the cloud, from where any of your computers, or the app, can move it on again. The first
press says where it will go, and the second moves it. Quitting, or closing the terminal, stops a
turn running here: it ends interrupted, and runs again only if you retry it.
A command the agent runs in the background, such as a dev server, keeps running after its turn,
until it exits, the agent stops it, or you quit `sixb` there.

The agent also follows the folder's `AGENTS.md` (or `CLAUDE.md`), and those of the folders above it
up to the repository's root: see
[project instructions](../models/overview.md#give-it-project-instructions).

In the app, such a conversation shows its computer and folder, and whether `sixb` is open there.
A message you send from the app runs on your computer as one typed in `sixb` does, in the
permission mode the app sends it with; while `sixb` is closed, it waits for it. The place in the
conversation's header moves it between the cloud and a folder on any of your computers, as often
as you need: only the folder it works in now holds its files, and the transcript marks each move.
A conversation in the cloud shows that place once `sixb` is open on one of your computers, or
once it has run on one. Moving a waiting message to the cloud asks first, as it then runs without
the folder's files. A conversation moves only once no turn is running or waiting for your approval.

Messages from the app run only in folders you've chosen on this computer. Turn on **Messages from
the web** in `ctrl+p` to choose this one, and off again to forget it. Until then a message waits, or
you can move the conversation to the cloud. Forgetting a folder that `sixb connect` holds also ends a
turn running there. Once a folder is chosen, whoever is signed in as you can
send it messages, and the agent's commands run there without asking.

A new conversation in the app can start on your computer too, in any folder where `sixb` or `sixb
connect` takes messages now: under the message box, choose the folder from those listed for each of
your computers. It starts in the cloud until you do, and while none of them is open.

To keep a computer available without `sixb` open, such as a machine that stays on, run:

```bash
sixb connect ~/projects/notes
```

It asks once before allowing each folder for the project you're connected to, runs turns sent to
conversations in your allowed folders, one at a time per folder, and stops on `ctrl+c`, ending a
running turn as interrupted. Whatever keeps it running decides how long it stays connected. With no
folder it uses the ones you've allowed for that project; `--yes` allows those named without asking,
and `--json` prints status as JSON lines. Keep to one of `sixb` or `sixb connect` holding a folder:
each runs its own turns one at a time, not each other's.

```json
{"type":"folders","folders":["/Users/you/projects/notes"]}
{"type":"turn.started","folder":"/Users/you/projects/notes","threadId":"…","runId":"…"}
{"type":"turn.ended","folder":"/Users/you/projects/notes","threadId":"…","runId":"…","ran":true}
{"type":"session.lost","folder":"/Users/you/projects/notes","message":"…"}
{"type":"session.back","folder":"/Users/you/projects/notes"}
```

If your sign-in ends it exits with code `3`.

While a turn runs on your computer, in `sixb` or `sixb connect`, it keeps a Mac awake, on battery too.
Closing the lid still puts it to sleep, and a turn asleep for more than a minute ends interrupted.
Turn this off with **Keep computer awake during turns** in `ctrl+p`; it applies from the next turn,
and `sixb connect` reads it when it starts. On Linux and Windows, your computer's own sleep settings
apply.

From a script, `sixb agent` asks once and prints the answer:

```bash
sixb agent "Which service cases are past their response window?"
sixb agent --cloud --json "How many cases are open?" | jq -r .text
```

The answer goes to standard output and the agent's steps to standard error. `--thread <id>`
continues a conversation, from any folder. The turn runs in your mode in the conversation, unless
`--approval-mode <manual|accept-edits|auto>` names one for it. When the agent waits for your
approval, `sixb agent` asks in a terminal; with `--json` or anywhere else it exits with code `4`.
A turn that fails or is stopped, or that `sixb agent` stops following before it ends, exits with
`1`. With `--json`, an error is written to standard error as JSON.

In its own folder, with nothing else connected there, `sixb agent` runs the turn itself. Where `sixb`
or `sixb connect` is holding the conversation's folder, that runs it, and `sixb agent` follows along.
If nothing is holding it, the message waits and `sixb agent` exits with code `5`. `--detach` sends the
message and exits at once, printing the conversation's id.

## Project commands

Run these from your project root:

| Command | Purpose |
| --- | --- |
| `bun create sixb my-app` | Create a new project. |
| `sixb init [directory]` | Initialize a project in a directory. |
| `sixb dev` | Start the local API, app, and workers. |
| `sixb build` | Build the runtime and browser assets into `.sixb/dist`. |
| `sixb desktop build` | Package the deployed app as a [desktop app](../apps/desktop.md) for this machine. |
| `sixb typegen` | Generate ontology types for typed queries. |
| `sixb check` | Validate the project and check provider health. `--migrate` first does what `sixb db migrate` does, and `--lake` checks the lake too, in one load, as a deploy does. |
| `sixb run <script> [args...]` | Run a [script](../fundamentals/scripts.md) against the project; with `--deployed`, on its deployment. |
| `sixb db migrate` | Apply storage migrations, prepare declared query indexes on supported providers, and collect the values of newly unique properties. |
| `sixb db migrate --check` | Report pending storage migrations without applying them; exits `3` when there are some. |
| `sixb db prepare` | Prepare declared query indexes; schedule initial PostgreSQL backfills as maintenance. |
| `sixb lake check` | Validate dataset definitions against the lake catalog. |
| `sixb lake rejected` | Print, as JSON, the [ingested changes](../datasets/ingestion.md#where-it-runs-and-what-can-fail) refused after `ingest` answered, kept for a week. `--dataset <id>` shows one dataset's. |
| `sixb lake cleanup --dry-run` | Preview which replaced lake versions and files [retention](../datasets/overview.md#storage-maintenance) would remove; without `--dry-run`, remove them now. It keeps what `lakeMaintenance` keeps unless its flags say otherwise. |

`dev` serves the app on port 3000 and the API on 3001. The app runs even without an `app/`
folder, with its built-in pages. Backend changes restart the local stack; app changes use hot
reload. Restart manually after changing environment variables. With `--desktop`, `dev` also opens
the app in a [desktop window](../apps/desktop.md).

Common project options:

| Option | Purpose |
| --- | --- |
| `--entry <path>` | Use a different configuration file. |
| `--port <port>` | Set a serving command's port; for `dev`, the app's port, with the API on the next one. |
| `--host <host>` | Bind host. Development defaults to loopback. |
| `--api-port <port>` | Set the development API port. |
| `--outdir <path>` | Change the build output directory. |

## Production services

Each command runs one service. See [Deployment](../deployment/overview.md) for the complete setup.

| Command | Purpose |
| --- | --- |
| `sixb serve api` | HTTP API, WebSockets, and OpenAPI docs. |
| `sixb serve app` | The app. |
| `sixb serve orchestrator` | Run cron schedules, dispatch event-triggered work, and keep the project healthy. |
| `sixb serve rules` | Evaluate rules. |
| `sixb serve worker <type>` | Execute one kind of background job. |
| `sixb serve worker-group [types...]` | Run several worker types in one process. |

Worker types are `agent`, `sync`, `pipeline`, `projection`, `workflow`, `lake`, and `render`, which pictures canvas boards, [prints designed documents to PDF](../artifacts/overview.md#print-a-document-to-pdf), and [derives posters, proxies and transcripts of videos and sounds](../artifacts/overview.md#videos-and-sounds) in the project's sandboxes. Actions have no worker: they run in the process that requests them. With no types, `worker-group` selects the project's registered work, `render` among it when the project has a sandbox provider.

Public-origin flags have matching environment variables:

| Flag | Environment variable |
| --- | --- |
| `--api-public-origin` | `SIXB_API_PUBLIC_ORIGIN` |
| `--app-public-origin` | `SIXB_APP_PUBLIC_ORIGIN` |
| `--trusted-proxies` | `SIXB_TRUSTED_PROXIES` |

`sixb serve api` accepts `--trusted-proxies` to choose which proxies identify the client address; see [Run behind a proxy](../deployment/overview.md#run-behind-a-proxy).

The API requires the API and app origins. The app server, agent workers, render workers, and workers that create [download URLs](../server/overview.md#share-a-file-with-an-external-service) need the API origin. Flags override environment variables.

Schema-using services migrate storage and prepare declared query structures at startup. Unchanged query declarations are checked without rebuilding. Use `--no-migrate` or `SIXB_SKIP_MIGRATION=1` when `sixb db migrate` ran both steps in a separate release step. Initial PostgreSQL text backfills can block writes; allow maintenance time or prepare before starting the release.

## Worker options

Set concurrency for one worker or per worker type in a group:

```bash
sixb serve worker sync --concurrency 2
sixb serve worker-group sync agent --concurrency sync=2 --concurrency agent=8
```

Agent workers default to 8 concurrent jobs, lake workers to 4, render workers to 2, and other types to 1. The same per-type options work with `sixb dev`.

Set `SIXB_<TYPE>_WORKER_CONCURRENCY` to configure concurrency through the environment. Command flags take precedence. Replicas multiply the total concurrency.

Projection workers also index [vector profiles](../ontology/properties.md#configure-vector-search), making up to 4 embedding calls at once independently of `--concurrency`. Raise or lower it with `--vector-concurrency 8` or `SIXB_VECTOR_CONCURRENCY=8` on `dev`, projection workers, or worker groups containing one. Your embedding provider's rate limit is the ceiling.

Agent turns have no time or step limit: a turn runs until the agent answers or someone stops it. Set [AI limits](../models/usage-and-limits.md) to cap what a turn can spend.

When the agent [delegates](../models/overview.md#it-delegates), its sub-agents run in the same worker as its turn. Each agent worker runs up to 4 sub-agents at once, and one turn keeps up to 4 at work. Change them with `--subagent-concurrency` and `--subagent-concurrency-per-run`, or `SIXB_SUBAGENT_CONCURRENCY` and `SIXB_SUBAGENT_CONCURRENCY_PER_RUN`, on the same commands.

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

Use `--profile <name>` on a remote command to select another saved instance. For automation, set `SIXB_API_URL` and `SIXB_API_TOKEN`. Use `sixb logout` to remove the selected profile.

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
| `workflows`, `workflow-runs` | Start workflows and inspect runs. |
| `files` | Upload and download files. |
| `users` | List and search the [member directory](../auth/members.md#read-the-member-directory), for example `sixb users search ava`. |
| `artifacts` | Read, resolve and reply to comments: `sixb artifacts comments list <id>`. Render a video to MP4: `sixb artifacts export <id> --output film.mp4`. Read what is derived of a video's footage, and download its proxy or transcript: `sixb artifacts media <id> --path media/talk.mp4 --part proxy --output talk.mp4`. |
| `models` | List the project's models with their prices, and call them: text, images, speech, transcription. |
| `datasets` | Read datasets, their versions and rows, for example `sixb datasets rows orders --limit 10`. Columns your clearances don't cover are left out. |
| `syncs`, `sync-runs`, `pipelines`, `pipeline-runs` | See the syncs and pipelines you may run and their run history. Starting a run still happens in the app. |
| `api` | Send a request to any `/api/` route as the selected profile: `sixb api GET /api/project`. |

In a terminal these commands print tables and summaries; piped, or with `--json` or
`SIXB_OUTPUT=json`, they print JSON. Use scoped help for the operation you need, such as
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
| `4` | The request waits for the user's approval and did not run (Agent sandbox, or `sixb agent` outside a terminal). |
| `5` | `sixb agent` sent the message, and it waits for a computer nothing is holding. |
