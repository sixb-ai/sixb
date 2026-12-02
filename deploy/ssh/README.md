# @sixb/deploy-ssh

The SSH target for `sixb deploy`. It runs a Sixb project on a Linux server you reach over SSH, as
the account `sixb` (or the one `user` names), with Caddy serving each domain over HTTPS, and ships each release beside
the live one.

```ts
// sixb.deploy.ts
import { defineDeploy } from "@sixb/core/deploy"
import { SshTarget } from "@sixb/deploy-ssh"

export default defineDeploy({
  name: "northline",
  domain: "example.com",
  target: new SshTarget({ host: "203.0.113.10" }),
})
```

- [Deploy to a server](https://docs.sixb.ai/deployment/servers): the options and commands.
- [Host requirements](https://docs.sixb.ai/deployment/host-requirements): what a server provides.
- [Deploy from GitHub Actions](https://docs.sixb.ai/deployment/github-actions).

## How it works

The rest of this file is for working on the package. The package never sets a server up: it checks
the host requirements (`src/check/`) and ships releases.

### On the server

```
~/<name>/releases/<id>   immutable releases: code, node_modules, .sixb/dist, .env
~/<name>/current         the live release; `code` points here too
~/<name>/shared/.env     the `.env` kept on the server, for a project without a source
~/<name>/env-token       the token a deploy pulls `.env` with, for a project with one
~/<name>/deploy/         lock, uploads and run logs, release record, live slot, slot files, ctl
~/<name>/run/<slot>/     each slot's supervisor state, control requests and logs
~/<name>/desktop/        the desktop app's release for each system, which the app serves
~/.sixb/bun/<version>    Bun, shared by releases on the same version
```

- **Slots.** A deployment runs in one of two slots, blue (`web` on port 3001) and green (3011).
  Each is an instance of the template unit `~/.config/systemd/user/sixb-<name>@.service`, whose
  `ExecStart` is the slot's launcher, `deploy/<slot>`: its release's supervisor
  (`src/server/supervisor.ts`) with that release's Bun, over `deploy/<slot>.json`. Lingering starts
  the live slot at boot. Stopping a slot's service signals only the supervisor (`KillMode=mixed`),
  which gives the web server and the agents up to five minutes to finish their work; the next deploy gives
  a slot still draining ten seconds more before it takes the slot over.
- **The supervisor** restarts a process that exits, waiting `restartDelayMs` times its restart
  count up to a cap, restarts one past `maxMemory`, and rotates logs at 20 MB. A manifest with
  `holdExclusive` leaves the singletons, project scripts and workers stopped until a deploy starts
  them. A stop request with `drain` gives a service up to five minutes to finish what it runs, where a
  plain one gives it `killTimeoutMs`;
  services under `heldBack` start only when the whole deployment is restarted and `/ready` says the
  release fits the database.
- **A worker out of memory** takes nothing else down (`src/server/worker-containment.ts`). The
  supervisor gives each worker instance its own cgroup with a memory limit: `maxMemory`, or what is
  left after 750 MB for every other process, and at least half of the server for the workers
  together. It reads the server's memory when it starts, so a resized server needs a reboot and no
  deploy; a preview's unit has a limit, which counts as the server's memory, and `maxMemory` never
  gives a worker more than that. The kernel stops a worker at its limit, and the supervisor restarts
  it, once it has cleared what the worker had started, such as a shell command: that would count
  against the next one. A worker gets no swap, which would slow the server down at its limit instead.
  Workers also run at `nice 10`, and are the first to go when the whole server runs out. This needs
  cgroup v2 and the unit's `Delegate=yes`; without them workers run unlimited, and the unit's journal
  says why.
- **Routes.** Each deployment writes `/etc/caddy/sixb.d/<account>/<name>.caddy`, which the root
  Caddyfile imports. A deploy validates the whole configuration before
  `sudo systemctl reload caddy`, and puts the previous routes back when Caddy rejects the new ones.
  The app answers 502, 503 and 504 with the update page in `src/update-page.ts`. Caddy compresses
  the API's complete JSON responses; it keeps WebSockets open through a reload with
  `stream_close_delay`, so a retiring server can ask pages to reconnect.
- **`deploy/ctl`** runs the live release's server half (`src/server/cli.ts`); `status`, `logs`,
  `restart`, `start`, `stop` and `run` go through it.

### Previews

A release with a `preview` is laid out the same way in `~/<name>/previews/<namespace>/`, its units
and routes named `<name>--<namespace>`, in an account that runs nothing else (`src/layout.ts`):

- `env-token`, `shared/.env` and the lock are those of `~/<name>/`: previews share
  production's values, and deploy one at a time.
- Its slots listen on two ports between 3100 and 3999 it claims at its first deploy, in
  `deploy/ports.json` (`src/server/previews.ts`). A slot about to start takes another when its
  own is no longer free: something listens on it, or another account's routes lead to it
  (`/etc/caddy/sixb.d`), as a stopped preview's do. The runner refuses one more than `max`.
- The slot's unit carries `MemoryMax` and `CPUQuota`, which take the controllers `user@<uid>.service`
  delegates. Its processes read them as the machine they size themselves to.
- Manifests and plans are mode 0600: they hold the login of the preview's copy.
- `src/destroy.sh` takes one off under the same lock: routes, units, then files. Nothing it does is
  kept, so its processes are killed. Running it again finishes one that was cut short.

### A deploy

1. **Laptop** (`src/operations.ts`): `git archive` of the repository and each submodule, streamed
   into `deploy/incoming/`, then the plan (`src/plan.ts`) and `src/bootstrap.sh` into
   `deploy/runs/`. The bootstrap starts with `setsid`, detached from the SSH session, and the
   laptop follows its log with `tail --pid` until the RFC 7464 event that carries its exit code.
2. **Bootstrap** (`src/bootstrap.sh`): takes `deploy/lock`, unpacks the release, installs the
   pinned Bun and the dependencies, then runs the release's own runner, which inherits the lock.
3. **Runner** (`src/server/release.ts`): pulls `.env`, builds, runs `sixb check --migrate --lake`
   (stopping the live release first when `sixb db migrate --check` exits 3, storage migrations
   pending or an object type narrowed, or 4, an ontology migration run under way; its orchestrator
   stops last, so that it reads what the workers report as they stop), starts the idle
   slot, waits until it is healthy, moves the routes, moves the singletons, moves the workers, checks
   again, then makes the slot live and stops the other one. Each step that changes what serves
   records an undo; a failure runs them in reverse, which leaves the previous release serving. The
   runner reaches systemd, Caddy and the supervisors through `ReleaseHost`, which the tests fake.

   **The workers never run twice.** "Move workers" drains the live slot's workers, then starts the new
   ones, so a server and its database are sized for one set. The web server and the agents do
   overlap: people wait on them. A supervisor from a release before `drain` ignores it, and gives its
   workers `killTimeoutMs`.

   **Services the project has no work for** are left out. Only a command that loads the project
   knows, so `sixb check --migrate` writes `{ "agents": false }` to the file `SIXB_NEEDED_SERVICES`
   names, and the runner drops the `agents` service from the manifest.

   An ontology migration run only goes forward. The migrating command writes the run's id to the
   file `SIXB_MIGRATION_RUN_MARKER` names (`.sixb/migration-run-started` in the release) once the
   run is past its point of no return; the runner removes the file before the command and reads it
   after, whatever the outcome. When it is there, the undo that restarts the previous release goes,
   so a later failure leaves that release stopped until a fixed release deploys, and its unit is
   disabled, so that a reboot leaves it stopped too.

   **A previous release the database outgrew** runs its web server alone. Its workers would claim
   queued work and fail it for good. Its supervisor is that release's own, of any version, and runs
   the services its manifest lists; so before the migrations run, `stopLive` rewrites that manifest
   with the web server alone and the rest under `heldBack`. systemd, a reboot and an older `ctl`
   then find nothing else to run. When the deploy fails, `startLive` starts the unit and asks the
   web server's `/ready`, which compares the migrations the database had with those the release
   knows. If it fits, the manifest gets its services back and the unit starts over with all of them.
   If not, it stays that way until a release deploys, or until `ctl restart` finds that it fits, as
   when the database was only away: `/ready` gives the reason, and the deploy says that the database
   is newer only when that is what it reads there.

A server from before slots runs one unit, `sixb-<name>.service`. The first slot deploy adopts it as
the live slot, on the ports its manifest records, and retires it once the new slot serves.

A live release from before `web` runs `app` and `api` on two domains. The runner refuses, before it
builds, a release that would no longer serve the app's (or the lone API's), which it reads from the
live manifest's `SIXB_APP_PUBLIC_ORIGIN` or `SIXB_API_PUBLIC_ORIGIN` (`src/server/browser-domain.ts`).

### Testing

`bun test deploy/ssh/tests` runs the unit tests: the rollout against a fake server
(`release.test.ts`), the bootstrap with stand-in tools, the probe and its judge, the supervisor.
`tests/server.e2e.ts` deploys Northline to a real server and drives it through the CLI:

```bash
SIXB_DEPLOY_TEST_HOST=203.0.113.10 SIXB_DEPLOY_TEST_DOMAIN=example.com \
  bun test ./deploy/ssh/tests/server.e2e.ts
```
