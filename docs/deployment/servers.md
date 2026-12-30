# Deploy to a server

`sixb deploy` runs your project on a Linux server you reach over SSH. You describe the deployment in `sixb.deploy.ts`. Each deploy sends the commit, builds it on the server, starts it beside the live release, and moves traffic to it once it is healthy, so a deploy never takes the project down.

## Before you start

You need:

- **A server** that meets the [host requirements](host-requirements.md): Ubuntu or Debian with systemd, Caddy, and an account you can reach over SSH. The page has a cloud-init script that sets a new server up.
- **A domain** whose DNS you control, with a record pointing at the server for the name your project is served on. Ports 80 and 443 must be open; the server gets an HTTPS certificate for each name automatically.
- **Production providers.** The services run as separate processes, so they need storage they can share, such as PostgreSQL, and [authentication](../auth/authentication.md) configured for production. See [Prepare your configuration](overview.md#prepare-your-configuration). The database can run on the server or anywhere it can reach.

Add the SSH target to the project:

```bash
bun add @sixb/deploy-ssh
```

The server runs the Bun version that `packageManager` pins in `package.json`, such as `"packageManager": "bun@1.5.0"`. A project created with `bun create sixb` pins it already.

## Describe the deployment

Create `sixb.deploy.ts` in the project root:

```ts
// sixb.deploy.ts
import { defineDeploy } from "@sixb/core/deploy"
import { SshTarget } from "@sixb/deploy-ssh"

export default defineDeploy({
  name: "shop",
  domain: "example.com",
  target: new SshTarget({ host: "203.0.113.10" }),
})
```

This serves your app and its API at `shop.example.com`, the API under `/api`. It runs the orchestrator and workers alongside them.

Preview what will run, without connecting to the server:

```bash
bun sixb deploy --dry-run
```

It lists every process with its command, address, and environment.

| Option | Purpose |
| --- | --- |
| `name` | Names the deployment on the server and in default domains. Lowercase letters, numbers, and hyphens. |
| `domain` | Parent domain for the web service when it sets no `domain` of its own: `<name>.<domain>`. |
| `target` | Where the deployment runs. |
| `env` | Environment variables for every service. This file is committed, so keep secrets in the [project's settings](#add-the-projects-settings). |
| `services` | Turn services off or adjust them. |
| `processes` | Long-running scripts of your own, supervised alongside the services. |
| `shares` | `{ domain }`: a domain of its own where [shared links](../auth/shared-access.md#open-links-on-a-domain-of-their-own) open. Point it at the server too. |
| `previews` | [Previews of git branches](#deploy-previews-of-git-branches), each on its own copy of production's data. |

Every service gets `NODE_ENV=production` and the [public origin](overview.md#configure-public-origin), so you do not set those yourself.

### The SSH target

| Option | Purpose |
| --- | --- |
| `host` | The server's hostname or IP address, or a `Host` alias from your SSH config. Use an alias to reach SSH on a port other than 22. |
| `user` | The account the deployment logs in and runs as, never `root`. Defaults to `"sixb"`. |

A server runs one deployment, with the previews of its branches beside it if you want them there.

### Services

Set `web`, `agents` or `workers` to `false` to turn it off, or pass an object to adjust a service:

```ts
export default defineDeploy({
  name: "shop",
  domain: "example.com",
  target: new SshTarget({ host: "203.0.113.10" }),
  services: {
    web: { domain: "shop.example.com" },
    agents: { concurrency: 4 },
    workers: {
      concurrency: { sync: 4 },
      process: { maxMemory: "3G" },
    },
  },
})
```

The orchestrator always runs, and cannot be turned off: it runs cron schedules, starts what events trigger, ends runs no worker will take back, repairs agent turns and approvals a crash left behind, and requests [storage maintenance](../datasets/overview.md#storage-maintenance), which runs in the worker. A worker takes back a run that lost its worker; the orchestrator ends one lost for a week, or left running by an older version. A projection run is never ended that way: a run for a newer dataset version replaces it. The worker also writes the changes [`ingest`](../datasets/ingestion.md) stores; without it they wait, and Console › Datasets › Storage shows them. `sixb deploy` warns when `workers` is off.

| Service | Settings |
| --- | --- |
| `web` | `domain`, `apiOnly` (serve the API without the app), `env`, `process` |
| `orchestrator` | `env`, `process`. It always runs as one process. |
| `agents` | `concurrency` (turns at once, 8 by default), `env`, `process`. It starts only when the project uses agents, and runs as one process. |
| `workers` | `concurrency` per [type](../cli/overview.md#production-services), `env`, `process` |

The worker has a memory limit, so a job that needs too much memory stops only the worker, which starts again. The app, the agents and the orchestrator keep running. The limit is what remains after 750 MB for each other process, and always at least half of the server: 2 GB on a 4 GB server, or 2.5 GB without agents. Set `maxMemory` on `workers` to change it. The worker also runs at a lower CPU priority, so that the app and the agent stay fast while it is busy.

`process` sets `maxMemory` (restart a process that grows past a size such as `"512M"`), `killTimeoutMs` (how long a stopping process may take; default 70000 for every service, which first waits up to 65 seconds for the Actions it is running and their effects, and 10000 for your own processes), and `restartDelayMs` (the wait before restarting a process that exited, growing with each restart; default 1000). For `workers` and your own processes, `instances` runs several copies.

### Your own processes

Run a script of your own next to the services, restarted like them if it exits:

```ts
processes: {
  "price-feed": { entrypoint: "scripts/price-feed.ts", args: ["--live"] },
},
```

It runs with Bun from the project directory and gets the same environment as the services.

## Check the server

```bash
bun sixb deploy check
```

It checks every [host requirement](host-requirements.md) and where each domain points, changes nothing, and says what to do about each problem. `sixb deploy` runs the same checks first, and stops before uploading anything when one would make the deploy fail.

## Add the project's settings

To keep them in one place across your team and servers, use [environment variables from Doppler](environment-variables.md#deploy). A deploy then writes the server's `.env` for you, and you can skip the rest of this section.

Otherwise, secrets and connection strings, such as `DATABASE_URL`, API keys, and anything else you keep out of the repository, go in `~/<name>/shared/.env` on the server. Create it readable only by the deploy account, then edit it:

```bash
ssh sixb@203.0.113.10 'mkdir -p ~/shop/shared && install -m 600 /dev/null ~/shop/shared/.env'
ssh -t sixb@203.0.113.10 'nano ~/shop/shared/.env'
```

Every release reads this one file, so `sixb deploy restart` applies an edit. Without a [source](environment-variables.md), a deploy never replaces it, even when the repository has a `.env`.

## Deploy

Commit your changes, then deploy:

```bash
bun sixb deploy
```

Only committed files are sent, with submodules at their recorded commits. Uncommitted changes and ignored files stay on your machine. `--ref <branch|tag|commit>` deploys something other than the checked-out commit.

A deploy:

1. Checks the server.
2. Unpacks the commit into its own `releases/<id>` folder, then installs the pinned Bun and the dependencies.
3. [Writes `.env`](environment-variables.md#deploy) into the release if the project has a source, and runs `sixb build` (carrying one generation of hashed browser chunks forward, so open tabs never `404`).
4. Runs `sixb check --migrate --lake` from the new release: it brings the storage schema up to date, checks every provider, checks the lake's datasets, and tells the deploy whether the project uses agents.
5. Starts the new release beside the live one, on its own ports, without what runs only once: the orchestrator, the workers and your processes. It waits for the API's `/ready`, and fails if a process exits in its first seconds.
6. Moves Caddy's routes to the new release, then the orchestrator and your processes.
7. Moves the workers: the previous ones finish what they run, for up to five minutes, then the new ones start. Queued work waits meanwhile, and a run that takes longer starts again on the new workers.
8. Checks the services again, then lets the previous web server and agents finish their requests and turns for up to five minutes before it stops them. A deploy within those minutes gives it ten more seconds.

Any failure before the routes move leaves the live release serving; a failure after that moves everything back. Either way, the deploy says what failed. The server runs the deploy, so closing your laptop or losing the connection doesn't stop it: `sixb deploy status` shows the release once it ends. Two deploys of the same project never overlap; the second waits for the first.

A release with storage migrations is the exception: the live release was built for the schema before them, so it stops while they run, and the new release starts cold once they're done. The cutover takes as long as the migrations and the new release's start, usually seconds. A [narrowed object type](object-type-changes.md) stops the live release the same way, while the deploy checks the stored objects against it. Once an [ontology migration](../ontology/migrations.md) run has started, the deploy only goes forward: a later failure leaves the previous release stopped until you deploy a fix.

A failure after the services stopped starts the previous release's web server again, then the rest if `/ready` says the release still fits the database. If the database was already migrated, only the web server runs:

- People can open the app and read, but saving a change or running an action can fail.
- The agents, the workers, the orchestrator and your processes stay stopped, through a reboot too. The work they had queued waits, instead of failing on a database they don't know.
- The deploy says so. Fix the new release and deploy again: that starts everything. To go back to the previous release, restore a backup from before the migration, then deploy its commit.

If the database was away, `/ready` can't say either, and only the web server runs too. The deploy gives the reason. Once the database answers, deploy again, or run `sixb deploy restart`: it asks `/ready` again and starts the rest if the release fits. A release deployed with an older version restarts its web server only: deploy again.

Without a `web` service, nothing says whether the release still fits, so it stays stopped.

## Deploy previews of git branches

`sixb deploy --preview <branch>` runs a pushed branch at an address of its own, on a
[copy of production's data](branches.md): what people do there never reaches production.

```ts
export default defineDeploy({
  name: "shop",
  domain: "example.com",
  target: new SshTarget({ host: "203.0.113.10" }),
  previews: {
    target: new SshTarget({ host: "203.0.113.10", user: "sixb-previews" }),
    domain: "shop-previews.dev",
  },
})
```

| Option | Purpose |
| --- | --- |
| `target` | Where previews run: production's server or another one, always under [an account of their own](host-requirements.md#an-account-for-previews). A branch's code can read what its account can, so production's account is refused. |
| `domain` | Each preview opens at `<branch>.<domain>`. Register a domain apart from production's, and point `*.<domain>` at the previews' server. |
| `max` | How many run at once (default 3). One more is refused, and names those that run. |
| `limits` | What one preview may use of the machine: `memory` (default `"2G"`) and `cpu`, in cores. A push builds, and runs the old and the new release side by side, each within them. |

Deploy production once with `previews` in the file, then:

| Command | What happens |
| --- | --- |
| `sixb deploy --preview <branch>` | Production copies its data for the branch, the first time. The branch's last commit you have runs on the copy, and production signs people into it. The next deploys keep the copy, with what was written to it. |
| `sixb deploy --preview <branch> --refresh` | Takes the preview down, then deploys it on a new copy. |
| `sixb deploy --destroy-preview <branch>` | Takes the preview off the server and deletes its copy. |

A preview runs the services of the file, one process each, without your own `processes` nor
production's `concurrency`, with [production's values](branches.md#what-a-branch-runs-with). [Deploy previews from GitHub Actions](github-actions.md#previews-of-git-branches)
on every push.

Previews open connections on production's database: size it with
[Database connections](overview.md#database-connections).

## Operate the deployment

| Command | Purpose |
| --- | --- |
| `sixb deploy status` | Show each process with its memory, CPU, and restarts, and the deployed commit. |
| `sixb deploy logs [service]` | Print recent log lines. `--follow` keeps printing; `--tail <lines>` sets how many (default 100). |
| `sixb deploy restart [service]` | Restart one service, or all of them. `stop` and `start` work the same way. |
| `sixb run --deployed <script>` | Run a one-off [script](../fundamentals/scripts.md) on the deployment, with its environment. |

Add `--preview <branch>` to act on a preview. `sixb deploy status` lists those that run.

A process that exits is restarted automatically, and the services start when the server boots, without anyone logging in.

To return to an earlier release, deploy its commit with `--ref`. Storage migrations are not reversed, and neither are ontology migrations: the older commit is checked against the stored objects like any other, so one from before a rename, or one that requires a property a migration removed, is refused ([Changing object types](object-type-changes.md)).

## Next steps

- [Deploy from GitHub Actions](github-actions.md) on every push.
- [Host requirements](host-requirements.md): what a server provides, with a cloud-init script.
- The [Northline example](https://github.com/sixb-ai/sixb/tree/main/examples/northline#deploy) deploys this way, with PostgreSQL and Redis.
