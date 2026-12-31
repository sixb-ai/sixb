# Changelog

Sixb packages are versioned independently. Each release entry names the packages that shipped.

## Unreleased

### Breaking changes

- A sandbox's `auth` is now part of its `source`, beside the repository it gives access to. What it
  grants is the same ([Repository authentication](docs/sandboxes/overview.md#repository-authentication)):

  ```diff
   new VercelSandboxFactory({
  -  source: { type: "git", url, access: "write" },
  -  auth: app,
  +  source: { type: "git", url, access: "write", auth: app },
   })
  ```

  With `resolve`, return it in the `source`: each repository can have its own. Sixb refuses to start
  while `auth` is in the old place.
- Code that calls `resume()` on a Vercel or boxd factory with `resolve` passes `requestCredentials`,
  as with a static source that has an `auth`: `[]` when the repository needs none. Agents already do.

### Highlights

- `source` in `sixb.config.ts` takes the `auth` that reads the project's private repository
  ([Branches](docs/deployment/branches.md#set-it-up)):

  ```ts
  source: { repository: "acme/shop", auth: githubApp({ appId, privateKey }) }
  ```

  It works in a project without a sandbox, and never uses the GitHub account of someone who created a
  branch.
- Deleting a git branch deletes its copies when `source` is a private GitHub repository. GitHub
  refused every read of one ("Duplicate header"), so they stayed: a person's until it went unused for
  7 days, a deployed preview's until the preview was taken down.
- `githubApp()` sets a GitHub App up once: pass it to a connector's `auth.app`, and as the `auth` of
  the project's `source` and of a sandbox's. Import it, and `githubOAuth()`, from `@sixb/connector-github`. The
  `@sixb/connector-github/sandbox` import keeps working.
- `githubOAuth({ whenNotConnected: "fallback" })` lets members who have not connected GitHub work as
  the App's bot. By default their run still fails.

### Upgrade notes

- If `source` in `sixb.config.ts` names a private repository, add `auth` to it: the sandbox's `auth`
  no longer reads it. Until you do, branches still run, but the copies of a deleted git branch stay: a
  person's until it goes unused for 7 days, a deployed preview's until you take the preview down. The
  Console also doesn't say when a preview is behind.
- Opening the connection of a suspended member, or of someone who is not one, fails with
  `connector.authorization_invalid` instead of `connector.not_found`, so code that turns to another
  account for a person who has none doesn't do it for them. It says so whether or not they had
  connected one. A connector the project doesn't register fails with
  `connector.configuration_invalid`.

## 2026-12-31 — Sixb 0.2.20

0.2.20 rebuilds the Console around what fails, what runs and why, and runs agents in a process of their
own, so heavy background work no longer slows a chat down. You publish artifacts from the command line,
look at any past state of one before you restore it, and name members before they sign in. It needs
Bun 1.5.0.

### Breaking changes

- Sixb needs Bun 1.5.0 or later. Run `bun upgrade`, and set `"packageManager": "bun@1.5.0"` in your
  project's `package.json`: a server you deploy to runs the version it names.
- The Agent image `ghcr.io/sixb-ai/sixb-agent:1.5.0` has Bun 1.5.0. If your agents work in a
  repository that uses Sixb, move their sandboxes to it before you upgrade Sixb there: `sixb` does
  not start on the Bun of earlier images.
- `sixb.users.list()`, `useUsers()`, `GET /api/users` and `sixb users list` now include people who have
  not signed in yet. Pass `status: "active"` for the previous list.
- The comments of an artifact are under `sixb.artifacts.comments`. Rename the methods in your code:

  | Before | Now |
  | --- | --- |
  | `artifacts.listComments(id)` | `artifacts.comments.list(id)` |
  | `artifacts.addComment(id, input)` | `artifacts.comments.create(id, input)` |
  | `artifacts.resolveComment(id, commentId)` | `artifacts.comments.resolve(id, commentId)` |
  | `artifacts.resolveComment(id, commentId, false)` | `artifacts.comments.reopen(id, commentId)` |
  | `artifacts.deleteComment(id, commentId)` | `artifacts.comments.delete(id, commentId)` |

- A restore point is named by `r` and its revision, such as `"r12"`, and a number is now a version:

  | Before | Now |
  | --- | --- |
  | `artifacts.restore(id, 12)` | `artifacts.restore(id, "r12")` |
  | `artifacts.getRestorePoint(id, 12)` | `artifacts.getVersion(id, "r12")` |
  | `/api/artifacts/{id}/restore-points/12` | `/api/artifacts/{id}/versions/r12` |

  `artifacts.restore(id, 12)` still compiles, and now restores version 12.

### Highlights

- Agents run in a process of their own, `sixb serve agents`, so a heavy pipeline or sync no longer slows
  a chat down. `sixb serve worker` runs all other background work in one process.
- `sixb deploy` no longer runs two sets of workers at once: the old ones finish what they run, for up
  to five minutes, then the new ones start. A deploy needs less memory, and as many database
  connections as before.
- With `sixb deploy`, a worker that runs out of memory stops alone. Each one has its own memory limit,
  and the app and the orchestrator keep running while it restarts. Before, the whole deployment could
  stop with it. Workers also give way to the app when the server's CPU is busy.
- Publish a folder or a file as an artifact from the command line, and download one to change it
  ([Publish from the command line](docs/artifacts/overview.md#publish-from-the-command-line)):

  ```bash
  sixb artifacts publish work/q3-review --kind document --title "Q3 operating review"
  sixb artifacts pull art_k3m9q2x7tp work/q3-review
  ```

  - The folder remembers its artifact, so publishing it again updates that one. Changes others made to
    a document, a canvas or a video meanwhile are merged with yours.
  - It opens what it published in a headless browser and prints what a reader would find wrong.
    `sixb artifacts check <id>` does it alone.
  - The Agent publishes with the same command: its `publish_artifact` and `open_artifact` tools are
    gone. What it publishes shows in the chat while its turn still runs.
- Look at any past state of an artifact before you restore it, from its **History**. Your own edits are
  in it too, and it keeps the last 50 restore points instead of 20. A version you created can be
  restored as well ([Look back and restore](docs/artifacts/overview.md#look-back-and-restore)).
- Edit a comment or a reply you wrote on an artifact.
- Show an artifact's preview on a page of your own with `ArtifactPreview` from `@sixb/app`, as its card
  in the gallery shows it: `<ArtifactPreview artifactId={plan.id} />`. It takes every kind of artifact
  and fills the box you put it in
  ([Show its preview](docs/apps/overview.md#show-its-preview)).
- A project's app loads less JavaScript and CSS before its first page. Its CSS targets Chrome and Edge
  111, Firefox 114 and Safari 16.4, no newer than Tailwind CSS 4 already needs.
- `sixb dev` reads `app/layout.tsx` again once you fix an error it threw, without a restart.
- `RedisBroker` sends commands as they come instead of one after another, so many callers publish
  several times faster, most of all when Redis is on another machine.
- The Console takes the whole window, with a sidebar of its own that is always there: icons in a
  smaller window, a menu on a phone. It looks the same in every project, and leads back to the page
  you came from. Settings stays inside your app. See [Console](docs/apps/overview.md#console).
- The Console opens on an **Overview**: what fails and since when, what runs now and how long it
  usually takes, and the last 24 hours. The sidebar marks the page of whatever
  fails.
- Connectors, syncs, datasets, pipelines, projections, workflows and actions are lists by folder, each
  beside its last 24 hours of runs. Filter one to what runs or fails. Select a row to see its error,
  its latest runs and its logs without leaving the list.
- `GET /api/runs/active` lists every run under way, and `GET /api/runs/day` how the last 24 hours went
  for each sync, pipeline, projection, workflow, action or webhook.
- **Object types › Map** replaces the Console's Graph: every type under the one it belongs to, in an
  area for its folder. Point at a type to see its links, or open it to see what it links to. It stays
  readable with a hundred types.
- The Console shows where data comes from: from the connector to the object type, with the step that
  failed marked. It is on syncs, datasets, projections and object types.
- **Datasets › Storage** replaces the Console's Lake health page: what each dataset takes, the largest
  first.
- The Console's Logs page shows the last 24 hours as bars, with warnings and errors marked: click one to
  go to its time. Lines are named by what wrote them, and a message a run repeats is one row. Select a
  line for its fields, its error's stack, the rest of its run, and when it was written before.
- **Cancel run** stops a sync, a pipeline or a projection, as it already did a workflow: from the
  Overview, the list's panel or the run's page. A run that is already saving its rows finishes. In code
  and over HTTP too ([Cancel a run](docs/syncs/overview.md#cancel-a-run)).
- **Run again** applies a projection's dataset version once more after a run that failed or was
  cancelled, even when the dataset does not change. Also as `sixb.projections.runs.retry(runId)` and
  `POST /api/projection-runs/:runId/retry`.
- Searching objects or members for a text with a comma works. It answered 422.
- **Console › Schedules** lists what starts work, on a timer or on an event, with when it is next and
  **Run now**. `GET /api/schedules` lists them over HTTP.
- Logs search and filter over everything they keep, not only the lines on screen: `search`, `levels`,
  `from` and `to` on `GET /api/logs` and in `@sixb/client/logs`. `GET /api/logs/day` counts the last 24
  hours by level.
- A failed run writes its error as the last line of its logs, with its stack. Credentials and URLs in it
  are removed.
- Copy a link to one board or section of a canvas, from the button by its name. The link opens the
  canvas zoomed to it. Copied from an opened board, it opens that board
  ([Write a canvas](docs/artifacts/overview.md#write-a-canvas)).
  - The page's address names the board or section you select, or the board you open. On a canvas you can
    only read, a click on a board's name selects it too.
  - A link anyone can open takes `?part=` and `&open=1` too, for every kind of artifact.
- Name someone before they sign in: `sixb.users.add({ email })`, or an invitation, adds a `pending`
  member you can assign work to at once. They keep their ID when they sign in, and adding them gives no
  access ([Name someone before they sign in](docs/auth/members.md#name-someone-before-they-sign-in)).
- Declare what else you know about members, such as a job title or a manager, with
  `createSixb({ users: { attributes } })`. Every profile carries them, typed. Your code, `oidc({ attributes })`,
  or an administrator with the new `editProfiles` operation fills them in
  ([Add what your project knows](docs/auth/members.md#add-what-your-project-knows)).
- **Settings › Members** opens much faster in a project with many members.
- Upload your picture in **Settings › Personal**, and position it in its circle. Your project's blob
  storage keeps it, without the photo's metadata. Over HTTP, `PUT /api/auth/profile/avatar`.
- An action's handlers receive `user`, the person who requested the run, or `null`. `user.is(assignee)`
  and `user.inGroup(managers)` decide a rule, and `useCurrentUser()` returns the same object, so an
  action and its button can share one
  ([Know who requested the run](docs/actions/overview.md#know-who-requested-the-run)).
- A projection fills a `ref.group()` property from a column of group IDs, with
  `groupRef.fromId("team_id")` ([Point to groups](docs/projections/overview.md#point-to-groups)).
- A turn that runs on your computer goes on when its connection drops for up to about a minute. If the
  computer sleeps, the thread keeps every step the turn finished, and says which tool call may have
  run, so `continue` checks before it does it again.
- On PostgreSQL, reads through a shared link are much faster in a project with many object types, and
  through links that reach many objects.

### Upgrade notes

- Agents and the other background work are now two commands, and one worker runs every type:

  | Before | Now |
  | --- | --- |
  | `sixb serve worker-group`, `sixb serve worker <type>` | `sixb serve worker`, and `sixb serve agents` for agents |
  | `SIXB_AGENT_WORKER_CONCURRENCY` | `sixb serve agents --concurrency <count>` |
  | `SIXB_<TYPE>_WORKER_CONCURRENCY` | `sixb serve worker --concurrency <type>=<count>` |
  | `services.workers.types` | Remove it |
  | `services.workers.concurrency.agent` | `services.agents.concurrency` |

  The old ones stop with an error that names the new one. `sixb deploy` starts the agents without a
  change to `sixb.deploy.ts`, in a project that uses them. A project that runs its own processes has
  to add `sixb serve agents`: no turn runs without it.
- Settings under `services.workers` no longer reach the agents. Repeat the `env` they need, and
  `process.maxMemory`, under `services.agents`.
- A chat that runs during this upgrade gets about a minute to finish: the previous release decides
  that. From the next deploy on, it gets five.
- `serve agents` takes 6 PostgreSQL connections, so a deployment's four services take 32 instead of 26,
  and still 46 during a deploy. A preview takes 24 instead of 18, and 36 during a push. See
  [Database connections](docs/deployment/overview.md#database-connections).
- `sixb deploy` limits each worker's memory: what is left after 750 MB for each other process, and at
  least half of the server for the workers together. `services.workers.process.maxMemory` sets another
  limit. A worker that reaches it now stops at once, where one past `maxMemory` used to finish its
  runs first; another attempt takes them up. See [Services](docs/deployment/servers.md#services).
- If your project sets `SIXB_HOST_PROCESSES` and uses `sixb deploy`, remove it from the workers'
  environment. A worker would divide its own limit by it, and plan for less memory than it has.
- Pages under `/console` no longer render inside your `app/layout.tsx`. Three things to check:
  - A page of yours that replaces a Console page loses the providers of your layout. Wrap the page in
    the ones it needs.
  - Colors and fonts set on an element of your layout no longer reach the Console. Set them on
    `:root` and `.dark` in `app/globals.css`.
  - Code in your layout that handled the Console, such as its margins, can go. Settings still uses
    `SectionNav` and `useCurrentSection()`.
- Run `sixb db migrate`. PostgreSQL gets the migrations `162` to `167` and SQLite `146` to `151`, for
  edited comments, artifact history, cancelled pipelines, the steps of agent runs and members who have
  not signed in. `sixb deploy` runs them for you.
- During the upgrade, a pipeline a worker of the previous release runs can still write its step's rows
  after it is cancelled.
- An update to a document or a video over HTTP that is based on an older revision is merged, as a
  canvas's already was. Send `baseFiles`, the files of that revision, so it always can be: without them
  it answers `artifact_moved` when Sixb no longer keeps the revision.
- What one run of the Agent uploads is limited to 10 GiB in all.
- The Console's Graph and Lake health pages are gone. `/console/graph` opens the Map, and
  `/console/lake-health` opens Storage.
- `?part=<board>` and `artifact:…#<board>` used to open a canvas's board over its canvas. They now open
  the canvas zoomed to it. Add `&open=1` to the page's address to open the board.

### Fixes

- Ontology migrations on SQLite work with the SQLite 3.54 that Bun 1.5.0 has on Linux. Earlier
  versions of Sixb store edited properties as text there: upgrade Sixb before Bun if you use
  `SqliteStorage` and have a migration to run.
- On PostgreSQL, a chat no longer waits for the slow tool of another chat.
- On PostgreSQL, a NUL character in what a command printed no longer loses the Agent's turn.
- On PostgreSQL, a project whose database has a hyphen in its name can branch.
- A turn that runs on your computer can read images and PDFs again.
- A text file opened in the browser shows its accents: it now says it is UTF-8.
- `RedisBroker` names the command that timed out, instead of saying the connection closed.
- `@sixb/sandboxes-apple-container` waits until a command has all of its input. A command that stops
  reading early is judged by its exit code, no longer killed.

### Package versions

- `0.2.18`: `@sixb/core`, `@sixb/server`, `@sixb/app`, `@sixb/sixb`, `@sixb/agent`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/branch-worker`,
  `@sixb/lake-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`,
  `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.2.17`: `@sixb/client`, `@sixb/cli`, `@sixb/ducklake`, `create-sixb`.
- `0.2.16`: `@sixb/deploy-ssh`.
- `0.2.15`: `@sixb/ui`.
- `0.2.14`: `@sixb/sandboxes-boxd`, `@sixb/sandboxes-local`.
- `0.2.7`: `@sixb/broker-redis`.
- `0.2.5`: `@sixb/auth-oidc`, `@sixb/sandboxes-azure`.
- `0.2.2`: `@sixb/connector-sftp`, `@sixb/desktop`, `@sixb/sandboxes-apple-container`.
- `0.2.1`: `@sixb/auth-magic-link`.

## 2026-12-28 — Sixb 0.2.19

0.2.19 adds computed properties, which take their value from the others of their object, and
references to your project's groups, so one role can show each team its own objects. It adds a Procore
connector, and fixes two problems of 0.2.18: large loads of links that slowed down on PostgreSQL, and
datasets with a column named `block` or `file` that could not be read.

### Highlights

- Declare a value that follows from the object's other properties, such as a line's total, with
  `computed` ([Computed properties](docs/ontology/computed-properties.md)). Sixb stores it at each
  write, so you read, sort and filter by it like any other property:

  ```ts
  computed: ({ p, when }) => [
    computed("amount", p.quantity.times(p.unitPrice).round(2)),
    computed("size", when(p.quantity.gte(decimal("100")), "bulk", "retail")),
  ]
  ```

  - Actions, projections and `upsert` can't write one. A formula that reads a marked property has to
    declare its markings.
  - When a formula is added or changes, the deploy computes the value of every stored object again.
    It needs a migration only to replace values your actions wrote, and the deploy says which.
  - The Console shows each formula on its object type, and in a value's lineage what it read.
- Name a team on an object with `ref.group()`, and match the reader's own with `currentGroups()`, in
  a query or in a role's condition. One role then serves every team
  ([Show each team its own objects](docs/auth/authorization.md#show-each-team-its-own-objects)):

  ```ts
  can.view(Ticket).where((ticket) => ticket.p.team.in(currentGroups()))
  ```

  - `groupRef(support)` builds the value, and Actions and workflows take groups as parameters. The
    Console picks, shows and filters them by name.
  - `sixb.users.listGroups()`, `GET /api/groups` and `sixb users groups` list the project's groups.
    `sixb.users.list({ group })`, `useUsers` and `sixb users list --group <id>` list a group's
    members.
  - `sixb check` counts the objects that still name a group your code removed.
- Work with Procore through the new
  [`@sixb/connector-procore`](connectors/procore/README.md): companies, projects, project stages,
  project roles and the company directory. It signs in as the app's service account or as each user
  who connects, keeps to Procore's rate limits, and receives webhook events.
- On PostgreSQL, a large load of links through the SDK no longer slows down with each batch, as it did
  in 0.2.18 until the database had analyzed the table.
- An edit or an Action takes two fewer round trips to PostgreSQL.
- `@sixb/ducklake`: a dataset that has a column named `block` or `file` can be read again. 0.2.18
  refused it.
- `sixb check` and `sixb db migrate --check` say what a deploy does to the stored objects: which
  migrations apply to each type, and which properties it computes again.

### Upgrade notes

- On PostgreSQL, run `sixb db migrate`. The migration, `161-link-override-indexes`, rebuilds two
  indexes and holds the table of link edits while it runs. SQLite has no new migration.
- `can.view(project.users)` now also shows the project's groups and who is in each.

### Package versions

- `0.2.17`: `@sixb/core`, `@sixb/server`, `@sixb/app`, `@sixb/sixb`, `@sixb/agent`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/branch-worker`,
  `@sixb/lake-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`,
  `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.2.16`: `@sixb/client`, `@sixb/cli`, `@sixb/ducklake`, `create-sixb`.
- `0.1.0`: `@sixb/connector-procore`, new.

## 2026-12-27 — Sixb 0.2.18

0.2.18 keeps events and logs in the project's storage, so a deployment no longer needs Redis or NATS.
Projections apply a version in small commits beside your edits, and workers start queued work at once
and run several at a time. Each run of a branch has its own copy of production's data,
`sixb deploy --preview` deploys one beside production, and artifacts open in tabs beside the chat.

### Breaking changes

- Previews that run in a sandbox are gone, and `sixb deploy --preview` takes their place
  ([Deploy previews](docs/deployment/servers.md#deploy-previews-of-git-branches)). Delete your
  branches before you upgrade (`sixb branches delete <name>`): a sandbox your provider kept for one
  is no longer deleted by Sixb.
  - `sixb branches create`, `start`, `stop` and `refresh` are gone, with `sixb.branches.create`,
    `start`, `stop`, `refresh`, and `POST /api/branches`, `/start`, `/stop` and `/refresh`.
    `sixb preview` opens what is deployed.
  - `source` takes `repository` alone: remove `path`, and set `previewDomain` as `previews.domain`
    in `sixb.deploy.ts`. Its wildcard DNS record now points at the previews' server.
  - `BranchWorker` takes `concurrency` alone.
  - A sandbox provider no longer implements `ports`, `start`, `url`, `keepAlive`, `sharesHost`,
    `runsBranches`, `servesOnLoopback`, `forwardsRequestCredentials` and `destroy`.
- `sixb dev --branch --take-over` is gone: your copy is yours. `sixb preview` always opens the
  deployed preview; add `--local` to open the branch `sixb dev --branch` runs on this computer.
- `sixb.branches` lists each branch's `copies` instead of its state, `data` and `attachment`, and
  `POST /api/branches/attach` gives way to `/api/branches/copies`. A branch runs with the `sixb` of
  its own code: deploy production first, then bring the branches still open up to date with it.
- A provider that implements `Branches<T>` takes the copy's login in `create` and `open`, and the
  storage's `create` may return one.
- PostgreSQL 14 is the oldest version supported.
- Remove `maxStreamingReads` from your `DuckLakeStorage` options: it is gone.
  `maxConcurrentOperations` limits reads and writes together.
- `sixb.events.emit` takes the events alone: drop its second argument, `{ source }`.
- Remove `ontologyMaintenance.publishedOutboxRetentionMs` from `createSixb`: it is gone.
- `GET /api/status` no longer has `maintenance.outbox`: point your alerts at `status`, or at
  `events`, which says how far the orchestrator is behind and is null when events start nothing.
- `onError` contexts lose a few fields. `event.delivery.failed` no longer has `attempts` and
  `eventIds`: `eventTypes` names what was lost, and nothing tries again. `orchestrator.events.missed`
  has `target`, such as `pipeline:daily-sales`, instead of `eventType`.
- An Action's effects get at most 5,000 of the links that came or went with an object in
  `commit.changes.links`. `commit.changes.omittedLinks` counts the others, whose events are there as
  before.

### Highlights

- PostgreSQL tells idle workers of queued work, so a run starts at once instead of at the next look,
  and a run whose worker died is taken over as soon as its lease ends.
- `sixb serve` runs several pipelines and syncs at once when the lake has a PostgreSQL catalog: 2 of
  each in `serve worker-group`, up to 4 with `SIXB_DB_CONNECTIONS`.
- One run of a pipeline runs at a time: a source that changes while a run computes is read by the next
  run, instead of by one beside it that could fail and leave the output stale. Different pipelines
  still run side by side.
- Opening an object stays fast on PostgreSQL while others run slow searches or wait to edit the same
  objects: such work never takes a process's last connection.
- On PostgreSQL, edits and Actions on different objects no longer make each other fail or wait.
- A projection applies its dataset version in small commits. App edits and Actions go on between
  them, and a run that stops resumes without writing again what it had applied. An edit of an
  object a commit is writing waits for that commit: up to 1,000 rows, down to 250 once commits take
  over 2 seconds, or up to 20,000 objects that exchange unique values in a circle.
- Deleting, creating or restoring an object with hundreds of thousands of links no longer takes
  gigabytes of memory, and still commits whole. The objects a deleted one was linked to can be edited
  meanwhile.
- `sixb serve` runs several projections and workflows at once on PostgreSQL.
- Events are kept in `storage`, written in the transaction that caused them: an event exists if, and
  only if, its change does, and subscribers receive them in one order without missing any. They are
  kept for 2 days, up to 256 MB, or 2 GB while the orchestrator has not read them.
- Each sync, pipeline, workflow and projection takes its events at its own pace: one that is slow or
  keeps failing holds back no other. Only a trigger that has to be retried loses its place in line.
  `GET /api/status` and the Console name the one furthest behind.
- A browser that follows events or logs is no longer disconnected by a large write: it receives them
  at its own pace, and is closed only once it takes nothing for 30 seconds.
- The logs shown in the Console are kept in `storage` too, for 30 days: they survive a restart.
- `broker` is optional. It carries only the agent's live text and shared editing, and defaults to
  an `InMemoryBroker`. Production roles still refuse in-memory storage.
- `PostgresBroker` from `@sixb/pg` shows agent replies as they are written, and edits to a shared
  artifact, across processes with PostgreSQL alone: `broker: new PostgresBroker(storage)`. Redis and
  NATS keep working.
- Each run of a branch has a copy of production's data of its own: the preview's, and one for each
  person who runs `sixb dev --branch`. Local work no longer pauses the preview, nor takes the branch
  from a colleague. `sixb dev --branch --refresh` takes fresh data for yours, and `sixb branches` and
  the Console list whose copies there are. `sixb dev --branch` takes a personal access token too.
- Each copy of production on a branch has a database login of its own, which reaches that copy and
  nothing of production's, whatever user production's values name. The branch says which variables
  its code declares that production has no value for yet, and starts.
- `sixb dev` and branches start without the keys of the project's connectors, of Azure AI Foundry
  and of its OIDC sign-in: what uses one fails, naming the option. Production still refuses to start
  without them, now for every setting a connector reads from the environment, the addresses and ids
  included; a webhook's secret is needed in `sixb dev` too, as before. Your own adapters can do the
  same with `requireInProduction` from `@sixb/core`.
- `sixb deploy --preview <branch>` deploys a git branch beside production, on its own copy of
  production's data, at its own address: `previews` in `sixb.deploy.ts` says where. Your CI deploys
  one on each push with a service account's token, and `--destroy-preview` takes it down.
- Syncs run on a branch when you run them: `sixb syncs run <id>`, or a schedule with
  `sixb schedules run <id>`. An incremental one reads on from where production stopped, into the
  branch's copy. A sync whose `read` writes to its source does so from a branch too. Those of
  connected accounts, and connectors anywhere else, stay off ([Run a sync](docs/deployment/branches.md#run-a-sync)).
- Previews no longer run in a sandbox: production runs no branch code. It makes the copies, says who
  may open one, and signs people into what is deployed.
- `InMemoryBroker` no longer grows with the project: its records expire on time, streams nobody
  follows are forgotten, and it keeps at most 64 MB (`maxBytes`).
- A broker that is down no longer fails a cancel, nor what the app shows of an agent run.
- The agent keeps a sub-agent's question in the conversation, where it read it. Each request then
  starts with exactly what the one before sent, so the provider's prompt cache holds, instead of
  being lost from that point on.
- Each artifact, file and sub-agent opens in a tab of its own beside the chat. A tab keeps its place
  while another shows, asks before it closes on unsaved changes, and comes back on a reload. In the
  chat, artifacts and attached files are compact rows with a small picture of the content.
- A long message you sent folds in the chat, with a button to show it whole.
- A designed document's pages take the background it gives its body, so a dark one can be read as
  pages, and the space around them is one color.
- `@sixb/anthropic` and `@sixb/azure-ai-foundry`: a chat with Claude 5.5 or later goes on after its
  system prompt or tools change. Every later turn was refused with HTTP 400.
- One AI call whose cost is unknown no longer blocks a cost or token limit until the month ends: it
  counts as an estimate, and the limit says that it includes such calls. An answer someone stopped
  counts as its input and what it wrote, and a call the provider refused as nothing.
- `@sixb/azure-ai-foundry`: transcription and GPT Image generation run under a cost limit, which
  refused them however much was left.
- `sixb` commands that run at once share one sign-in refresh, instead of ending the sign-in or failing
  halfway. `sixb connect` and the desktop app take turns with them.
- `@sixb/ducklake`: reading a dataset takes memory for a page of it, not for the whole version, and
  pages follow the width of the rows: several reads of large documents or emails at once no longer run
  a small container out of memory. Processes that create a new Quack catalog at once all get it.

### Upgrade notes

- **Stop every process of the previous version, run `sixb db migrate`, then start this one.** The
  two versions do not run side by side. `sixb deploy` does this for you.
- **Stop the previous orchestrator last**: web servers first, then workers, and the orchestrator a
  few seconds after the last worker has exited. Then start web servers, workers and the
  orchestrator. `sixb deploy` follows this order; `systemctl stop` on the project's unit does not,
  it stops everything at once.
- The migrations are PostgreSQL `147-run-claim-keys` to `160-branches-without-sandboxes`, and SQLite
  `140-pipeline-runs-one-at-a-time` to `145-run-logs`.
- What the previous orchestrator had not read in Redis or NATS when it stopped is not read. Changes
  to objects, links and telemetry are taken up from storage, the newest 2 GB of them, unless it was
  more than five minutes behind. A new dataset version starts its projections and pipelines, but
  not the workflows and syncs on `events.dataset(...).updated()`. The end of a sync, a pipeline or a
  workflow, a member who joined and an account connected start nothing: start by hand what they
  should have. The same is true of events from a process you did not stop.
- The previous version does not start on a migrated database, and a process of it left running
  fails every edit. To go back to it, restore your backup, then deploy it again. When `sixb deploy`
  fails after the migration, it starts the previous release's web server alone, so that your app
  answers: people can read, but saving a change fails, and queued work waits. Fix the release and
  deploy again.
- Each process keeps its PostgreSQL connections within a budget: 8 for `serve web`, 6 for
  `serve orchestrator`, 12 for workers, 6 for each process on a branch, which reaches
  production's database, and 20 elsewhere. The storage's pool and the lake's operations default to
  what it leaves, so a deployment's three services take 26, and 46 during a deploy. Set
  `SIXB_DB_CONNECTIONS` to give a process more; options that don't fit it stop the process at
  startup. See [Database connections](docs/deployment/overview.md#database-connections).
- DuckDB takes less memory by default: 60% of what the process may use, which is a container's
  limit, or a third of the machine. Set `SIXB_HOST_PROCESSES` when another number of Sixb processes
  share the machine, as `sixb deploy` does, or set `memory_limit` yourself.
- Give projection workers local disk: rows that wait for others, and the roots a run compares a
  version of more than 500,000 rows with (150 bytes a row at most, for each projection that runs),
  go to the system's temporary directory. Plan for as much as your largest dataset, or point
  `TMPDIR` to a directory that has it. `sixb deploy` points it to `/var/tmp`, since `/tmp` is memory
  on Debian 13.
- Drop `streamRetention` entries for `__events` and `__logs`: they have no effect.
- A pipeline run whose input dataset has no version yet ends `cancelled`, with the code
  `pipeline.inputs_not_ready`, instead of `failed`.
- To keep one pipeline or sync at a time, pass `--concurrency` or set
  `SIXB_PIPELINE_WORKER_CONCURRENCY` and `SIXB_SYNC_WORKER_CONCURRENCY`.
- On PostgreSQL, a process runs several workflows and projections at once instead of 1: its pool
  less 2 for workflows, and half of that for projections, at most 2 per core. `serve worker-group`
  runs 4 and 2, and more with `SIXB_DB_CONNECTIONS`. To keep one at a time, set
  `SIXB_WORKFLOW_WORKER_CONCURRENCY=1` and `SIXB_PROJECTION_WORKER_CONCURRENCY=1`.
- While a projection runs, some objects show the new version and others the previous one, and a run
  that fails keeps what it applied. Objects with many links get them in the commits right after
  their own, 5,000 at a time, and lose them in those before. A workflow that needs the whole version
  waits for the run to end `succeeded`.
- When a projection's runs fail for more than 20 versions in a row, and the project has markings, its
  objects can be read with every marking only, until a run finishes.
- A projection refuses a version where more than 20,000 objects exchange unique values in one
  circle. The error says how to make the change in two versions.
- With several processes and no shared broker, agent replies show once they end, not word by word,
  **Stop** takes up to two seconds, and people on different web servers see each other's edits to an
  artifact once they are saved.
- The Console shows logs from the upgrade on.
- What was written on a branch before the upgrade is lost: a copy now has a database login, made with
  it. The next `sixb dev --branch` makes your own copy, and `sixb deploy --preview` the preview's.
- `SIXB_DB_CONNECTIONS` and the `SIXB_…_CONCURRENCY` variables no longer apply on a branch, as they
  size production's processes: one takes 6 connections there, unless your `PostgresStorage` sets its
  own `max`.
- A DuckLake catalog in PostgreSQL must be on the same server as the project's database to branch.
- A database made before PostgreSQL 15 needs `REVOKE CREATE ON SCHEMA public FROM PUBLIC` once, to
  branch.
- Cursors kept from `sixb.events` or a socket have expired: read your state again and follow from
  the new cursor, as for any expired cursor.

### Package versions

- `0.2.16`: `@sixb/core`, `@sixb/server`, `@sixb/app`, `@sixb/sixb`, `@sixb/agent`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/branch-worker`,
  `@sixb/lake-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`,
  `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.2.15`: `@sixb/client`, `@sixb/cli`, `@sixb/ducklake`, `@sixb/deploy-ssh`, `create-sixb`.
- `0.2.14`: `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-vercel`.
- `0.2.13`: `@sixb/sandboxes-local`.
- `0.2.12`: `@sixb/connector-microsoft`.
- `0.2.9`: `@sixb/anthropic`, `@sixb/azure-ai-foundry`, `@sixb/connector-meta`,
  `@sixb/model-protocols`, `@sixb/typesafe`, `@sixb/vercel-ai-gateway`.
- `0.2.6`: `@sixb/broker-redis`, `@sixb/connector-ctm`, `@sixb/connector-github`.
- `0.2.4`: `@sixb/auth-oidc`, `@sixb/connector-quickbooks`.
- `0.2.2`: `@sixb/broker-nats`, `@sixb/connector-exa`, `@sixb/connector-pipedrive`.
- `0.2.1`: `@sixb/connector-ace-iot`, `@sixb/connector-companycam`, `@sixb/connector-fleetio`,
  `@sixb/connector-fullenrich`, `@sixb/connector-google`, `@sixb/connector-imap`,
  `@sixb/connector-linkedin`, `@sixb/connector-mercury`, `@sixb/connector-monday`,
  `@sixb/connector-notion`, `@sixb/connector-pandadoc`, `@sixb/connector-pennylane`,
  `@sixb/connector-plaud`, `@sixb/connector-rest`, `@sixb/connector-sftp`, `@sixb/connector-sql`,
  `@sixb/connector-stripe`, `@sixb/connector-teamleader`, `@sixb/connector-tiktok`,
  `@sixb/connector-unipile`.
- `0.1.1`: `@sixb/connector-canva`, `@sixb/connector-projectmark`, `@sixb/connector-samsara`.

## 2026-12-19 — Sixb 0.2.17

0.2.17 fixes signing in to a built app once its service worker is installed.

### Highlights

- `@sixb/app`: signing in to a built app served on the API's origin completes once the app's
  service worker is installed. The worker left a page under `/auth` to the browser, which, with
  navigation preload on, requested it twice. The second copy of a single-use callback failed:
  - an identity provider's callback showed "This sign-in attempt could not be completed.";
  - a same-device magic link showed "This sign-in link is invalid or expired.";
  - a connector's OAuth callback showed a JSON error, though the connection was made.

  Chrome kept the session the first copy made; Firefox and WebKit (Safari's engine) did not. A page
  under a server path now gets the response navigation preload asked for, so the server sees it
  once. Pages under `/api`, such as file downloads, still go to the browser, so a download that
  takes longer than a minute keeps working in Firefox.

### Upgrade notes

- No migration. A device runs the fixed worker once it has opened the upgraded app.

### Package versions

- `0.2.15`: `@sixb/app`.

## 2026-12-19 — Sixb 0.2.16

0.2.16 resumes an Azure sandbox that Azure stopped instead of deleting it, and makes the idle
lifecycle the provider asks for take effect.

### Highlights

- `@sixb/sandboxes-azure`: a sandbox Azure stopped while the agent waited on a model call longer
  than five minutes resumes on the next command, with its files and processes, instead of being
  deleted, which ended the run. A request Azure refused because the sandbox was stopped did
  nothing, so it is sent again once the sandbox runs; any other failure still deletes it.
- `@sixb/sandboxes-azure`: the idle lifecycle the provider asks for now takes effect. Azure
  ignored its field names, so a sandbox stopped at an unpredictable time and one a dead worker
  left behind was never deleted. A sandbox now stops after 5 idle minutes, keeping its memory,
  and is deleted one day after it stopped.
- `@sixb/sandboxes-azure`: a failed Azure request names Azure's reason, such as
  `(http 409 GlobalSandboxNotRunning)`.

### Upgrade notes

- Upgrading does not change sandboxes that already exist: ones an earlier `@sixb/sandboxes-azure`
  created have no lifecycle, so one a dead worker left behind keeps running and is billed. List
  the group's sandboxes labelled `sixb-provider=azure` and delete any older than your longest run.

### Package versions

- `0.2.4`: `@sixb/sandboxes-azure`.

## 2026-12-19 — Sixb 0.2.15

0.2.15 keeps an Azure sandbox alive when a command prints more than it keeps, and lets the Agent
hand over files larger than one command's output.

### Highlights

- `@sixb/sandboxes-azure`: a command that prints more than 1 MiB on a stream runs to the end
  instead of failing with `output-limit` and deleting the sandbox, which ended the run. Its result
  keeps the first 1 MiB of each stream and is marked `outputTruncated`, and the Agent's `bash` tool
  tells the model what was dropped.
- The Agent reads a sandbox file larger than one command's output in pieces, so a file over about
  768 KB in an Azure sandbox can be handed to a sub-agent, published, viewed or returned from
  `out/`. Each piece checks the path and size again, and the whole is checked against one digest
  of the file. `edit` says to change a file too large for one command with `bash`, instead of
  failing on every try.
- A tool failure the model only sees as "An error occurred." is logged with its real cause, the
  tool's name, the model call and the tool call.

### Upgrade notes

- No migration. Upgrade the packages below together.
- Sandbox providers: `Sandbox.maxCommandOutput` says how much of each stream a command's result
  keeps, and `CommandResult.outputTruncated` marks a result that hit it. Leave both unset when a
  result holds everything a command printed.

### Package versions

- `0.2.15`: `@sixb/core`, `@sixb/server`, `@sixb/sixb`, `@sixb/agent`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/branch-worker`, `@sixb/lake-worker`,
  `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`.
- `0.2.3`: `@sixb/sandboxes-azure`.

## 2026-12-17 — Sixb 0.2.14

0.2.14 serves the app and its API from one process, on one origin, and keeps background work in the
project's storage instead of a queue, so Redis is needed only for events. Events name what changed
instead of carrying the object, a branch runs actions without calling their writebacks, and vector
search on PostgreSQL keeps working past 10,000 objects.

### Breaking changes

- The app and the API are served by one process, on one port and one origin. `sixb serve web`
  replaces `sixb serve api` and `sixb serve app` (`--api-only` serves the API alone), and
  `sixb dev` serves both on `http://localhost:3000`, the API under `/api`.
- `SIXB_PUBLIC_ORIGIN` and `--public-origin` replace `SIXB_API_PUBLIC_ORIGIN`,
  `SIXB_APP_PUBLIC_ORIGIN` and their flags; workers read it too. `--api-port` and `--api-host`
  are gone. A browser app served elsewhere is admitted through `SIXB_ALLOWED_ORIGINS`.
- In `sixb.deploy.ts`, `services.web` replaces `services.api` and `services.app`, and its domain
  defaults to `<name>.<domain>`. To keep a deployment's links working:
  1. Set `services.web.domain` to the app's current domain. `sixb deploy` refuses a first `web`
     release that would stop serving it.
  2. Before deploying, add `https://<domain>/auth/callback` to your identity provider and
     `https://<domain>/auth/connectors/callback` to each connector's OAuth app, next to the
     API domain's.
  3. Deploy. Microsoft notification subscriptions move to the new domain on their own.
  4. Point other webhooks at the new domain, sign in again with `sixb login` (`sixb connect`
     uses the same sign-in), and rebuild the desktop app with `sixb desktop build`.
  5. Remove the API domain's redirect URIs and DNS record.
- Background work waits in the project's storage, and workers claim it from there. The `queues`
  slot is gone from `createSixb` and `SixbHost`, with the `Queues` contract, `InMemoryQueues`,
  `@sixb/core/queues` and the `@sixb/queues-bullmq` package. Remove `queues` from
  `sixb.config.ts` and `@sixb/queues-bullmq` from `package.json`. Redis is needed only for
  `@sixb/broker-redis`.
- Production roles refuse in-memory storage, as they refuse an in-memory broker: a worker on it
  would claim only what its own process wrote. Use `@sixb/pg`.
- Run responses and the workflow result no longer carry `jobId`, and neither does
  `workflow.run.queued`.
- `SIXB_VECTOR_CONCURRENCY` and `--vector-concurrency` are gone: vector indexing runs as jobs on
  the orchestrator.
- `sixb check` no longer prints a Queues row.
- The orchestrator now repairs agent turns, held calls and computer sessions, which the API and
  agent workers used to: a project that runs agents runs `sixb serve orchestrator`. In
  `sixb.deploy.ts`, `services.orchestrator` takes only an object; `true` or `false` is refused.
  Remove the setting.
- An object or link event names what changed instead of carrying the object: its ids, and
  `changes`, which names each property `"created"`, `"updated"` or `"cleared"`. `properties` and
  `propertyChanges` are gone, and so are `origin`, `executor`, `requestedBy` and `commitOrdinal`
  on every event. Read the object for its values:

  ```diff
  - event.payload.properties.status
  + event.payload.changes.status // "created" | "updated" | "cleared" | undefined
  ```

  A schedule's mapper, `.when(schedule, mapper)`, gets the ids too: pass the object's ref, and read
  it in a step. `.where(...)` conditions are written and decided as before.
- A telemetry write publishes one `telemetry.appended` event per series instead of one per point:
  `count` points from `from` to `to`, and the newest as `latest` (`value`, `at`, `unit`).
- After a writeback that returns a value, `.edits()` compiles only once the action declares
  `.simulate()`, which answers in the writeback's place on a branch. A writeback that returns
  nothing needs none: a branch answers it with no reply. See
  [Test on a branch](docs/actions/overview.md#test-on-a-branch).
- `sixb actions request <action> --subject <id>` replaces `--subject-type` and `--subject-id`: the
  type comes from the action, and `--type` names a subtype.
- `OntologyMaintenanceOptions.terminalSourceRetentionMs` is gone: maintenance deletes the source
  rows a re-read retires at its next pass, since nothing reads them.

### Highlights

- A branch runs an action without calling its writeback. `.simulate()` returns the reply its edits
  read, and a writeback that returns nothing gets none:

  ```ts
  export const recordPayment = defineAction("recordPayment")
    .on(Invoice)
    .params({})
    .writeback(async ({ target, sixb }) => { … }) // returns { receiptId }
    .simulate(({ simulated }) => ({ receiptId: simulated.id("rcpt") }))
    .edits(({ objects, subject, writeback }) => { … })
  ```

  A request can decide the reply, or a failure, for one run, and a workflow run for each of its
  steps by key. Production refuses it with `action.simulated_in_production`:

  ```bash
  sixb actions request recordPayment --subject inv-1 --writeback '{"receiptId":"rcpt_declined"}'
  sixb workflows start invoice-reminder --file input.json --fail sendReminder="Mailbox full"
  ```

  The Console's request form and run page, and the Agent, say that a branch simulates the
  writeback.
- On PostgreSQL, a vector search over more than 10,000 objects (fewer past 1,600 dimensions) reads
  the profile's HNSW index instead of failing with `vector_work_limit_exceeded`. Filters, read
  scopes and property permissions still yield `k` results, scored at full precision: 50,000
  vectors of 1,536 dimensions in 15 ms. `sixb db migrate` builds the indexes, which need pgvector
  0.8.0 or later; without one, a search past the limit fails with `vector_index_missing`. SQLite
  searches exactly at any size.
- Vector indexing waits out an embedding provider's rate limit instead of failing: a 429 sends the
  group back to pending, after the provider's `retry-after`, for up to a day before it fails as
  `vector.rate_limited`. The other groups for that model wait with it instead of being refused
  too, and a group holds up to 64 objects and 64 KiB. Against a rate-limited provider, 16,600
  objects were indexed in 8.6 minutes, where the quota alone allows 7.75. Conversation indexing
  waits minutes for a limit instead of backing off for hours.
- Send an object type's failed indexing again once you've fixed the cause, with
  `sixb ontology retry-vectors <type> [--code <code>]` or
  `POST /api/object-types/:objectTypeId/vectors/retry`. It needs edit and view grants on the type.
  A group that fails together reaches `onError` once, as `vector.indexing.failed` with a `count`.
- The events stream keeps at most 256 MB by default, set with the broker's `streamRetention`, and
  an event weighs about 450 bytes instead of 10 KB: a bulk load of 96,554 events took 122 MB of
  Redis instead of 1,176 MB. The orchestrator reports a gap retention left to `onError` as
  `orchestrator.events.missed`, and `/ws/events` tells its clients to refetch.
- A workflow claim stops at the first run it may take: with 13,000 runs queued, a claim takes 1 to
  40 ms instead of 2 to 21 seconds. A worker whose claims fail after a database blip restarts its
  claim loop at once, while the runs it holds go on under their leases.
- Concurrent requests for runs, projection dispatches and action commits stop aborting each other
  on PostgreSQL. Sync and pipeline run requests say whether they `created` the run, as workflow
  requests do, and a trigger delivered again after a deploy gets back the run it joined instead of
  queuing another.
- An object or link projection runs one version at a time. A run a deploy interrupts finishes
  as long as its attempts read further, gives way to the newest waiting version once two read
  nothing new, and fails after five such attempts over an hour, where it used to retry forever.
- A projection run reads only what the dataset changed when the definition change can't alter its
  output, such as a new property nothing maps. A read of a whole dataset version writes only the
  objects whose values it changes, and deletes the ones it no longer sees.
- A link looked up by its whole key reads one row on PostgreSQL. Where one target held many
  links, each lookup read every link to it, 60 to 70 ms apiece.
- `@sixb/pg` runs on postgres.js 4.3.0. With 3.x, a transaction waiting for a connection that
  closed at its lifetime waited forever, which hung a production orchestrator's maintenance.
- `@sixb/ducklake` frees the catalog copies DuckLake caches for each schema version, which a
  process following a busy lake on a server catalog kept until DuckDB's memory limit. Set the
  budget with `duckdb: { maxCatalogCacheBytes }` (64 MiB by default, `false` keeps every copy).
- Draw the Agent's chat in a React Native app: `@sixb/app/agent` exports `useAgentConversation`
  and the pieces it is made of, with no DOM. Sockets authenticate there, and
  `useObjectQueryLiveUpdates` waits while the app is in the background.
- A designed document shown as pages is cut into real pages: links, selection and find work on
  every page. Text keeps two lines at a page's foot and top, as print does, and pages are cut
  again once their web fonts load.
- On a phone, a document takes the keyboard only from a tap on its words, with the caret where you
  tapped. Scrolling, long presses, links and to-dos leave the keyboard down, and a tall editor
  shows its caret above the keyboard.
- `@sixb/connector-github`: a GitHub App connector without `installationId` serves every account
  the App is installed on, using the installation of the repository or organization each request
  names. `gh.installations.list()` and `gh.installation(id)` list and pin installations, and
  `repo().git.trees.get(sha, { recursive })` reads a commit's whole tree, past the 300 files
  `compare()` returns.
- Read a Samsara fleet with the new `@sixb/connector-samsara`: vehicles, drivers, tags, the
  address book and its geofences, trips, driver assignments, vehicle readings and safety events.
- Commands and file operations in a Vercel sandbox take one or two requests instead of up to 45:
  the Agent writes 1 MiB in 0.2 s instead of 7.5 s, and runs a command in about 100 ms instead of
  250 to 540.
- A model call that records its usage retries for about a minute, so a database failover no
  longer loses a billed call from usage and costs. An embedding call the provider refused records
  zero usage, instead of leaving an AI limit's accounting unavailable for the rest of its period.
- An action's `target` hands its date and timestamp properties over as `Date`s, as typed.
- An Agent turn that runs outside the agent worker, such as on your computer, keeps a model call
  open while the model thinks. One that streamed nothing for 10 seconds was cut.
- The row of choices under a new conversation's composer goes when its first message is sent,
  instead of dropping the composer when the thread opens.

### Upgrade notes

- Run `sixb db migrate`: PostgreSQL `137-sync-pipeline-run-joins` to `146-source-root-hashes`,
  SQLite `131-sync-pipeline-run-joins` to `139-source-root-hashes`. They add the `jobs` table and
  rename each run's lease column. Work held by workers of the previous release is redone after its
  lease, and renders waiting in Redis are asked for again by the next write, read or look.
- PostgreSQL `138-links-full-key-indexes` builds an index on `links`, which holds writes to it
  while it builds. On a large `links` table, build it first without that lock:

  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_links_target_key
    ON links (project_id, target_type_id, target_id, link_id, source_type_id, source_id);
  ```

- Events already in the outbox or the stream in the old shape are delivered in the new one. This
  release reads them; the next will not.
- Third-party brokers: `subscribe()` takes `onTrimmed`, which a provider calls when retention
  passed a subscriber's position, and `ensureStream()` applies the retention it is called with to
  a stream that exists.

### Package versions

- `0.2.14`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/sixb`, `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`,
  `@sixb/agent-worker`, `@sixb/branch-worker`, `@sixb/lake-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/render-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`,
  `@sixb/deploy-ssh`, `create-sixb`.
- `0.2.13`: `@sixb/sandboxes-vercel`, `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-boxd`.
- `0.2.5`: `@sixb/connector-github`, `@sixb/broker-redis`.
- `0.2.2`: `@sixb/sandboxes-azure`, `@sixb/lake-local`.
- `0.2.1`: `@sixb/broker-nats`.
- `0.1.0` (new): `@sixb/connector-samsara`.

## 2026-12-10 — Sixb 0.2.13

0.2.13 lets an object type change under stored objects, with migrations a deploy checks and runs.
Workflow steps retry, sleep, branch on conditions and start other workflows, and a failed run can
be retried where it failed. Artifacts can be shared with people, groups, the project or a link,
and the lake runs on DuckDB 2.0.1.

### Breaking changes

- A deploy refuses an object type change the stored objects don't fit, such as a property removed
  or made required, and writes the migration to add. See [Migrations](docs/ontology/migrations.md)
  and [Changing object types](docs/deployment/object-type-changes.md).
- Rules and workflow interventions are removed: `defineRule`, `defineIntervention`, `rule.*` and
  `workflow.intervention.*` events, `/api/rules`, `/api/workflow-interventions`, `sixb rules`, the
  `sixb serve rules` role, the `rules` deploy service and the `@sixb/rules-worker` package. Run an
  action directly where a rule or an intervention approved one. The migrations drop their tables.
- Share links take the form `<app>/s/<secret>`. Links issued before stop opening, and `/shared/…`
  answers 404: issue them again. Apps reserve `app/s/` instead of `app/shared/`. In
  `@sixb/client`, `exchangeSixbSharedLink(config, secret)` replaces the controller's `exchange` and
  `establish`.
- A workflow chain is a value: `.then()` returns a new chain and leaves the one it extends as it was.
  Code that called `.then()` without using what it returned built a workflow without those nodes.
- `@sixb/ducklake` runs on DuckDB 2.0.1, from 1.5.6. DuckDB 2.0 reads some SQL differently, in
  pipelines and in `setupSql`:

  | SQL | Before | Now |
  | --- | --- | --- |
  | `list_transform(xs, x -> x + 1)` | worked | fails to bind: write `lambda x: x + 1` |
  | `1 // 0`, `1 % 0` | `NULL` | an error |
  | `'abc' ~ 'b'` | `false`, the whole text had to match | `true`, a part is enough |

- A `timestamp` your code hands to the lake as text, from a sync or a pipeline step written in code,
  must be a date, an optional time, and an optional `Z`, `UTC` or numeric offset, the rule `ingest`
  applies. Anything else fails the run: DuckDB 2.0 would store `10:00 EST` as 10:00 UTC. SQL steps
  are unaffected.

### Highlights

- Migrations say what happens to stored objects when their type changes. They live in
  `migrations/` and have no version number: each step runs only while the stored objects still
  need it.

  ```ts
  export const jobGateCode = defineMigration("job-gate-code", Job)
    .renameProperty("gate", "gateCode")
    .removeProperty("legacyNote")
    .fillProperty("crewLead", ({ object }) => String(object.assignedTo ?? "unassigned"))
    .convertProperty("hours", ({ value }) => Number(value))
  ```

  `sixb db migrate --check` says whether a deploy must stop the live release, and `sixb db migrate`
  or `sixb check --migrate` runs what is pending, on PostgreSQL and SQLite. Every fill and convert
  runs and is checked before anything is written, so a failing object stops the deploy with
  nothing changed, each object named. A branch runs its own migrations on its copy.
- Reads return only the properties an object's type declares, less those the reader cannot read.
  A value still stored under a removed or renamed property no longer reaches readers.
- A workflow step retries when it throws: 3 attempts by default, set with
  `defineWorkflowStep(id, { retry, timeoutMs })`. `.sleep(ms)` and
  `.sleep(({ steps }) => ({ until }))` pause a run without holding a worker, and so does a retry's
  wait past 10 seconds.
- `.if(condition).then(node)` runs a node only when its condition holds, `.endIf(condition)` ends
  the run early, and `.output({…})` declares what a run returns.
- `.then(childWorkflow)` runs another workflow and waits for it. `.forEach(childWorkflow, items,
  { concurrency })` runs one per item, up to 10,000, at most 100 at once.
- `.concurrency({ key, limit, join })` runs a workflow one run at a time per key, or `limit` at a
  time. With `join`, a request for a key whose run waits to start returns that run, and the run
  request's response says so with `created`.
- A failed run is retried where it failed with `sixb workflow-runs retry <run-id>`,
  `sixb.workflows.runs.retry(runId)` or `POST /api/workflow-runs/:runId/retry`, on the workflow as
  deployed now. A `.forEach()` keeps the children that succeeded.
- A waiting run always wakes, even after its resume job is lost, and a run checks that the workflow
  it resumes on still fits what it ran. If not, it fails with `workflow.definition_changed`.
- Console › Workflows draws each workflow's flow, its conditions and policies, in light and dark
  mode, and a run's page opens on one sentence saying where the run stands. Runs can be cancelled
  and retried from there, and runs of a workflow a deploy removed stay listed, to cancel them.
  Both read in English and French.
- Share an artifact with people, groups or everyone in the project, each as a viewer or an editor,
  from its Share button or with `sixb.artifacts.share`, `unshare` and `sharing`. Its owner can turn
  on a link that anyone may read the latest version with, live, until it is turned off.
  `/artifacts` lists Yours and Shared with you.
- `shares: { domain }` in `sixb.deploy.ts` gives share links a domain of their own:
  `https://share.example.com/<secret>`.
- The Agent's prompts are half the size in every mode, and its errors name the call to make. On a
  benchmark of lookups, an action and a memory save, runs passed as often, with 43% fewer input
  tokens, 32% lower cost and 62% fewer failed commands. A refused filter or lookup names what the
  type accepts, from what the caller may discover.
- A message shows the moment you send it, and its answer from Enter. `@` finds people by their
  whole name, keeps to an object type, offers recent picks, and writes the mention into the text.
  Object search ranks its matches by how well their title fits.
- A canvas is edited where it is read, with no Edit or Done. Its tools sit in one toolbar at its
  foot, its surface follows the app's light or dark mode, and its theme styles only its boards.
  Boards a zoom shows again paint at once.
- Browser tabs name the page they show.
- `/docs` serves the API reference in Scalar, grouped by area.
- `@sixb/ducklake` can keep its catalog on a Quack server, DuckDB's own: every process sees the same
  lake, as on PostgreSQL, with only DuckDB to run. `catalog: { type: "quack", host, token }`; see
  the package README for running the server and taking backups.
- On a PostgreSQL catalog, compaction no longer gives up when another process commits during a
  flush. DuckLake builds before `08089b16dc` lost deletes there.
- Compaction that rewrites more than about 2 GB of a dataset's rows, to drop deleted ones, works in
  several short commits instead of one long one, and lets waiting writes in between.
- Keyed merges and appends into a lake on PostgreSQL take about a third less time, and two writers
  merge about 35% more a second. They keep a new key from being added twice without marking the
  table changed, which made every connection reload the catalog: DuckDB 2.0.1 makes two such writes
  conflict.
- On a SQLite catalog, lake cleanup deletes a file as soon as it is due, and follows `limit`. It used
  to wait up to a day.
- Projections publish to PostgreSQL faster with `@sixb/pg`: a full projection of 50k objects takes
  8.3 s instead of 11.1 s, and one of 50k links about 30% less time. Plans in flight when it
  migrates start over.
- A BullMQ worker that is stopping claims no new job.
- On an iPhone, the installed app's composer no longer loses its keyboard after a tap.
- Read and write a ProjectMark CRM with the new `@sixb/connector-projectmark`: opportunities and
  their stages, projects, companies, contacts and professionals, with their custom fields,
  addresses, teams and links, and the webhooks ProjectMark posts to.
- Work with Canva on behalf of a connected Canva user with the new `@sixb/connector-canva`: list
  designs and export them to images, PDF or video, comment on them, upload assets, browse folders,
  fill brand templates, resize designs and import files as designs.

### Upgrade notes

- Run `sixb db migrate`: PostgreSQL `121-ontology-type-shapes` to `136-workflow-run-retries`,
  SQLite `116-ontology-type-shapes` to `130-workflow-run-retries`. They delete the rules' state and
  the workflow interventions.
- The first `sixb db migrate` reads every stored object once and records the shape each type's
  objects fit. A type that already holds objects stops the live release for it. Run
  `sixb db migrate --check` first: it fails on any change the stored objects don't fit.
- Remove `@sixb/rules-worker`, and any process that runs `sixb serve rules`.
- Third-party queues must honor `replace: "settled"` on a new job: it replaces a settled job of
  that id, and leaves one that is waiting or claimed as it is.
- A host installs the DuckDB 2.0.1 extensions the first time it opens the lake, over the network.
- Existing lakes keep DuckLake's 1.0 format, so you can roll a release back on a PostgreSQL or
  SQLite catalog. A new lake gets the 1.1 format, which earlier releases cannot open. A DuckDB-file
  catalog changes its storage as soon as this release opens it: copy the file first if you may roll
  back.
- On a PostgreSQL catalog, stop every process of the previous release before this one starts, and
  stop this one before you roll back. While both releases write to one lake, a key can be stored
  twice and deleted rows can come back. `sixb deploy` runs the two side by side for a few minutes:
  run `sixb deploy stop` first.

### Package versions

- `0.2.13`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/sixb`, `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`,
  `@sixb/agent-worker`, `@sixb/branch-worker`, `@sixb/lake-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/render-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`,
  `@sixb/deploy-ssh`, `create-sixb`.
- `0.2.12`: `@sixb/queues-bullmq`.
- `0.1.0` (new): `@sixb/connector-projectmark`, `@sixb/connector-canva`.

## 2026-12-04 — Sixb 0.2.12

0.2.12 runs git branches next to production on a copy of its data, ships every command in one
`@sixb/sixb` package that the project installs, lets the Agent find earlier conversations by
meaning, and moves the document editors to Sixb's own engine. It replaces 0.2.11, which reached
`next` only.

### Breaking changes

- A project installs the `@sixb/sixb` package instead of `@sixb/cli`, and gets every command from
  it. In each project: `bun remove @sixb/cli && bun add @sixb/sixb`. Commands in `package.json`
  scripts stay as they are, `sixb dev` included. A deploy stops early when `@sixb/sixb` is missing.
- `@sixb/cli` is now a small package with no dependencies, for use outside a project: sign-in and the
  API commands. Inside a project, it hands every other command to the project's `sixb`.
- Production roles moved under `sixb serve`. Update Dockerfiles, systemd units and process managers
  that start them; `sixb deploy` already does.

  | Before | Now |
  | --- | --- |
  | `sixb api`, `app`, `orchestrator`, `rules`, `worker`, `worker-group` | `sixb serve <role>` |
  | `sixb token …` | `sixb tokens …` |
  | `sixb token create --name <name>`, `revoke --id <id>` | `sixb tokens create <name>`, `revoke <id>` |
  | `sixb service-account …` | `sixb service-accounts …`, with names and ids as arguments |
  | `sixb history [seq]`, `sixb history search <text>` | `sixb threads messages [--seq <n>]`, `sixb threads search <text>` |
  | `sixb init` | `bun create sixb` |
  | `sixb` alone, `sixb agent` | the desktop app, or `sixb connect` |
  | `@sixb/cli-core` | `@sixb/cli` |

- The CLI reads its instance from `SIXB_API_URL` and `SIXB_API_TOKEN`. It no longer reads
  `SIXB_API_BASE_URL`, `SIXB_TOKEN` or `SIXB_API_PUBLIC_ORIGIN`.
- A wrong argument, profile or API address exits `2`; an unexpected failure exits `1`. Both used to
  exit `3`, which now means the API failed or your sign-in ended.

### Highlights

- Branches next to production. A git branch gets a copy of all of production's data, kept inside
  production's own storage, and runs its code on it: on your computer with `sixb dev --branch`, or
  in a sandbox with a preview signed in through production (`sixb preview`). `sixb branches`,
  `sixb use <branch>`, `sixb.branches` and `/api/branches` manage them, and Console › Branches
  lists them. On a branch, connectors, syncs, writebacks, emails, webhooks and cron schedules are
  off, and refuse with `branch.refused`. It takes `can.manage(project.source)`, `@sixb/pg`
  (PostgreSQL 16+ with `CREATEROLE`), and the new branch worker: `sixb serve worker branches`. See
  `docs/deployment/branches.md`.
- `sixb schedules run <id>`, `sixb.schedules.run(id)` and `POST /api/schedules/:scheduleId/runs`
  run a cron schedule now, as its next occurrence would. It takes `can.manage(project.source)`.
- An unreachable database, or one that refuses the runtime's login, answers 503
  `storage.unavailable` with a plain message, instead of a 400 with PostgreSQL's own words.
- The Agent finds earlier conversations by meaning. `sixb.agent.threads.search({ text })`,
  `POST /api/agent-threads/search` and `sixb threads search <text>` return the caller's closest
  conversations, with their best turns and what they published. It searches only conversations the
  caller owns or was added to, and needs an embedding model in `models.embedding` and storage that
  searches vectors (pgvector or sqlite-vec); without them it answers `agent.search_unavailable`.
  The Agent is told to search only when the project can.
- A run in a shared conversation reaches only the project's memory, never its requester's personal
  memory, sub-agents included.
- The Microsoft connector reads the one message a Graph notification names, instead of syncing the
  mailbox: one Graph call per notification. `isItemNotFound(error)` is new.
- Conversations on models that replay encrypted reasoning, such as OpenAI's GPT and Google's
  Gemini, no longer compact long before their limit. The context estimate counted that reasoning
  as text, up to 15 bytes a token, and put such threads at two to four times what their calls
  cost; the bytes per token the model's runs measured fell out of range, and were dropped. Each
  item a step stores from now on weighs the reasoning tokens that step was billed, which is what
  the provider bills to read it again, and readable reasoning, such as DeepSeek's, no longer counts
  on top. Items stored before still count as text until their thread compacts.
- The document editors run on an editor of Sixb's own instead of TipTap, and `@sixb/app` drops its
  16 `@tiptap` packages. Documents, keys, menus, tables, pasting and collaboration work as they
  did. A large document opens about four times faster, a key typed costs about a third less, and
  someone else's edits show about four times faster. The designed document's editor script is half
  its size.
- ⌘K's link field keeps the focus, so the address typed next goes into it rather than over the
  selected words.
- The composer's model chip folds to an icon on narrow screens.

### Upgrade notes

- Run `sixb db migrate`: PostgreSQL `116-agent-turn-vectors` to `120-hosted-branch-namespaces`,
  SQLite `113-agent-turn-vectors` to `115-skipped-action-effects`.
- Skip the `0.2.11` versions on `next`: upgrade to the versions below.
- Third-party queues must implement the new `turnIndexing` lane. `AgentWorker` consumes it.
- A project that pinned `@tiptap/*` or `prosemirror-*` packages to match the document editor can
  remove them: `@sixb/app` loads neither.
- A node or mark the document editor does not know stays in the live document, unshown, where the
  editor used to delete it for everyone.

### Package versions

- `0.2.12`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`,
  `@sixb/blob-local`, `@sixb/blob-s3`, `@sixb/blob-azure`, `@sixb/lake-worker`,
  `@sixb/agent-worker`, `@sixb/render-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/sandboxes-local`,
  `@sixb/sandboxes-vercel`, `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-boxd`, `@sixb/deploy-ssh`,
  `create-sixb`.
- `0.2.12` (new): `@sixb/sixb`, `@sixb/branch-worker`.
- `0.2.11`: `@sixb/queues-bullmq`, `@sixb/connector-microsoft`.

## 2026-11-25 — Sixb 0.2.10

0.2.10 creates a sync's dataset on its first run even when there is nothing to read, and fixes a
command the Agent runs stopping itself when it stops processes by name.

### Highlights

- A sync's first run creates its dataset even when the source returns no rows, so pipelines that
  read it find an empty dataset instead of failing with `has no committed version`. While no
  account is connected to an OAuth connector, a schedule or `sixb.syncs.request()` starts one run
  that reads nothing, so the dataset exists before anyone connects. Later runs with no rows still
  commit nothing.
- A command the agent runs no longer stops itself when it stops processes by name. On Linux,
  `pkill -f "sixb dev"` matched the agent's own shell, whose arguments held the command; the
  command now reaches its shell in the environment. Stopping a background command also stops a
  process it started that ignores SIGTERM, after the grace period, as it did a lone command.

### Upgrade notes

- No migration. Upgrade the packages below together.
- `@sixb/agent` and `@sixb/agent-worker` `0.2.9` were published to `next` only and never
  promoted: skip them for `0.2.10`.

### Package versions

- `0.2.10`: `@sixb/core`, `@sixb/server`, `@sixb/cli`, `@sixb/agent`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/lake-worker`, `@sixb/agent-worker`, `@sixb/render-worker`,
  `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`.

## 2026-11-24 — Sixb 0.2.8

0.2.8 adds video artifacts: timed HTML scenes over footage, edited in the app on a timeline or by
their words, and exported to MP4. Every video and sound gets a proxy, a poster and a transcript,
files reach 2 GiB, and video models generate clips.

### Highlights

- Make a `video` artifact: a HyperFrames project whose `index.html` hosts timed HTML scenes over
  the footage, sound and images they play. It plays in the app on its poster, takes comments at an
  instant, and the Agent makes and checks one with the project's clips.
- Edit a video live in the app: a timeline of every clip across chapters, an Inspector, the
  recording's transcript to cut words, silences and filler words, words retyped where they show,
  several clips moved, split or deleted at once, and edits kept offline.
- Export a video to MP4 from its header, `sixb artifacts export <id> --output film.mp4` or
  `sixb.artifacts.video(id)`. The render worker renders again only the scenes that changed.
- Every video and sound published in an artifact gets a probe, a proxy, a poster, a filmstrip, a
  waveform, its cuts and a transcript, derived once by the render worker with FFmpeg and read with
  `sixb.artifacts.media(id, { path })`. Video and audio play in place wherever a file shows.
- Upload files up to 2 GiB, staged to blob storage with progress, through
  `/api/files/uploads`, `sixb files upload` and `uploadFile`. A `file` artifact's file may reach 2 GiB, a video's files
  8 GiB in all.
- Generate clips with `models.video` and `sixb.models.video.generate()`, or `start()` and `get()`
  for one that outlives its request; Sixb keeps each clip as soon as it is ready. Transcripts carry
  the `segments` a model timed and the language it heard.
- Reach artifacts from an Action's `.writeback()` and `.effects()` with `sixb.artifacts`, as the
  requester, and refuse a request from them with `ActionValidationError`. `ArtifactViewer` takes
  `defaultEditing`, `withoutTitle` and `inlineOnPhone`, and the Agent sees the artifact the person
  has open.
- A model call whose connection drops, or whose response its provider breaks off, is made again.
  Anthropic turns thinking off the way each model accepts.
- The agent's `edit` no longer needs the file read first in the same turn: `old_string` must match
  the file as it is, and the result says when the file holds changes the agent has not seen.
  Several edits of one file in one step all land, where one was lost or the file left torn. `write`
  replaces an existing file only once the agent has read every line of it as it is now, not just
  its first lines.
- Connect Meta ad accounts through Facebook Login with `@sixb/connector-meta`'s
  `meta({ appId, appSecret, configId, accounts: "ads" })`: a person's own ad accounts, and those of
  other business portfolios the person can advertise on, which the agency's portfolio cannot
  reach. One connection per ad account; its client keeps `ads.account()` and `batch` (Lead Ads
  reads included) with the person's user token, and `account` names the ad account, its business,
  currency and time zone. The connection carries the user token's ~60-day expiry, so Sixb marks
  it `needs_reauthorization` in time instead of failing syncs.
- The agent runs a step's tool calls in the order the model gave them, so a test it runs after an
  edit in the same step sees the edit. Reads, searches and web lookups still run together.
- Update a dataset's description, and import `defineMarking` from the browser-safe
  `@sixb/core/security`.

### Upgrade notes

- Run the migrations: PostgreSQL `110-video-artifacts` to `115-agent-message-artifact-context`,
  SQLite `107-video-artifacts` to `112-agent-message-artifact-context`.
- A render worker now refuses to start without `SIXB_API_PUBLIC_ORIGIN` (or
  `--api-public-origin`): its sandboxes fetch their files from the API. Set it wherever `render`
  runs, `sixb worker-group` included.
- Deriving media and exporting videos needs FFmpeg and HyperFrames in the project's sandboxes, as
  the Sixb agent image has them. Without them, parts wait with `lacks: ["sandbox_tools"]`.
- A step's commands and project tools now run one after another: only `read`, `glob`, `grep`,
  `web_search` and `web_fetch` run together.

### Package versions

- `0.2.8`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/cli-core`, `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`,
  `@sixb/lake-worker`, `@sixb/agent-worker`, `@sixb/render-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`,
  `@sixb/sandboxes-local`, `@sixb/model-protocols`, `@sixb/anthropic`, `@sixb/azure-ai-foundry`,
  `@sixb/vercel-ai-gateway`, `@sixb/typesafe`, `@sixb/connector-meta`.

## 2026-11-22 — Sixb 0.2.7

0.2.7 lets a sub-agent work in its conversation's checkout or folder, connects Azure AI Foundry
with Entra ID and caches what its models read again, deploys each release beside the live one
with no downtime, and browses the Console's definitions by the folders they sit in.

### Highlights

- A sub-agent works in its conversation's workspace, a repository checkout or a folder on your
  computer: it sees the same files, so it can run the tests or review the diff.
  `spawn_agent({ readOnly: true })` starts a reviewer with no edit or write tool.
- Auto picks a message's model with the message before it in view, and the tier that one ran on:
  "Go ahead" after a plan for a large change stays on the plan's tier instead of reading like a
  thank-you. Each tier's model description now steers the choice too, so a project can say what it
  uses each tier for, such as code changes across a repository on `heavy`.
- `@sixb/azure-ai-foundry` connects with the project endpoint and its key, or with Entra ID, and
  calls every model on the resource that owns the project. `createAzureAIFoundry()` reads
  `AZURE_AI_FOUNDRY_ENDPOINT` and `AZURE_AI_FOUNDRY_API_KEY`;
  `createAzureAIFoundry({ credential: new DefaultAzureCredential() })` signs in with a managed
  identity or `az login`. `foundry(name)` picks the protocol from the publisher Azure reports:
  Responses for OpenAI, Messages for Anthropic, Chat for the rest. GPT-6.2 Sol now reasons with
  tools; the project's own inference path refused both. A conversation that switches between
  Foundry deployments keeps working: the next model gets its text and tool calls, without the
  previous model's reasoning.
- Foundry deployments cache what Sixb reads again, from each request's caching intent. Claude
  caches agent steps and conversations, where it cached nothing before, and its calls are priced
  again. GPT-5.6 and later write no cache for one-shot requests, and their cache writes are
  priced instead of leaving the call unpriceable. Earlier OpenAI models keep a conversation's cache
  for 24 hours at no extra price, and every OpenAI-style request names the conversation's
  `prompt_cache_key`. See [prompt caching](models/azure-ai-foundry/README.md#prompt-caching).
- `sixb deploy` only checks the server and ships releases. A release starts in its own slot beside
  the live one, takes traffic once it is healthy, and moves the routes and singletons back if it
  fails after the switch; a release with storage migrations still stops the live one while they
  run, and starts it again if the release fails. The server runs the deploy, so a
  dropped connection doesn't stop it, and a deploy loads the project once to migrate and check it.
  `sixb deploy check` checks a short list of [host requirements](docs/deployment/host-requirements.md),
  Chromium's libraries for projects that use Playwright among them.
- The Console browses each primitive by the folders its definitions sit in: syncs, datasets,
  pipelines, projections, connectors, object types, actions, workflows and rules show a tile per
  subfolder, such as `datasets/raw/erp`, and a search groups its matches by folder. Their list and
  get responses carry that `folder`. A project without subfolders sees its lists as before.
- Sandbox turns start and end cleanly. A background command runs up to its provider's limit, five
  hours on Vercel; a command the provider refuses to start is a tool error the agent reads and goes
  past; and a turn whose workspace could not be saved keeps its answer, with a
  `workspace_not_saved` diagnostic. An open Vercel sandbox extends its session while the agent
  uses it, up to your plan's maximum, so `sessionTimeoutMs` can stay short.
- `@sixb/pg` no longer fails a process whose first query reads a list of one, such as one board's
  pictures or one execution: Postgres refused it as a malformed array literal.
- `@sixb/sandboxes-smolvm` writes files through the command's input instead of its arguments, so
  a run no longer fails at start with "Argument list too long" when it installs `sixb`.

### Upgrade notes

- A storage provider of your own stores a sub-agent's `spec.readOnly` and `spec.inParentWorkspace`,
  each `true` or absent.
- The agent no longer has a tone of its own: Sixb stopped telling it to speak "not like a
  developer", to keep its work silent and to answer briefly. To keep that tone, add it to your
  `SIXB.md`, as a new project's [does](packages/create-sixb/template/SIXB.md). It now always says
  what it checked and what it could not, and in a repository conversation it commits and pushes
  when the project's `SIXB.md` asks it to, not only when the user does.
- `@sixb/azure-ai-foundry`: remove the `embeddings` option; embedding deployments use the project's
  resource and key. Responses and Chat calls go to
  `https://<resource>.services.ai.azure.com/openai/v1` instead of the project's path, so allow it
  if a firewall lists URLs. `foundry(name)` runs OpenAI deployments on Responses; use
  `foundry.chat(name)` to keep one on Chat. A deployment from a project connection is rejected for
  every protocol. Reasoning recorded before the upgrade is not replayed to the next turn of a
  conversation, since it was recorded for the project's path. A Claude call's cost reservation
  holds the one-hour cache write rate, twice the input price.
- `sixb deploy setup`, `sixb deploy access` and `sixb deploy ci` are gone: a server comes from your
  own provisioning and meets the [host requirements](docs/deployment/host-requirements.md), and
  [CI deploys](docs/deployment/github-actions.md) with a key or Tailscale you give it. A server set
  up before, running one deployment, keeps working as it is.
- `SshTarget` keeps `host` and `user` (still `"sixb"` by default): one deployment per server, on
  fixed ports. Remove `ports` and `standbyPorts` from `sixb.deploy.ts`.
- The first deploy after upgrading adopts the running deployment as its live slot, with no downtime.
  `@sixb/cli` and `@sixb/deploy-ssh` upgrade together: a commit whose `@sixb/deploy-ssh` is older
  can't be deployed with `--ref` by the new CLI.
- An env source no longer creates server tokens (`createServerToken` left the `EnvSource`
  contract). Put the token on the server when you provision it. A server reads with
  `read(env, { server: true, token })`, and a source that reads with the server's own identity sets
  `serverNeedsToken: false`, so the server needs no token file: Azure Key Vault does with
  `server: { identity: "managed" }`.
- `DeployTarget` loses `setup`, `access` and `ci`, a check's status is `ok`, `fail` or `warning`,
  and `DeployCheckContext` gains `chromium` and `envToken`. A check can carry `commands` that fix
  it, which `sixb deploy check` prints for someone with root to run on the server.
- A sandbox provider of your own declares `maxCommandTimeout` and caps a longer command timeout
  to it, and throws `SandboxRequestRefusedError` (from `@sixb/core/sandboxes`) for a request it
  refused before anything ran, so the workspace stays saveable.
- A run's diagnostics gain `workspace_not_saved`: code that switches over
  `AGENT_RUN_DIAGNOSTIC_CODES` handles it.

### Package versions

- `0.2.7`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/cli`,
  `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/lake-worker`,
  `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/deploy-ssh`,
  `@sixb/model-protocols`, `@sixb/anthropic`, `@sixb/azure-ai-foundry`, `@sixb/typesafe`,
  `@sixb/vercel-ai-gateway`.
- `0.2.6`: `@sixb/sandboxes-boxd`.
- `0.2.5`: `@sixb/cli-core`, `@sixb/env-azure-key-vault`.
- `0.2.2`: `@sixb/sandboxes-vercel`, `create-sixb`.
- `0.2.1`: `@sixb/env-doppler`, `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-azure`,
  `@sixb/sandboxes-local`, `@sixb/sandboxes-smolvm`.

## 2026-11-19 — Sixb 0.2.6

0.2.6 runs an OAuth connector's syncs once per connected account, lets people edit a message they
sent and rewind the conversation, moves a conversation between the cloud and a computer in either
direction, and deploys over SSH without downtime. The GitHub connector gains OAuth connections,
pull request merges and reviews, and GitHub Actions.

### Highlights

- An OAuth connector's sync runs once per connected account: each account has its own runs,
  checkpoint and failures, and a newly connected account starts its first read at once instead of
  waiting for everyone else's. `sixb.syncs.request()` runs every account you may run, or one with
  `connectionId`, and `sixb.syncs.accounts.list(connectorId)` returns each account with the latest
  run of each sync. The connector's page lists its accounts, the ones that need reconnecting or
  failed first, and syncs one from its row.
- Edit a message you sent: the conversation rewinds to it, the turns after it are undone
  (artifacts they wrote included), and a new turn starts from the edited message. An edit sent
  while a turn runs stops it first. Over HTTP,
  `POST /api/agent-threads/:threadId/messages/:messageId/edit`.
- Move a conversation between the cloud and a folder on a connected computer, in either direction
  and as often as needed: `sixb.agent.threads.moveToComputer()` and `moveToCloud()`, the place
  control in the conversation's header, or `/here` and `/cloud` in the terminal. A queued turn
  travels with its conversation, the transcript marks every move, and a conversation that comes
  back to a workspace reuses its prompt cache.
- A conversation remembers how far each person has read it, on every device.
  `sixb.agent.threads.list()` and `getById()` return the caller's `read` (their place, the newest
  message and how many messages someone else wrote since) and `lastRun`, enough to offer Continue
  or Retry. `sixb.agent.threads.markRead(threadId, { throughMessageId })` moves the place, or to
  the newest message without one; over HTTP, `PUT /api/agent-threads/:threadId/read`.
- A running Agent turn opened late, or after the stream dropped its place, shows everything it did,
  its sub-agents and the messages it read included, instead of its last few seconds. The worker
  logs each finished step to the run's `agents.runs.<runId>.steps` stream, and `/ws/agents` sends
  a `run.steps` frame before the live records. Deltas streamed within 50 ms go out as one record: a
  DeepSeek turn wrote one record per 4 characters, about 90,000 for 19 minutes.
- Deploy without downtime with `@sixb/deploy-ssh`: a release boots on standby ports beside the live
  one, Caddy switches to it once it is ready, and the retiring API and workers drain so requests
  and Agent turns in progress finish. Browsers reconnect their live views without a visible drop. A
  deploy whose release brings storage migrations still stops the live release first.
- Stop a server and its workers cleanly: on SIGTERM, HTTP servers and workers finish what they
  started before exiting, and a second SIGTERM no longer kills them mid-drain.
- Connect people's own GitHub accounts with `@sixb/connector-github`'s
  `github({ auth: { oauth: { clientId, clientSecret } } })`, or a GitHub App installation with
  `auth: { app }`. In a sandbox, `githubOAuth({ connector })` lets the Agent commit, open pull
  requests and attach files as the person who asked.
- Create and delete branches, open, merge and review pull requests, write inline comments, read
  check runs, and read, re-run, cancel and start GitHub Actions workflow runs with
  `@sixb/connector-github`.
- Transcription results carry `words`: each word with its `startMs`, `endMs` and, where the model
  labels voices, its `speaker`. The AI Gateway binding reads them from ElevenLabs and Azure
  models.
- The Usage page counts days, weeks and hours on the reader's calendar rather than UTC's, so its
  last bar is the reader's today: at 7 pm in New York the week no longer ends with tomorrow. A
  link to a picked day opens that day for a reader in any zone, and the accounting API buckets a
  series on the `timeZone` its query names, UTC when it names none.
- Let a server on an Azure VM read its Key Vault with the VM's managed identity:
  `@sixb/env-azure-key-vault`'s `azureKeyVault({ vaults, server: { identity: "managed" } })`, with
  a `clientId` for a user-assigned identity. `sixb deploy setup` then creates no app registration
  and no secret that expires, and a deploy the vault refuses prints the command that grants the
  identity access.
- The Agent wastes fewer turns: a stopped sandbox ends the turn and says so instead of retrying in
  it, a Vercel command that times out or is stopped ends with everything it started, a `cwd` that
  does not exist fails the command rather than the workspace, project commands in a sandbox run
  the project's own `sixb`, and reasoning replays only to the model that produced it. The system
  prompt names the model the run is on, and a misnamed property lists the properties the caller
  may see.
- Switching conversations no longer stalls the API: a thread's messages are checked once, and
  leave out what only replays to the model. The app loads a conversation when the pointer rests
  on it, keeps it loaded, and starts a new conversation on the last model chosen.

### Upgrade notes

- Run the migrations: PostgreSQL `107-agent-inbox-edits` to `109-sync-run-connections`, SQLite
  `104-agent-inbox-edits` to `106-sync-run-connections`. Every existing conversation's owner and
  participants start caught up.
- `sixb.syncs.request()` returns `{ runs }`, one per account, and so does
  `POST /api/syncs/:syncId/runs`. Code that read `result.runId` reads `result.runs[0]?.runId` for
  a sync of a connector without OAuth.
- `defineSync` refuses `mode: "snapshot"` on an OAuth connector, since a snapshot of one account
  would replace every other account's rows. Use `"merge"` and return `change.delete()` for records
  the provider deleted, or `"append"`.
- A run of an OAuth connector's sync queued before the upgrade ends cancelled without reading; the
  next trigger queues one run per account.
- A member sees the sync runs and run events of the project's accounts and their own, not a
  colleague's. The connector's managers still see everyone's.
- `@sixb/deploy-ssh` needs Caddy 2.7 or later; `sixb deploy check` stops on an older one and says
  how to upgrade. Each project also uses `standbyPorts`, `ports` + 10 by default, so projects
  sharing a server need ports 20 apart. The first deploy after the upgrade restarts the old
  supervisor once, and this release's migrations stop the services during that deploy.
- Each release on the server links to the shared `.env`, so `sixb deploy restart` applies an edit
  to it.
- A thread's messages over HTTP leave out `providerMetadata` and provider-state data, which only
  replay to the model.
- `AgentRunStreamEvent` has a new `agent.ui.steps` member, which `useAgentRunStream` and
  `createAgentRunSocket` deliver to `onEvent`. A reducer over these events should replace its
  parts with the event's chunks (see the app's `liveRunReducer`).
- A sandbox provider of your own throws `SandboxNotRunningError` when its sandbox has stopped, so
  the turn ends instead of retrying in it.
- A storage provider of your own implements `AgentStorage.reads`,
  `AgentRunStore.latestByThread`, the rewind an edit needs (`messages.deleteFromSeq`,
  `checkpoints.deleteAfterSeq`, approvals' `rewind`), and a sync run's `connectionId` with
  `listLatestByConnection`. Its `messages.deleteByRunId` and `deleteFromSeq` bring any read place
  past the newest message left back to it.
- `getAiAccountingOverview` takes an optional `timeZone`, an IANA name, and returns its periods on
  that calendar instead of always UTC's. Settings › Usage sends the browser's.
- A UTC offset such as `"+05:30"` is refused wherever a time zone is asked for: the overview's
  `timeZone`, a project's `timeZone` and the agent's requester zone. Name the zone instead, such as
  `"Asia/Kolkata"`.

### Package versions

- `0.2.6`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/cli`,
  `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/lake-worker`,
  `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/render-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/deploy-ssh`,
  `@sixb/model-protocols`, `@sixb/anthropic`, `@sixb/azure-ai-foundry`, `@sixb/typesafe`,
  `@sixb/vercel-ai-gateway`.
- `0.2.4`: `@sixb/cli-core`, `@sixb/broker-redis`, `@sixb/env-azure-key-vault`,
  `@sixb/connector-github`.
- `0.2.1`: `@sixb/sandboxes-vercel`, `create-sixb`.

## 2026-11-17 — Sixb 0.2.5

0.2.5 lets people steer or queue messages while the Agent works, adds designed documents that
print to PDF and show live data, runs one-off scripts against a deployment with `sixb run`, and
brings connection events, the boxd sandbox provider, the CallTrackingMetrics connector and Azure AI
Foundry image, speech, transcription, rerank and decision models.

### Highlights

- Send a message while a turn runs: `steer` reaches it at its next step, `queue` starts once it
  ends, and `send_now` stops it and starts. `POST /api/agent-threads/:threadId/messages` takes
  `delivery`, `…/inbox` routes read and change what waits, and the composer and the terminal
  offer all three.
- Design a `document` artifact as HTML with its own stylesheets: it shows as the pages it prints
  on, downloads as a PDF, fills its fields with live data from the object that holds it and from
  its queries, and is edited in place like a page of notes, together.
- The new `@sixb/render-worker` prints PDFs and pictures canvas boards in a blank sandbox, on a
  `renders` lane of its own, whoever wrote the version.
- Run a one-off script against the project with `sixb run scripts/fix.ts`, or on the deployment
  with `--deployed`, instead of shipping a throwaway Action.
- Start work when someone connects or disconnects an account with
  `events.connector(c).connected()` and `.disconnected()`, and list a connector's connections with
  `sixb.connector.connections(c).list()`. Microsoft sends Graph change notifications for people's
  own accounts, and `ensureSubscription` keeps a subscription alive.
- Remove Action-created objects the source no longer has with `.whenMissing("remove")` on a
  projection.
- Find files and text with the Agent's `glob` and `grep`. A sandbox whose save failed can be
  resumed with "Resume previous sandbox" or `sixb.agent.threads.restoreSandbox()`.
- A shared link's guest reads only the comment threads its link's guests started, and members see
  which those are.
- Run Agent commands in boxd microVMs with `@sixb/sandboxes-boxd`, and read CallTrackingMetrics
  calls with `@sixb/connector-ctm`.
- Read Meta ad accounts and their delivery with `@sixb/connector-meta`'s `client.ads`: a business
  portfolio's owned, partner-shared and pending ad accounts, `/me/adaccounts`, campaigns, ad sets,
  ads and creatives, and Ads Insights by level, day and breakdown, including Ads Manager's
  `results` and `cost_per_result`. Marketing API limits (codes 80000–80014) are retried like
  Graph throttling.
- Register an Azure AI Foundry deployment of `Microsoft-Decision-1` in `models.decision` with
  `@sixb/azure-ai-foundry`'s `foundry.decision("decision-1")`. `sixb.models.decision.evaluate()`
  and chat's Auto tier routing then run inside your Azure tenant, priced at Azure's USD 0.042 per
  million input tokens. `@sixb/typesafe` and Foundry share one System One codec.
- Register an Azure AI Foundry transcription deployment in `models.audio.transcription` with
  `@sixb/azure-ai-foundry`'s `foundry.transcription("transcribe")`: `gpt-4o-transcribe`,
  `gpt-4o-mini-transcribe`, `gpt-transcribe` and `whisper` are priced at Azure's retail rates, by
  token or audio second; `gpt-4o-transcribe-diarize`, which has no retail price, returns its text
  at unknown cost.
- Rerank search results with an Azure AI Foundry Cohere deployment through `@sixb/azure-ai-foundry`'s
  `foundry.reranking("rerank")`. Rerank v5 is priced at Azure's USD 0.02 (fast) and 0.05 (pro) per
  million input tokens; Rerank v4.0, billed per search, runs at unknown cost.
- Generate speech with an Azure AI Foundry `gpt-4o-mini-tts` deployment in `models.audio.speech`
  through `@sixb/azure-ai-foundry`'s `foundry.speech("tts")`, in MP3, Opus, AAC, FLAC or WAV,
  priced at Azure's USD 0.60 per million text tokens and USD 12 per million audio tokens.
- Generate and edit images with an Azure AI Foundry GPT Image, FLUX.1 Kontext [pro] or FLUX1.1 [pro]
  deployment in `models.image` through `@sixb/azure-ai-foundry`'s `foundry.image("image")`.
  Generations are priced at Azure's retail rates, per token or per image; GPT Image edits run at
  unknown cost.
- The chat folds its composer on narrow screens, keeps unsent drafts and open artifacts per
  conversation, follows live work steps, and renders Markdown without re-rendering messages.

### Upgrade notes

- Run the migrations: PostgreSQL `103-script-executions` to `106-agent-thread-inbox`, SQLite
  `100-script-executions` to `103-agent-thread-inbox`.
- Add `render` to any worker list you set yourself, or a `sixb worker render` process, in a
  project with a sandbox provider. `sixb worker-group` with no types includes it. Until then,
  canvas boards get no new pictures and PDFs wait.
- `Queues` gains a required `renders` lane, so a third-party queues provider must implement it.
- `MetaClient` has a new `ads` member; Page and Instagram clients have none. A project type that
  omits members from `MetaClient` to describe those clients (`Omit<MetaClient, "pages">`) omits
  `"ads"` too.

### Package versions

- `0.2.5`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`,
  `@sixb/lake-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/queues-bullmq`,
  `@sixb/deploy-ssh`, `@sixb/model-protocols`, `@sixb/anthropic`, `@sixb/azure-ai-foundry`,
  `@sixb/vercel-ai-gateway`, `@sixb/typesafe`, `@sixb/connector-meta`,
  `@sixb/connector-microsoft`, and `@sixb/render-worker`, `@sixb/sandboxes-boxd` and
  `@sixb/connector-ctm` (new).

## 2026-11-12 — Sixb 0.2.4

0.2.4 gives the Agent tools to edit files, ask questions and wait on its background work, sends
strict tool schemas each provider can take, lets DuckLake processes hand memory back between bursts,
and connects Instagram accounts with Instagram Login.

### Highlights

- Edit and create files with the Agent's `edit({ path, old_string, new_string, replace_all? })`
  and `write({ path, content })`. A file is changed only as the run last read it, so a change made
  meanwhile by the user, another process or the run's own `bash` is never overwritten. `read`
  replaces `view_file` and shows any file, images included.
- Ask the user with `ask`: one to four questions, each with up to four choices; the turn ends
  until they answer. A sub-agent's `ask` reaches its parent, and goes up to the user when only the
  user can answer.
- Wait on background commands and sub-agents alike with `wait({ ids, timeoutMs? })`, and stop
  either with `stop({ id })`. `publish_artifact({ id })` publishes a new version of an artifact.
  `bash_output`, `bash_stop`, `wait_agent`, `update_artifact`, `view_file` and `ask_parent` are
  gone; conversations that called them still continue.
- Mark a tool's schema strict with `strict: true` on `ModelToolSpecification`: each adapter sends
  it in the form its provider takes, or unconstrained when it can't. Anthropic keeps within its
  strict-tool limits, so a project with many tools no longer gets `400 Too many strict tools`.
  Arguments are read as the schema allows, so `"42"` for a number or `null` for an optional
  property no longer fail a call.
- Hand DuckLake memory back between bursts: DuckDB flushes freed memory as it goes, and drops its
  remote file cache after 60 seconds without work. A process waiting between runs holds about 0.1
  GB instead of 1 GB.
- Use a board running on a canvas in place, zoom an opened board like the canvas, and resize its
  page for the reader.
- Connect an Instagram professional account with its own credentials, without a Page or a
  business portfolio, with `@sixb/connector-meta`'s `meta({ appId, appSecret, accounts:
  "instagram", login: "instagram" })` (Instagram API with Instagram Login, the Instagram app's ID
  and secret). The connection reads and publishes on `graph.instagram.com`, and its 60-day token
  is refreshed at the first use after 30 days. `reauthenticate: true` asks for credentials on
  every sign-in, and `batch.execute` sends each read on its own there, since that host has no
  batch endpoint.

### Upgrade notes

- No migration. Upgrade the packages below together.
- The Agent's tools changed names (see above). Skills or project instructions that name the old
  tools should name the new ones.

### Package versions

- `0.2.4`: `@sixb/core`, `@sixb/agent`, `@sixb/app`, `@sixb/server`, `@sixb/cli`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`, `@sixb/lake-worker`,
  `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/rules-worker`,
  `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/model-protocols`, `@sixb/anthropic`,
  `@sixb/azure-ai-foundry`, `@sixb/vercel-ai-gateway`, `@sixb/connector-meta`.

## 2026-11-10 — Sixb 0.2.3

0.2.3 makes the data plane run on its own: the lake is retained and compacted, webhook changes are
stored before they are written, and every run lost by a worker comes back. Artifacts become live
documents people edit together, comment on and attach to objects; the app becomes an installed
phone app; and each person can connect their own accounts. The upgrade needs a plan: read the
upgrade notes first.

### Highlights

- Keep the lake healthy without a cron: DuckLake compacts datasets after the commits that need
  it, retention removes replaced versions on a built-in schedule set by `lakeMaintenance`, and
  Console › Lake health shows what waits. The new `@sixb/lake-worker` runs it.
- `sixb.datasets.ingest` stores changes and returns at once; a worker writes what waits as one
  version per flush. A pipeline step that replaces a keyed output stores only the rows that
  changed.
- Bring back what a lost worker left: the orchestrator resumes queued and running syncs,
  pipelines, workflows, projections and webhook deliveries, worker leases are renewed while a run
  works, and one run of a sync runs at a time.
- Edit a canvas live with others: who is there shows over the canvas, the Agent's changes merge
  with yours, and edits work offline until saved. Comment on a board's words, pictures and colors,
  and send comments to the Agent, which resolves or answers them. Each board keeps a picture.
- Artifacts change their current version until someone creates one with
  `sixb.artifacts.freeze(id)`, and restore points put back what an Agent turn changed.
- Hold an artifact in an object property with `ref.artifact()`: whoever reads the object reads
  the artifact, object pages show it, forms pick it, and a shared link's visitor follows it live
  and comments as a guest. `ArtifactViewer` shows one in a page of your own.
- Install the app on a phone like a native one: `AppShell` builds a top bar, a tab bar and a More
  sheet from the nav, screens push and pop, and the installed app opens offline and resumes.
  Loading states take the shape of what loads.
- Start a conversation from your phone that runs on your computer, or in a sandbox from the
  page's own picker with `newThreadSandbox` and `newThreadControls`.
- Let each person connect their own accounts with `owners: ["user"]` on a connector: syncs bring
  in everyone's data, each person sees only their own. Microsoft 365 connects people with OAuth,
  and `entraDirectory()` suspends whoever leaves Entra and ends their connections, as
  `sixb.users.suspend()` does from code.
- Keep a project's values in Azure Key Vault with `@sixb/env-azure-key-vault`, and run
  `sixb env init` on any source.
- GitHub gains branches, attachments, pull requests, stacks, commits and issue tracking;
  QuickBooks gains estimates and 26 more Accounting resources with incremental sync.
- Connect Instagram professional accounts without a Facebook Page with `@sixb/connector-meta`'s
  `meta({ appId, appSecret, configId, accounts: "instagram" })` (Instagram API with Unified
  Login): each connection is one shared account, published and read with the grant's system user
  token. Give Facebook videos and reels a custom thumbnail with `videos.create({ thumb })` and
  `facebookVideo(id).thumbnails.create({ source })`.
- `@sixb/broker-redis` expires idle streams once their records leave age retention.

### Upgrade notes

Read this first: lake retention starts on its own, and what it deletes does not come back. In order
(`sixb deploy` does steps 3 to 5):

1. **Decide what the lake keeps.** Replaced versions go after 7 days, and the files only they read 7
   days later. Set `lakeMaintenance` now if that is not what you want.
2. **Install and compile.** All `@sixb/*` move together, and `@sixb/lake-worker` arrives through
   `@sixb/cli`. See _What stops compiling_.
3. **Stop the old services.** Old workers get `killTimeoutMs` to finish, 70 s under `sixb deploy`;
   a run they leave behind ends 24 hours after it started.
4. **Migrate and check, with services down.** `sixb db migrate`, then `sixb check` and
   `sixb lake check`. This is the first step that opens DuckDB 1.5.6, so a host that cannot fetch the
   new extension fails here. The `ALTER`s take no `lock_timeout`: behind a long report on `sync_runs`
   or `pipeline_runs` they wait, and so does every reader behind them.
5. **Look at what `sixb check` counts, then start.** See _What a restart picks up_.
6. **After.** `/api/status` reads `unknown` until the first beat: a monitor on `== "ok"` alerts for up
   to one beat. Regenerate clients.

To roll back to 0.2.2, stop `ingest` traffic and let the inbox drain first: 0.2.2 does not read
`dataset_ingest_deliveries`, so what waits there stays until you roll forward. A run holding an
execution token stays `running` on 0.2.2, whose workers skip it.

#### What stops compiling or starting

- `@sixb/ducklake`: `lakeStorage.runMaintenance()` and its `DuckLakeMaintenanceOptions` and
  `DuckLakeMaintenanceReport` types are gone. Call `lakeStorage.maintenance.applyRetention()`.
- Artifacts: `sixb.artifacts.publish(id, input)` is now `sixb.artifacts.update(id, input)`
  (`PublishArtifactRuntimeInput` becomes `UpdateArtifactRuntimeInput`), and
  `POST /api/artifacts/{id}/versions` is now `PUT /api/artifacts/{id}/content`. A write replaces
  the artifact's current version instead of adding one; `sixb.artifacts.freeze(id)` creates a
  version. Regenerate clients.
- `sixb.datasets.ingest` returns `{ deliveryId, changes }`: `outcome`, `version` and `rowsRead` are
  gone. See _What changes at runtime_.
- `sixb.scheduler` and the `SchedulerController` type are gone: nothing outside tests called them.
  Cron runs in the orchestrator's maintenance loop, through `host.startMaintenance()`.
- `services.scheduler` is no longer a `sixb deploy` setting. Remove it. A deployment with
  `orchestrator: false` runs no cron.
- `sixb scheduler` is gone: `sixb orchestrator` runs cron schedules now. The command exits with an
  error, so a process manager left on it shows up. Remove that process. During the rollout, stop the
  old scheduler before the new orchestrator starts, or occurrences due in between fire twice.
  `sixb deploy` does this for you: it stops every service of the old release first.
- `sixb lake cleanup --expire-older-than` and `--delete-older-than` are now `--keep-versions-for`
  and `--delete-files-after`. A server cron on the old flags fails. A version now ages from the
  commit that replaced it, not from its own, and neither may be under an hour. The command defaults
  to the project's `lakeMaintenance` instead of 7 days, and runs until nothing is left instead of
  one pass.
- `Queues` gains a required `lake` lane, so a third-party queues provider must implement it. Without
  it `sixb orchestrator` fails to request cleanup, once a minute, and reports it through
  `maintenance.pass.failed`. A third-party `LakeStorage` needs nothing: `maintenance` is optional.

#### What to migrate

- Storage gains `maintenance_heartbeats`, `lake_retention_runs`, `dataset_ingest_deliveries` and
  `dataset_ingest_state`, and `sync_runs`, `pipeline_runs`, `webhook_runs` and `projection_runs`
  gain columns. Migrate before starting the new services.
- `@sixb/ducklake` runs on DuckDB 1.5.6 (from 1.5.2) and a checked DuckLake build, `ac7595b0`. The
  first process that opens the lake installs that extension over the network, so a host that cannot
  fetch it fails there. Any other build logs a warning and still opens the lake.

#### What runs where

- `sixb api` no longer delivers events left undelivered or purges expired records: run
  `sixb orchestrator`, even with no schedules. It warns at startup. `sixb deploy` runs one unless
  `services.orchestrator` is `false`.
- Only the orchestrator brings back a run that lost its worker. Without one, a lost sync run stays
  `running`, and later runs of that sync wait behind it.
- The new `@sixb/lake-worker` runs lake retention and writes ingested changes, as worker type `lake`.
  `sixb worker-group` with no types and `sixb deploy` include it, in the existing process. A
  deployment that lists its worker `types`, or a `sixb worker-group` given a list, must add `lake`:
  both warn when it is missing, and until then nothing cleans the lake and changes wait, shown in
  Console › Lake health. It starts for any dataset with a primary key.
- Separate `sixb worker <type>` processes get no such warning at startup: add a `sixb worker lake`
  process. Until then the orchestrator's output, `sixb check` and Console › Lake health say that no
  lake worker has run cleanup, and `sixb check` names the datasets whose changes nothing writes.
- No orchestrator is needed for webhooks to reach the lake. Keep it on all the same: it reports
  changes that wait, and asks again for a write the queue lost when no other `ingest` call comes.
- `createSixbServer` keeps delivering events and purging records, and writes what `ingest` stores
  before the call returns, since no lake worker would. Pass `ontologyMaintenance: false` to it if
  your process also runs an orchestrator, and `ingestFlush: false` if a lake worker runs for the
  project. `sixb api` passes both. An embedded server runs no cron, no lake retention and no report
  of changes that wait.

#### What a restart picks up

- The orchestrator's new `runs` pass brings back what lost its job, however old: a queued run starts,
  and a running run whose lease lapsed resumes. A run lost for a week ends `cancelled` instead, and
  so does a run an older version left running, 24 hours after it started. `*.run.finished` fires for
  those, and a schedule on it with them.
- `sixb check` counts what will go on and what will end. Workflows are the ones with side effects,
  so read them before you start:
  ```sql
  SELECT status, count(*), min(queued_at) FROM workflow_runs
  WHERE status IN ('queued','running') GROUP BY status;
  ```
- The first `triggers` pass looks at each dataset once, and may start a pipeline for a change no run
  read. The first `lake-retention` request deletes what step 1 of these notes says.

#### What changes at runtime

- A stopped worker no longer ends a run: it stays `running` and the next delivery resumes it, so
  `*.run.finished` with `cancelled` stops firing at deploys. A run that loses its worker five times
  ends `failed`. `attempt` joins the sync and pipeline run APIs, and the Console run rows.
- A worker that dies gives its job back after a minute, not 15: the lease of syncs, pipelines,
  projections, workflows and lake jobs is renewed while they run, so only a lost worker waits it out.
- One run of a sync runs at a time: a queued run waits for the running one, and triggers join it.
  Datasets stay multi-writer.
- A webhook retry during a live delivery gets `503` with `Retry-After`, not `202`. A delivery whose
  process died runs its handler again on the retry, so handlers must be idempotent.
- `sixb.datasets.ingest` stores the changes and returns before they are in the dataset; a worker
  writes what waits as one version. Code that read the dataset right after `ingest` must be
  triggered by the version instead: `defineSchedule("x").on(events.dataset(x).updated())`, attached
  to the sync, pipeline or workflow. In tests, and in an embedded server, `ingest` still writes
  before it returns.
- `ingest` refuses, by throwing, a value the lake cannot hold when it can tell, such as a date
  DuckDB does not read. One found later sets its call aside for a week: `sixb lake rejected` prints
  it, and Console › Lake health counts it. Nothing else behind it waits.
- During a rollout, a lake worker older than the API keeps retrying what it would refuse, until it
  runs the same code. Finish the rollout: changes wait for it. Rolling back past a definition leaves
  the same wait, until you roll forward.
- DuckLake compacts a dataset on its own, in the process that wrote, after the commits that need
  it. Compaction never creates a dataset version, and time travel reads the same rows after it.
- DuckLake hands memory back between bursts of work: DuckDB returns what its queries freed to the
  system within seconds (`allocator_background_threads`, and an allocator flush from 32 MB instead
  of 512 MB), and after a minute without DuckDB work each process drops DuckDB's cache of remote
  files (`duckdb.releaseMemoryAfterIdleMs`). A project's own `duckdb.config` still wins. See
  _Memory_ in the `@sixb/ducklake` README.
- A pipeline step that replaces a keyed output now stores only the rows that changed, so projections
  of it apply only those. A version that changes no row is still recorded, and fires no
  `updated()`.
- An automatic dispatch that fails no longer holds the routes behind it. An outage retries until it
  ends, and a failure about one event, such as a mapper that throws, is reported and dropped.
  `packages/orchestrator/README.md` lists what can be lost.
- A cron occurrence the broker refuses is retried until accepted, and fails the `cron` pass
  meanwhile, instead of being reported once and lost.
- `@sixb/broker-redis` expires a stream with `maxAgeMs` once it is idle: its records `maxAgeMs`
  plus a minute after the last append, its metadata a day later. A finished agent run's stream
  used to keep every record until someone read it again. Streams written before the upgrade get
  their expiry the next time they are read; one nobody reads again keeps its keys until deleted.
- `/api/status` reads a heartbeat the orchestrator writes to storage. `status` can now be `unknown`,
  and `maintenance` holds `owner`, `beatAt`, `stale`, `passes` and `outbox` instead of the last pass
  of the process that answered.
- `onError` gains `maintenance.pass.failed`, `orchestrator.dispatch.failed`, which carries `dropped`,
  `lake.retention.failed`, `dataset.ingest.flush.failed` and `dataset.ingest.rejected`, and the
  error catalog `dataset.change_refused`. `@sixb/core/lake-storage` exports `LakeValueRefusedError`
  and `DatasetSequenceConflictError`. `InMemoryBroker` now honors `idempotencyKey`, as Redis and NATS
  do.

### Package versions

- `0.2.3`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/app`, `@sixb/ui`, `@sixb/cli`,
  `@sixb/cli-core`, `@sixb/agent`, `@sixb/orchestrator`, `@sixb/pg`, `@sixb/sqlite`,
  `@sixb/ducklake`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`, `@sixb/broker-redis`,
  `@sixb/queues-bullmq`, `@sixb/auth-oidc`, `@sixb/connector-github`, `@sixb/connector-meta`,
  `@sixb/connector-microsoft`, `@sixb/connector-quickbooks`, and `@sixb/lake-worker` and
  `@sixb/env-azure-key-vault` (new).

## 2026-11-07 — Sixb 0.2.2

0.2.2 gives the Agent the web, background commands and the workspace's own instructions, runs it
on your computer from the desktop app, and plans PostgreSQL member reads over only the types they
reach.

### Highlights

- Search the web with the Agent's `web_search` tool whenever the project has a web search model,
  now a model kind of its own in `models.webSearch`. Every Vercel AI Gateway language model
  carries one (`gateway.webSearch("perplexity" | "exa" | "parallel")`), and `exaSearch` from
  `@sixb/connector-exa` is another. Searches are recorded and cost-limited like any model call.
- Read pages with `web_fetch({ url, question? })`, within the sandbox's network: HTML becomes
  markdown, a large page is saved to a file the Agent reads in pieces, and a question is answered
  from the page. Narrow both tools with `agent.web: { allowedDomains, blockedDomains }`, or turn
  them off with `agent.web: false`.
- Run commands in the background with `bash({ run_in_background })`, `bash_output` and
  `bash_stop`. A command gets 2 minutes by default and up to 10, where it had 30 seconds. The app
  and the terminal show a running command as a live card, and either can stop it.
- Read the workspace's `AGENTS.md` (else `CLAUDE.md`) from the repository root down to the working
  folder into the Agent's instructions, after Sixb's rules and `SIXB.md`.
- Run the Agent on your computer from the desktop app: a new conversation runs in a folder you
  choose, and `sixb connect` keeps the computer available without `sixb` open. `sixb agent` sends
  to a conversation from anywhere and follows whatever runs it.
- Plan a member's PostgreSQL reads over their own types' partitions, index view conditions, keep
  object statistics fresh between publications, and serve descending sorts from ascending sort
  indexes. Every framework connection starts with `jit = off`.
- Connect the only account on return from OAuth instead of stopping at account selection.
- DuckLake fetches missing DuckDB extensions over HTTPS, so a lake opens where plain HTTP is
  blocked.
- Delete Pipedrive persons and organizations with `persons.delete(id)` and
  `organizations.delete(id)`.

### Upgrade notes

- Run the migrations: PostgreSQL `087-agent-computer-background-commands` and
  `088-web-search-model-kind`, SQLite `084-agent-computer-background-commands` and
  `085-web-search-model-kind`. PostgreSQL re-prepares each object type's partition once.
- Vercel AI Gateway projects get `web_search` with no configuration, and every project gets
  `web_fetch`. Set `agent.web: false` to keep the Agent off the web. `web_search` and `web_fetch`
  are reserved tool names: a model's own tool by that name fails at startup unless `agent.web` is
  `false`.
- `@sixb/connector-exa` `0.2.1` removes `@sixb/connector-exa/agent-tools` (`exaWebSearch`,
  `exaWebFetch`). Use `models: { webSearch: [exaSearch({ apiKey })] }` instead.
- A computer runs messages sent from the web only in folders allowed on it, per project, and the
  list starts empty: allow a folder again from the terminal or the desktop app.
- Equal values in a sort now follow the last sorted property's direction on every store.

### Package versions

- `0.2.2`: `@sixb/core`, `@sixb/agent`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`,
  `@sixb/vercel-ai-gateway`.
- `0.2.1`: `@sixb/app`, `@sixb/client`, `@sixb/desktop`, `@sixb/cli-core`, `@sixb/anthropic`,
  `@sixb/connector-exa`, `@sixb/connector-pipedrive`.

## 2026-11-05 — Sixb 0.2.1

0.2.1 runs pipelines and syncs only when there is something new to read, and keeps cost limits
working on Vercel AI Gateway bindings that set provider options.

### Highlights

- An automatic Pipeline or Sync trigger (event or cron schedule) joins a run of the same Pipeline
  or Sync that is still waiting to start, instead of queueing one run per trigger: the waiting run
  reads the latest inputs when it starts. A trigger that arrives while a run is running queues one
  new run, which later triggers join. Workflow triggers and manual requests keep one run each.
- A dataset version records `rowsChanged` and `lineageChanged`, and `dataset.version.committed`
  carries both. `events.dataset(X).updated()` fires only for a version that changed rows or
  markings, so a version that only records new input versions no longer wakes downstream
  schedules. DuckLake `readChanges` skips the table when no version in between changed rows.
- On a dataset with `sequenceBy`, a newer delivery that differs from the stored row only in its
  sequence column keeps the row: a webhook that re-reads an unchanged record no longer re-runs
  what reads the dataset.
- A Sync or Pipeline job that fails before starting its run retries twice, then fails the run,
  instead of leaving it queued.
- Vercel AI Gateway reserves a call at its model's catalog rates whatever its provider options,
  and at the dearest of its fallback models. Bindings that set `anthropic.thinking` or another
  provider option no longer fail every call under a cost limit.

### Upgrade notes

- No migration. Upgrade the packages below together.
- Fewer runs: Pipelines and Syncs triggered by schedules may now share one run, and
  `updated()` schedules skip versions that changed no rows.

### Package versions

- `0.2.1`: `@sixb/core`, `@sixb/agent`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/ducklake`, `@sixb/lake-local`, `@sixb/agent-worker`,
  `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`, `@sixb/vercel-ai-gateway`.

## 2026-11-04 — Sixb 0.2.0

0.2.0 completes secure and traceable execution
([#360](https://github.com/sixb-ai/sixb/issues/360)): every operation runs in one execution
context, every protected read goes through one authorization model, markings follow data from
datasets to ontology properties, and current values can be traced to their source. Every package
moves to `0.2.0`.

### Highlights

- Explain where an object's values come from with `sixb.objects(T).lineage(id)` and
  `linkLineage(input)`: the projection, dataset version and columns behind each property, or the
  Action or write that edited it, who asked for it and the value it replaced. Walk a dataset
  version upstream with `sixb.datasets.lineage(dataset, { versionId, depth })`. Each step is
  authorized on its own, and a hidden step is counted, not described. The API serves the same
  reads, and an object page shows "Where this value comes from" for each property.
- Reorganize the app into Settings for everyone (Personal, Developers, Memory), project settings
  for admins (Members, Usage, Activity), and one Console for the project's developers (syncs,
  pipelines, ontology, logs), opened with `can.observe(project.console)`.
- Declare the variables a project needs in `sixb.env.ts`; `sixb dev` and `sixb check` stop on a
  missing one. Keep the values in Doppler with `@sixb/env-doppler` and `sixb env init`, `pull`,
  `set` and `status`, and let `sixb deploy` write each server's `.env` from it.
- Budget each conversation against its model's context: the Agent measures each model's bytes per
  token on the project's runs, saves tool outputs too large for the context to files it reads in
  pieces, and compacts idle or long conversations toward the model's limit. A context meter beside
  the model, `/context` in the terminal and the API show what each part of a conversation uses.
- Continue a conversation that runs on your computer from the web, or move it to the cloud.
- Cap agent runs at a number of model calls with `agent: { maxSteps, subagentMaxSteps }`,
  `defineAgentStep({ maxSteps })` and `spawn_agent`; sub-agents and workflow AI tasks stop at 500
  by default.
- Give Actions the `client` of the request that asked for them, revoke shared links from Actions
  and workflow steps with `sixb.shares.revoke`, and brand a dead shared link with
  `app/shared-unavailable.tsx`. `useDesktop` tells an app it runs in the desktop app.
- Partition PostgreSQL objects by object type, so a query plans against its own type's indexes,
  and keep idle connections for a minute. Links are read as the ontology declares them on every
  provider, and live object queries refresh only when a type they read changes.
- Manage Pipedrive fields, options and labels, and price one-hour cache writes on Anthropic routes
  through Vercel AI Gateway.

### Upgrade notes

- Upgrade every Sixb package to `0.2.0` together: `^0.1.x` ranges do not accept `0.2.0`. Rebuild
  application assets.
- Run the migrations: PostgreSQL `084-agent-token-rates` to `086-partition-objects`, SQLite
  `082-agent-token-rates` and `083-agent-computer-sessions`. PostgreSQL `086` locks the objects
  table while it copies every object into a partition of its type: plan for that pause, and
  rehearse it on a copy of a large database first.
- The routes that wrote objects, links and telemetry directly are removed: `PUT
  /api/objects/:type/:id`, `PUT` and `DELETE …/links/:linkId`, and `POST
  …/telemetry/:propertyId`. Change the ontology through Actions; code keeps writing in process
  with `sixb.objects(…).upsert()`.
- The `visibility` export in `app/layout.tsx` is removed. Grant the Console with
  `can.observe(project.console)` in a role.
- Core no longer exports `matchingAgentUsageAnchor`, `agentContextBytesPerToken` and
  `measureAgentContextRequest`, and `@sixb/agent` no longer re-exports core's context budget:
  import it from core.

### Package versions

- `0.2.0`: every published Sixb package, and `@sixb/env-doppler` (new).

## 2026-11-03 — Pipedrive connector 0.1.4

- `@sixb/connector-pipedrive` `0.1.4`: manage person, organization, deal and product fields with
  `create`, `update`, `delete`, `addOptions`, `updateOptions` and `deleteOptions`, including the
  labels on contacts through the built-in `label_ids` field. `get` and `list` accept
  `include_fields`. `PipedriveField` now has the v2 shape, so read `field_name` instead of `name`;
  `key`, `id`, `edit_flag` and `active_flag` are no longer typed.

## 2026-10-31 — Framework 0.1.26

### Highlights

- Work with the Agent from your terminal: `sixb` alone opens Sixb, and a conversation can run on
  your computer, in the folder you opened it in. `sixb agent "..."` asks once from a script.
- One agent harness for every runner, in the new `@sixb/agent` package. A runner outside the
  worker reaches its run over HTTP; the agent worker becomes the cloud runner.
- Keep the run's token out of the Agent's commands: every sandbox provider adds it to API requests
  where commands cannot read it. The commands call the normal API; `/__sixb/agent-api` is gone.
- Agent turns have no time or step limit, and sub-agents run beside their turn, without a queue.
- Redesign the composer: one settings chip for model, thinking and permissions, a `+` menu, slash
  commands, pasted images, files sent alone, and writing while the Agent answers. A notification
  sound plays when a turn ends.
- Look a member up by email with `sixb.users.get({ email })`, map `ref.user()` properties from
  member emails with `userRef.fromEmail(column)`, and seed members in tests with `seedTestUsers`.
- Read datasets, syncs and pipelines with `sixb datasets`, `sixb syncs` and `sixb pipelines`.
- Speed up object queries on PostgreSQL and SQLite, and cut about 30 s from an SSH deploy.
- Anthropic prices models from models.dev, shows thinking summaries and caches agent prompts by
  default; Vercel AI Gateway caches what agents reuse. Connect Facebook Pages through Facebook
  Login with the Meta connector.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server and CLI together to `0.1.26`, with
  `@sixb/agent` `0.1.0`. Upgrade the other packages listed below; rebuild application assets.
- Run the migrations: PostgreSQL `082-agent-run-cancel-requests` and `083-agent-thread-runs-on`,
  SQLite `080-agent-run-cancel-requests` and `081-agent-thread-runs-on`.
- A custom sandbox provider must set `supportsRequestCredentials`; `createSixb` fails at startup
  otherwise. smolvm and Apple Container commands no longer run as root: bake tools into the image,
  which needs Bun or Node.
- An approval-gated call must be sent as `application/json` (415 otherwise).
- Removed: `queues.agentChildren`, `turnTimeoutMs`, `defaultMaxSteps`, `--agent-turn-timeout`,
  `SIXB_AGENT_TURN_TIMEOUT` and `services.workers.agentTurnTimeout`.
- `@sixb/app` replaces `ModelControls`, `AutoModelChip` and `ApprovalModeChip` with
  `ComposerSettings`.
- New projects need Bun 1.4.4 or later.

### Package versions

- `0.1.26`: `@sixb/core`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.24`: `@sixb/client`.
- `0.1.18`: `@sixb/app`.
- `0.1.10`: `@sixb/cli-core`.
- `0.1.9`: `@sixb/vercel-ai-gateway`.
- `0.1.8`: `@sixb/queues-bullmq`, `@sixb/sandboxes-vercel`.
- `0.1.7`: `create-sixb`, `@sixb/broker-redis`, `@sixb/sandboxes-apple-container`,
  `@sixb/sandboxes-local`, `@sixb/sandboxes-smolvm`.
- `0.1.6`: `@sixb/anthropic`, `@sixb/azure-ai-foundry`, `@sixb/connector-meta`.
- `0.1.4`: `@sixb/deploy-ssh`.
- `0.1.3`: `@sixb/model-protocols`.
- `0.1.2`: `@sixb/sandboxes-azure`.
- `0.1.0`: `@sixb/agent` (new).

## 2026-10-29 — Framework 0.1.25

### Highlights

- Embed other sites in pages: `SIXB_APP_FRAME_ORIGINS` lists the exact origins an `<iframe>` may
  load, in production and in `sixb dev`.
- Redraw the device sign-in pages: the code shows one character per cell on both screens, and the
  account and its groups sit above Deny and Authorize.
- Check text over photos in Agent slides: a text box with too little contrast against the image
  under it is reported, and edge-to-edge photos no longer count as running into the footer.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server and CLI together to `0.1.25`. Upgrade
  the app to `0.1.17`; rebuild application assets.

### Package versions

- `0.1.25`: `@sixb/core`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.17`: `@sixb/app`.

## 2026-10-28 — Framework 0.1.24

### Highlights

- Dictate a message in the Agent chat. Declaring `models.audio.transcription` adds a microphone to
  the composer; the recording goes to the project's own model and is never stored.
- Transcribe audio passed as bytes, `{ data, mediaType }`, without writing it to blob storage.
- Ask whether the caller may run models with `sixb.models.canRun()`, or `capabilities.run` on
  `GET /api/models`.
- Record speech in the browser with `createRecordingSpeechRecognizer` and show it with
  `DictationWaveform` from `@sixb/ui`.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server and CLI together to `0.1.24`. Upgrade
  the client to `0.1.23`, the app to `0.1.16` and the UI to `0.1.8`; rebuild application assets.

### Package versions

- `0.1.24`: `@sixb/core`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.23`: `@sixb/client`.
- `0.1.16`: `@sixb/app`.
- `0.1.8`: `@sixb/ui`.

## 2026-10-28 — Framework 0.1.23

### Highlights

- A chat turn whose sender chose no approval mode runs in `auto` again: nothing waits for an
  approval until the user picks a stricter mode.
- Redraw the default Agent UI: a threads button and list, a composer menu, and reworked approval,
  model and delegation cards.
- Suggest project members when sharing a conversation.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server and CLI together to `0.1.23`. Upgrade
  the app to `0.1.15` and the UI to `0.1.7`; rebuild application assets.

### Package versions

- `0.1.23`: `@sixb/core`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.15`: `@sixb/app`.
- `0.1.7`: `@sixb/ui`.

## 2026-10-27 — Framework 0.1.22

### Highlights

- Approve what the Agent changes. Each user picks a mode, `manual` (the default), `accept-edits`
  or `auto`; a call that waits shows as a card in the reply, with Approve, Deny and "Always allow",
  and the turn resumes once it is decided. `sixb.agent.approvals` and `approvalMode` do the same in
  code.
- Let the Agent delegate again: `spawn_agent`, `wait_agent` and `message_agent` run sub-agents in
  threads of their own, each shown as a card under the work that spawned it. A child can ask its
  parent a question, hand files back, and keep its workspace while paused.
- Give the Agent a memory: a user repo and a project repo it reads before each turn and saves to,
  shown in the chat and correctable in Settings › Memory. `sixb.agent.memory` reads
  and saves it; `can.manage(agent.memory)` changes the project's.
- Share a conversation with other members, who read and write in it, or continue it in a
  conversation of their own. `can.observe(agent.threads)` reads other users' conversations.
- Configure language tiers, `models.language: { light, standard, heavy }`, and let Sixb pick the
  tier of each chat turn (Auto), or name a tier in code. Generate images and speech with
  `sixb.models.image` and `sixb.models.audio.speak`, priced on one rate card per model, and call
  the catalog from the API and `sixb models` with `can.run(project.models)`. AI usage breaks
  down by model kind.
- Add pages (small web apps on live data, keeping state with `sixb.state`), canvases, and live
  sheets that read queries as their reader. Sheets can be edited, filtered, sorted and totalled,
  with computed columns, and download as `.xlsx`; a value the reader may not see shows as locked.
- Grant only some objects of a type with `can.view(Type).where(...)`, including
  `currentUser()` to match the reading user. Reads, writes, events, telemetry, rules and Actions
  all follow the condition.
- Declare unique properties with `prop(..., { unique: true })` and get an object by one, in code,
  over HTTP and with `sixb objects`. A duplicate fails with `object.unique_violation`.
- Read the member directory with `sixb.users` and `useUsers`, granted with
  `can.view(project.users)`; user references show member names, and schedules can start on member
  events. Members edit their name in Settings › Personal.
- Redraw the CLI with OpenTUI: `sixb dev` and `sixb deploy` keep a live footer, and every other
  command prints plain text.
- Manage GitHub releases and their assets with the GitHub connector, and list directory users with
  the Microsoft connector.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server, client, and CLI together to `0.1.22`.
  Upgrade the app to `0.1.14`, the UI to `0.1.6`, CLI core to `0.1.9`, and the model providers,
  auth strategies and connectors listed below; rebuild application assets.
- Run the migrations: PostgreSQL `069-artifact-kinds` to `081-subagent-questions`, SQLite
  `067-artifact-kinds` to `079-subagent-questions`. `073`/`071-unique-values` backfills unique
  values.
- A chat turn whose sender chose no approval mode now runs in `manual`: its Actions and workflow
  starts wait for an approval. Code that requests turns and expects them to act passes
  `approvalMode`, or sets its principal's default with `sixb.agent.preferences.update`.
- `LanguageModelRateCard` becomes `ModelRateCard`, and its `unit` field is removed.
- `can.observe` accepts only the project surfaces it lists.

### Package versions

- `0.1.22`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.14`: `@sixb/app`.
- `0.1.9`: `@sixb/cli-core`.
- `0.1.8`: `@sixb/connector-google`, `@sixb/vercel-ai-gateway`.
- `0.1.7`: `@sixb/auth-magic-link`, `@sixb/auth-oidc`.
- `0.1.6`: `@sixb/ui`, `create-sixb`, `@sixb/connector-github`.
- `0.1.5`: `@sixb/anthropic`, `@sixb/azure-ai-foundry`.
- `0.1.4`: `@sixb/connector-microsoft`, `@sixb/connector-rest`.
- `0.1.3`: `@sixb/deploy-ssh`.
- `0.1.2`: `@sixb/model-protocols`, `@sixb/blob-azure`.
- `0.1.1`: `@sixb/typesafe`.

## 2026-10-21 — Framework 0.1.21

### Highlights

- Let the Agent deliver its work as artifacts: documents, sheets with their grid and charts, slide
  decks and files, each versioned. `publish_artifact` and `publish_artifact_version` publish them
  from the sandbox, and the thread's latest versions are installed before each turn so the Agent
  revises what it published. `sixb.artifacts` and `/api/artifacts` create, publish, list, read and
  delete them; a user or service account reaches only its own.
- Show artifacts in the app: a viewer beside the conversation, a page at `/artifacts/:artifactId`,
  and a gallery at `/artifacts` filtered by kind. `@sixb/core/artifacts` is the public,
  browser-safe subpath, and the viewer-to-deck frame protocol is versioned as `sixb-frame/1`.
- Record app activity with `createSixb({ activity: { enabled: true } })`: visits, page views and
  the interactions an app marks by name, with a click marker and `trackSixbEvent(name)` from
  `@sixb/client/browser`. Observability › Activity lists a period's users, visits and page views,
  each visit's timeline, and a user's active days and connections. Grant it with
  `can.observe(project.activity)`.
- Let an Agent step declare its own sandbox with `defineAgentStep({ sandbox })`: its runs get a
  fresh sandbox from that factory's recipe, with the repository checked out and credentials issued
  host-side, destroyed when the run ends.
- Let a GitHub App sandbox open pull requests: write access also covers the GitHub API for the
  repository, with the token injected outside the sandbox and commits attributed to the App's bot.
  Request credentials can match a path prefix and a list of methods; the Vercel provider injects
  them into ephemeral sandboxes too.
- Let pipeline steps read marked columns. Each dataset version records the source columns its
  values come from, its markings follow that lineage through SQL and `.run()` steps, and
  `dataset.pick(...)` narrows a step input to some columns. Objects keep the markings of the
  version their projection applied, so removing a marking from a step does not reveal old values.
- Keep each dataset's latest version, and each projection's applied version, when DuckLake
  maintenance expires snapshots. Bound DuckLake version lookups to the snapshots above them, so a
  lookup reads a few rows whatever the catalog history length.
- Redact marked properties once per object type instead of rebuilding every row, and stop
  collecting PostgreSQL statistics on plan work payloads.
- Apply only a theme chosen in the app before first paint, so apps without a `ThemeProvider` no
  longer load dark on a dark OS.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server, client, and CLI together to `0.1.21`.
  Upgrade the app to `0.1.13`, the UI to `0.1.5`, DuckLake to `0.1.9`, the local lake to `0.1.7`,
  the GitHub connector to `0.1.5`, and Vercel sandboxes to `0.1.7`; rebuild application assets.
- Run the migrations: PostgreSQL `063-artifacts` to `068-activity-interactions`, SQLite
  `062-artifacts` to `066-activity-interactions`. PostgreSQL `064` and SQLite `063` strip the
  `output_*` diagnostics from stored agent runs.
- `can.observe("logs")` becomes `can.observe(project.logs)`. The string form fails with a message
  naming its replacement.
- Agent project tools store the files they produce through `context.files` instead of
  `context.artifacts`. The Agent's output directory is removed: no `$SIXB_OUTPUT_DIR` and no
  collection after a run.
- Import `githubApp` from `@sixb/connector-github/sandbox` instead of `@sixb/connector-github/auth`.
  A GitHub App with write access needs the Contents and Pull requests write permissions.
- `@sixb/core/internal/artifacts` is replaced by the public `@sixb/core/artifacts`. The document
  preview's renderer registry and `AgentWorkspaceProvider` are removed.
- `createSixb` now rejects at startup a sandbox factory whose recipe asks for write access without
  `auth`, or sets `auth` on a provider that cannot inject request credentials. Wildcard hosts are
  rejected in sandbox networks, source URLs and credentials, and a sandbox network of `none` is
  rejected for agents.

### Package versions

- `0.1.21`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.13`: `@sixb/app`.
- `0.1.9`: `@sixb/ducklake`.
- `0.1.7`: `@sixb/lake-local`, `@sixb/sandboxes-vercel`.
- `0.1.5`: `@sixb/ui`, `@sixb/connector-github`.

## 2026-10-17 — Framework 0.1.20

### Highlights

- Ship Atlas's pages in every project's app. `@sixb/app` now brings built-in sections: Settings
  (Personal, Developers, Members, Service accounts), Data (connectors, syncs, datasets, pipelines,
  projections), Observability (runs, logs, AI usage) and Ontology (object types, objects, graph,
  actions, workflows, rules), opened from the user menu. A `visibility` export in
  `app/layout.tsx` chooses who sees each section.
- Make `@sixb/app` the one import for app code. Apps get `AppShell` and its parts
  (`AppShellProvider`, `Brand`, `NavItems`, `UserMenu`), `useCurrentUser`, `useSignOut`,
  `useCurrentSection()` and `SyncButton`. A project without `app/page.tsx` gets a built-in Home, and
  a project without an `app/` folder still gets the app in the default shell.
- Give every object a page at `/objects/:type/:id`, add Search on ⌘K across pages and objects, and
  dock the project's agent beside each page.
- Add `ThemePicker` to `@sixb/ui`, shown in the user menu and in Settings › Personal.
- Run four embedding calls at once in the projection worker; set it with `--vector-concurrency` or
  `SIXB_VECTOR_CONCURRENCY` on `sixb worker projection`, `sixb worker-group` and `sixb dev`.
- Let automatic and explicit vector indexing wait five minutes for an embedding. Search keeps its
  30-second deadline.
- Verify direct S3 uploads without relying on backend checksums, and keep SFTP abort reasons when
  remote cleanup fails.

### Upgrade notes

- `@sixb/atlas` and `@sixb/agent-ui` are gone, with `sixb atlas`, Atlas's place in `sixb dev` and
  `sixb build`, and the `atlas` deploy service. The app now takes port 3000 and the API 3001;
  `sixb api` starts without an app origin. Remove both packages from your project and update any
  proxy or deployment that pointed at Atlas.
- The app is bundled from the project, so React must be installed there; `sixb build` names what
  is missing.
- `@sixb/app/agents` and `@sixb/app/auth` are no longer import paths, and `SidebarUserMenu` becomes
  the app's `UserMenu`. CLI tooling moves to `@sixb/app/server`.
- Sessions, magic links and sign-in attempts no longer carry an audience, and
  `can.access(applications.*)` with the session's `applicationAccess` is removed. PostgreSQL
  migration `062-drop-auth-audience` and SQLite migration `061-drop-auth-audience` drop those columns and end Atlas's
  browser sessions; the app keeps its cookie names, so its sessions survive. Upgrade core, pg/sqlite
  and both auth strategies together.
- Managing service accounts now requires a membership policy with the `serviceAccounts` operation.
  Group files import `defineGroup` from the browser-safe `@sixb/core/security`.

### Package versions

- `0.1.20`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.12`: `@sixb/app`.
- `0.1.6`: `@sixb/auth-magic-link`, `@sixb/auth-oidc`.
- `0.1.5`: `create-sixb`.
- `0.1.4`: `@sixb/ui`, `@sixb/blob-s3`.
- `0.1.3`: `@sixb/connector-sftp`.
- `0.1.2`: `@sixb/deploy-ssh`.

## 2026-10-14 — Framework 0.1.19

### Highlights

- Run Actions in the process that requests them and return their finished run. There is no longer
  an Action queue or worker to deploy. Workflows, schedules, agents, and API requests use the same
  execution path.
- Save a successful Action's edits and terminal run together. Concurrent edits recheck the objects
  and links read by the Action and retry conflicts for up to three attempts, reusing a successful
  writeback rather than calling the external system again within that run.
- Bound waiting for validation, edits before the irreversible boundary, and effects that ignore
  cancellation. The Action deadline is 30 seconds; effects get their own 30 seconds. A writeback is always awaited,
  and edits and commit after a successful writeback finish even past the deadline.
- Let API and worker processes drain Action runs and effects for up to 65 seconds at shutdown.
  Generated deployments allow those processes 70 seconds before killing them, unless overridden.
- Stop the CLI waiting for an Action after 25 seconds without cancelling it. The error names the
  run and the command to inspect it; `--run-id` lets a caller retain the same identity after a lost
  response. Atlas and agent UI also stop waiting indefinitely for an effects outcome that never
  arrives, and distinguish old queued receipts from finished runs.
- Limit ordinary API request bodies to 1 MiB while streaming, before parsing and authentication.
  Authenticated file routes keep their larger limits: 25 MiB for file content, with multipart
  overhead allowed separately. Direct blob-storage uploads do not pass through that limit.
- Fix direct and multipart uploads failing in browsers because `fetch` received an invalid receiver.

### Upgrade notes

- This `0.1.x` release contains breaking Action API and storage changes. Upgrade core, its exact
  worker/storage consumers, server, client, and CLI together to `0.1.19`. Upgrade Atlas to `0.1.16`,
  agent UI to `0.1.12`, CLI core to `0.1.8`, and BullMQ queues to `0.1.7`; rebuild application assets.
- Stop accepting new Actions, drain or reconcile outstanding work with the old deployment, and
  stop all old processes before migrating. Back up and rehearse against an existing database.
  PostgreSQL migration `061-terminal-action-runs` and SQLite migration `060-terminal-action-runs`
  remove `queued_at` and retain only terminal runs. Old queued/running runs with committed edits
  become succeeded; the others become failed and will not resume. Cancelled runs become failed.
  Interrupted effects on recovered committed runs are recorded as failed. SQLite rebuilds the
  run table. Do not roll old binaries onto the new schema; rollback requires the old database too.
- Remove `@sixb/action-worker`, the Action worker role/concurrency configuration, and
  `queues.actions` from your application. The old npm package remains available for older releases;
  it must not run against this schema. Do not delete shared Redis data to retire its old queue.
- Action requests now return a finished run, not a queued receipt. A failed run is an HTTP `200`
  with `status: "failed"`; check the status when using the raw SDK. `useActionRunMutation` still
  raises `ActionRunFailedError`. Replace `requestActionAndWait`/`waitForActionRun` and their removed
  option/result types with the request API. `ActionRunTimeoutError`, queued/running/cancelled run
  states, and `queuedAt` are removed.
- Action lifecycle events (`action.requested`, `action.completed`, `action.failed`), their topic,
  and Action event selectors are removed. Migrate triggers and subscriptions to the object/link
  events of committed edits, or express dependent work in a workflow. Those edit events still
  carry the Action's `actionId` and `runId` in their origin.
- A run is recorded when it ends, with no durable queue, automatic redelivery, or cross-process
  execution lock. A crash can leave no run record even after an external call. Reusing a recorded
  run ID returns that record; a concurrent request in the same process gets `action.run_in_progress`
  (`409`), but requests in different processes can both execute. Pass `run.idempotencyKey` to
  external systems and reconcile uncertain outcomes before retrying. A missing run is not proof
  that no work happened.
- The deadline is not a hard execution limit: a writeback that ignores its signal can keep the
  request open, and a timed-out handler can continue its own external work. Effects run after the
  response, only when edits committed; they are not replayed, and their outcome may stay absent.
  Use workflows for durable, long-running orchestration. Review proxy and process shutdown limits.
- Concurrent Actions do not provide serializable isolation for every read. Object and link reads
  are checked, but newly matching query rows, `count`/`exists`/facets, telemetry, and file reads are
  not fenced. An `action.read_conflict` can follow a successful external writeback; a new run must
  not blindly repeat that external operation.

### Package versions

- `0.1.19`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.16`: `@sixb/atlas`.
- `0.1.12`: `@sixb/agent-ui`.
- `0.1.8`: `@sixb/cli-core`.
- `0.1.7`: `@sixb/queues-bullmq`.

## 2026-10-11 — Framework 0.1.18

### Highlights

- Hide sensitive properties and dataset columns from roles that are not cleared for them: define a
  marking with `defineMarking()` in `security/markings/`, apply it with `prop({ markings })` or
  `col({ markings })`, and grant it with a role's `clearances`. Readers without clearance receive
  the object or row with the value omitted and listed in `redactions`.
- Read dataset rows as the caller with `sixb.datasets.readRows(dataset)`, and open a file property
  through the object that holds it with `sixb.objects(Type).byId(id).file(Type.p.logo).open()`.
- Let agent tools use project data as the requester: a handler receives `sixb` to read objects,
  request actions, resolve connectors, and call models, with those model calls accounted to the
  run, and `attachments.open(key)` to open a file attached to the run.
- Give the chat agent project instructions in a root `SIXB.md`. Skills and `SIXB.md` are now
  discovered by `createSixb()`, so `sixb check` validates them and `sixb dev` restarts when they
  change.
- Give the agent a reference file per object type, written from your ontology and limited to what
  its requester can see. Add notes in a Markdown file next to the type's module, and scripts the
  agent can run in a `scripts/` folder under `ontology/`.
- Set the project's language and time zone with `createSixb({ locale, timeZone })`. Cron schedules
  without their own time zone, the dates the agent works with, and the document language of app
  pages follow them; in chat, the user's browser time zone and language take precedence.
- Show the text Sixb writes itself in English or French: `@sixb/ui` components, the agent chat, and
  the screens `@sixb/app` generates follow the user's browser languages and fall back to the
  project's `locale`. Reword individual messages with `UiLabelsProvider` and `AgentLabelsProvider`.
- Give a language model a default reasoning effort with its binding's `reasoning` option, such as
  `vercelGateway("zai/glm-5.3-flash", { reasoning: "low" })`. It applies wherever the model runs
  without an explicit choice, and chat follows the project defaults until the user picks one.
- End a chat turn whose worker stopped or died as interrupted instead of running it again: saved
  progress is kept and the chat offers **Continue**, or **Try again** when there is none. In
  `sixb dev`, agent turns start once the API listens, and a turn that starts while the API
  restarts waits up to eight seconds for it.
- Keep files the agent only viewed out of its answer: attachments are the files project tools
  return and the files published to `$SIXB_OUTPUT_DIR`. Viewed files stay in the work trace.
- Label an object in chat context by its title instead of its id, or set your own with
  `agentContext.object(Type, id, { label })`.
- Run `sixb atlas` and `sixb app` without loading the project: they hold about a third of the
  memory they did and need neither the project's secrets nor its database. Both show an error
  screen with a **Retry** button instead of a blank page when the API is unreachable.
- Close four access gaps. Following or expanding a link no longer returns subtypes the caller
  cannot view. An OIDC sign-in completes only in the browser that started it. An access token can
  no longer create another token. File responses send only well-formed media types, with a
  `Content-Security-Policy` that blocks script.
- Fix dataset row requests for several columns failing with a `422`, and list every query node and
  predicate shape in `sixb objects query --help`.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, server, client, and CLI together to `0.1.18`.
  Upgrade Atlas to `0.1.15`, the app package to `0.1.11`, agent UI to `0.1.11`, and UI to `0.1.3`,
  and rebuild application assets: the Atlas and app pages now learn whether auth is enabled from
  the API. This release has no database migrations.
- Upgrade `@sixb/auth-oidc` to `0.1.5` with the server: sign-in fails against the earlier version.
  A sign-in started before the upgrade must be started again, and the provider's callback URL must
  use the same host as the API URL your app signs in through. A custom OIDC strategy must return
  `state` and `expiresAt` from `startOidcSignIn`.
- Creating a personal or service-account token now requires a signed-in session: Atlas, or a CLI
  profile signed in with `sixb login`. An access token that tries receives a `403`; it can still
  list and revoke tokens and manage service accounts.
- A query is denied when a link it follows or expands can reach a subtype the caller cannot view.
  A role that excludes a subtype, such as `can.view(every.object().except([ConfidentialDocument]))`,
  now also loses traversals to that subtype's parent type.
- A file's `mediaType` must be a single media type such as `application/pdf`; writes reject
  anything else. Files stored earlier with a malformed type download as
  `application/octet-stream`. Opened directly, only common raster images, PDF, plain text,
  Markdown, and JSON display in the browser: other types, including HTML and SVG, download.
- In agent tools, `connector` moves to `sixb.connector`. Upgrade the Exa connector to `0.1.2` and
  the FullEnrich connector to `0.1.1` for their agent tools.
- A workflow AI task receives only the skills it lists in `skills`, where it received every skill
  before. An invalid `SKILL.md` now fails `sixb check` and startup. The agent worker no longer
  accepts `skillsDir`.
- Files in a `scripts/` folder under `ontology/` are no longer imported as definitions: the agent
  runs them in its sandbox instead. Move any definition out of those folders.
- `AgentReasoningLevel` is removed: use `AgentReasoning`. A workflow AI task's `reasoning` and a
  model's default reasoning are checked against the model's declared capabilities at startup, so
  an unsupported effort or an out-of-range token budget now fails there. The `reasoning` binding
  option requires Anthropic `0.1.4`, Azure AI Foundry `0.1.4`, or Vercel AI Gateway `0.1.7`.
- Cron schedules without their own time zone keep running in UTC until you set `timeZone`.
- If you read agent runs through the API, handle `finishReason: "interrupted"` on a cancelled run
  and the `step_limit_reached` diagnostic with scope `run`. Continuing a cut-short answer is
  `continue: true` on the message request, and Sixb no longer writes its own text into the
  transcript.
- Marked properties are optional when read in TypeScript, even if required. Shared-link sessions
  carry no clearance, and pipeline steps cannot read marked columns yet.

### Package versions

- `0.1.18`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.15`: `@sixb/atlas`.
- `0.1.11`: `@sixb/app`, `@sixb/agent-ui`.
- `0.1.7`: `@sixb/cli-core`, `@sixb/vercel-ai-gateway`.
- `0.1.5`: `@sixb/auth-oidc`.
- `0.1.4`: `@sixb/anthropic`, `@sixb/azure-ai-foundry`, `create-sixb`.
- `0.1.3`: `@sixb/ui`.
- `0.1.2`: `@sixb/connector-exa`.
- `0.1.1`: `@sixb/connector-fullenrich`.

## 2026-10-09 — Framework 0.1.17

### Highlights

- Rerank vector search results with a model: register a reranker such as
  `vercelGateway.reranking("voyage/rerank-2.5-lite")` and opt in per query with
  `.rerank({ model })`.
- Transcribe stored audio with `sixb.models.audio.transcribe({ audio })`, starting with Vercel AI
  Gateway transcription models. Atlas shows transcription duration and cost with other model calls.
- Hand a stored file to services that fetch media from a URL, such as Instagram and TikTok, with
  `sixb.blobs.createDownloadUrl()`, and revoke one early with `sixb.blobs.revokeDownloadUrl()`.
  Shared-link pages now play video and audio.
- Let people connect their own Google accounts through Sixb-managed OAuth with
  `google({ auth: { oauth: { clientId, clientSecret, scopes, hostedDomain } } })`.
- Read and sync Outlook contacts and contact folders, and the tenant's organizational contacts,
  with the Microsoft connector's `client.contacts` and `client.directory.contacts`.
- Serve large PostgreSQL object lists, deep cursor pages, and relationship queries from bounded
  index scans, and prepare indexes from ontology declarations. Declare recurring sorts and text
  counts with `defineObjectType({ query: { indexes } })`; `sixb db prepare` prepares them on demand.
- Plan projection publications outside the commit transaction and recheck only what intervening
  commits touched, so large publications no longer hold locks for minutes or restart under
  concurrent edits. Outbox events are stored as compact drafts, about 70% smaller.
- Remove idle background polling: projection reconciliation tails a lake change feed, vector
  indexing is dispatched when its commit lands, the rules worker reconciles only at startup and
  after a failure, event sockets share one broker subscription per API process, queue claims wait
  for work, and source-version cleanup no longer walks history. Atlas polls projection runs only
  while one is pending.
- Fix a redelivered agent resume re-running workflow steps after the run had moved past the agent
  node, and first-time `sixb deploy` setup on projects whose `.env` holds a `GITHUB_TOKEN` or whose
  server has no Node.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, server, client, and CLI together to `0.1.17`.
  Upgrade DuckLake to `0.1.8`, lake-local to `0.1.6`, and BullMQ queues to `0.1.6` at the same
  time: the orchestrator now requires the lake change feed, and queue workers require a claim that
  waits for work. Upgrade Atlas to `0.1.14` and the app package to `0.1.10`, and rebuild
  application assets. Reranking and transcription require Vercel AI Gateway `0.1.6`.
- Apply PostgreSQL migrations 053–060 and SQLite migrations 053–059 with old runtime roles
  stopped. Migration 054 rewrites the outbox into compact drafts, refuses to convert if any stored
  event would not rebuild exactly, and drops `requested_by` and `executor` from commits. The
  migrations also add replacement-plan and commit-touch tables (UNLOGGED on PostgreSQL), drop
  PostgreSQL's whole-document JSON index on objects, and recount superseded source versions.
  Rehearse on a representative `0.1.16` database backup and measure downtime and disk/WAL
  requirements. Rollback requires a database backup and matching binaries, not just an older
  application commit. With SQLite, migrate once before starting additional roles with
  `--no-migrate`.
- On PostgreSQL, startup and `sixb db migrate` now prepare declared query indexes after migrations.
  Initial text preparation rewrites the objects table and blocks writes: run `sixb db migrate`
  ahead of deployment when needed. `--no-migrate` and `SIXB_SKIP_MIGRATION=1` skip preparation too.
  Indexes add disk and write cost, and removing a declaration does not drop its index.
- `.facets()` returns `{ total, facets }` instead of an array, in the SDK, HTTP API, generated
  client, and query hooks.
- Queue workers no longer accept `idlePollMs`. A third-party queue provider must honor
  `claim({ signal })` by waiting until it claims a job or the signal aborts: a worker now fails
  when a claim returns empty first. A third-party lake storage provider must implement
  `listLatestVersionsSince()`. `/status` no longer reports `maintenance.terminalSources`.
- Token limits now apply only to token-billed calls: transcription and reranking skip them, while
  cost limits still apply, and a call is refused when an applicable budget cannot be evaluated.
  Reranking is bounded to 100 candidates, 1 MiB of input, and a 30-second model call. Neither
  reranking nor transcription inference is retried automatically.
- Set `SIXB_API_PUBLIC_ORIGIN` for the API and every worker that creates download URLs. Anyone
  holding a URL can read its file until it expires (one hour by default) or is revoked.
- Google OAuth requires an OAuth client registered for your deployment. Disconnecting deletes the
  stored tokens but does not revoke the Google grant. An interrupted Microsoft contact write is not
  retried and throws a `MicrosoftContactMutationError` with `outcomeUnknown`; check before writing
  again.

### Package versions

- `0.1.17`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.14`: `@sixb/atlas`.
- `0.1.10`: `@sixb/app`.
- `0.1.8`: `@sixb/ducklake`.
- `0.1.7`: `@sixb/connector-google`.
- `0.1.6`: `@sixb/lake-local`, `@sixb/queues-bullmq`, `@sixb/vercel-ai-gateway`.
- `0.1.5`: `@sixb/connector-meta`, `@sixb/connector-tiktok`.
- `0.1.3`: `@sixb/blob-s3`, `@sixb/connector-microsoft`.
- `0.1.1`: `@sixb/deploy-ssh`.

## 2026-10-05 — Framework 0.1.16

### Highlights

- Scope vector searches with traversals, explicit object references, or set operations before
  ranking. Resolve the vector profile on the resulting concrete object type and apply object,
  link, and source-property authorization before selecting the nearest results.
- Send separate document and query purposes through embedding execution. Vercel AI Gateway
  translates them for Voyage 4, Voyage 4 Lite, Voyage 4 Large, and Cohere Embed v4.0, with
  retrieval-aware model identity, disabled truncation, and conservative batching bounds.
- Preserve embedding purpose through Azure AI Foundry model resolution and expose optional
  `inputMode` in ontology API responses and generated client types.
- Reduce SQLite vector-list work to one bounded candidate scan for admission, ranking, and
  totals, hydrate results after top-k selection, and improve authorized traversal query plans.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, server, client, and CLI together to `0.1.16`.
  Upgrade Vercel AI Gateway to `0.1.5` and Azure AI Foundry to `0.1.3` when used. No new SQL
  migration is introduced after `0.1.15`; deployments upgrading from older releases must still
  apply their intervening migrations and upgrade notes.
- Existing Voyage/Cohere vector profiles now use asymmetric document/query preparation. This
  changes their vector configuration identity: old vectors no longer match searches with the
  new configuration. Explicitly reindex existing objects; a configuration change alone does not
  trigger a historical backfill. Plan provider costs and reduced search coverage until indexing
  completes. Unchanged symmetric profiles retain their previous configuration identity.
- Direct embedding calls to the supported Voyage/Cohere bindings must supply
  `purpose: "document"` or `purpose: "query"`. Sixb indexing and text search supply it automatically.
  Custom embedding adapters and wrappers should preserve the optional purpose field and declare
  asymmetric input mode when preparation differs. Byte batching bounds are not token guarantees.
- Vector ranking still requires one concrete result type. Pagination, expansion, traversal after
  ranking, and combined keyword/vector search remain unsupported. SQLite rejects candidate-budget
  overflow instead of silently ranking a truncated set; narrow the candidate scope when needed.
- The Gateway adapter retains a route-specific Voyage output-dimension override because the
  common dimensions field was observed to be ignored on that route. Validate actual dimensions
  and retrieval quality against the configured live provider before reindexing production data.

### Package versions

- `0.1.16`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.5`: `@sixb/vercel-ai-gateway`.
- `0.1.3`: `@sixb/azure-ai-foundry`.

## 2026-10-05 — Framework 0.1.15

### Highlights

- Deploy committed projects over SSH with `sixb deploy`, `defineDeploy` from `@sixb/core/deploy`,
  and the new `@sixb/deploy-ssh` target. Set up servers, supervise services, configure HTTPS,
  manage deploy access, and generate a GitHub Actions deployment workflow.
- Resume projection candidates across retries, supersede stale object/link projection runs, and
  show the last attempt's failure while a run is retrying. Rebind a projection to another dataset
  without changing its ID, withdrawing obsolete source values while preserving application edits.
- Compact PostgreSQL and SQLite source storage and reclaim abandoned projection candidates sooner.
- Improve PostgreSQL connection-loss handling, explain exhausted lock-table errors, and support
  explicit direct TLS connections with `sslnegotiation=direct`.
- Add the FullEnrich connector for enrichment, reverse email lookup, search, signed webhooks, and
  agent tools. Add Microsoft drive-item previews and connector icons and sync filtering in Atlas.
- Make `sixb check` exit after printing its report even when provider handles remain open.
- Add the Plaud connector for recordings, transcripts, notes, and audio downloads, with
  Sixb-managed OAuth connections and token refresh.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, server, client, and CLI together to `0.1.15`,
  Atlas to `0.1.13`, and the Microsoft connector to `0.1.2`. Rebuild application assets.
- Apply PostgreSQL and SQLite migrations 051–052 with old runtime roles stopped. Migration 051
  admits the terminal projection status `superseded` and errors on retrying runs; SQLite rebuilds
  `projection_runs`. Migration 052 rewrites source roots and rows with compact numeric references;
  SQLite also rebuilds the source-version table. Rehearse on a representative `0.1.14` database
  backup, measure downtime and disk/WAL requirements, and verify projections after migration.
  Rollback requires a database backup and matching binaries, not just an older application commit.
  With SQLite, migrate once before starting additional roles with `--no-migrate`.
- Handle `superseded` in projection status consumers. A `running` run may now have an `error`
  describing its last failed attempt; it is not necessarily terminal. Telemetry runs are not
  superseded. Abandoned source candidates no longer wait for `terminalSourceRetentionMs` and
  are cleaned in larger batches independently of `cleanupLimit`.
- Direct PostgreSQL TLS requires one TCP endpoint supporting PostgreSQL ALPN (PostgreSQL 17+
  without an incompatible proxy/pooler) and an explicit TLS mode. Prefer `verify-full` for
  certificate and hostname verification; `require` does not verify the certificate. Existing
  TLS negotiation remains the default. The installed postgres.js 3.4.9 still has a known crash
  window when a connection disappears between statements; retain process supervision.
- SSH deployment initially targets Ubuntu/Debian with systemd and Caddy. Only committed source
  is uploaded; keep secrets in the server's `.env`. Setup requires an administrator, and generated
  CI setup changes repository secrets and authorizes a deploy key. Deployment includes downtime;
  a failure after stopping services leaves them stopped. Deploying an older ref does not undo
  migrations. Separate deploy accounts are not isolation from the shared network or Caddy.
- Authorize Microsoft file access before returning a preview: anyone holding its URL can use it.
  FullEnrich search/enrichment spends provider credits; expose only the intended agent tools.
- Plaud requires registering an OAuth client for your deployment and enabling cloud sync.
  It follows the official Plaud MCP protocol rather than a guaranteed public account API;
  provider endpoints may change independently. Validate authorization and real account access.

### Package versions

- `0.1.15`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.13`: `@sixb/atlas`.
- `0.1.2`: `@sixb/connector-microsoft`.
- Initial `0.1.0`: `@sixb/connector-fullenrich`, `@sixb/connector-plaud`, `@sixb/deploy-ssh`.

## 2026-09-29 — Framework 0.1.14

### Highlights

- Configure OIDC sign-in for a single Microsoft Entra tenant with `trustedEmail`. Standard claims
  are typed, and providers sending `email_verified` as the string `"true"` are supported.
- Map provider claims to Sixb groups with the OIDC `groups` option. Reconcile directory-owned
  memberships at each sign-in without removing memberships granted manually or by invitation.
- Show identity-provider-managed groups in Atlas and prevent their removal through member editing.
  Member API responses now include `managedGroupIds`.
- Explain refused OIDC sign-ins with actionable messages for uninvited or suspended users,
  disallowed domains, and providers that supply no trusted address.

### Upgrade notes

- Upgrade core, its exact worker/storage consumers, server, client, and CLI together to `0.1.14`.
  Upgrade OIDC to `0.1.4`, magic-link to `0.1.5`, and Atlas to `0.1.12`; rebuild application assets.
- Apply PostgreSQL and SQLite migration 050 before enabling directory-managed groups. PostgreSQL
  replaces a source constraint; SQLite rebuilds `auth_group_memberships` and its group index,
  preserving existing memberships. Rehearse against a backup of a `0.1.13` database, stop old
  runtime roles before migrating, and plan rollback with a database backup and matching binaries.
  With SQLite, migrate once before starting multiple roles with `--no-migrate`.
- OIDC strategies must supply a trusted address on every sign-in. The default requires a verified
  `email`; Entra deployments must explicitly configure `trustedEmail`, normally from
  `preferred_username`, and use a tenant-specific issuer, not `common` or `organizations`.
  Review account linking and invitation addresses before enabling a custom trust callback.
- UserInfo is fetched only when the ID token lacks a trusted address. When fetched, ID-token claims
  take precedence. Ensure claims needed by your `groups` mapping are available in that flow.
- A nonempty provider group mapping permits account creation without an invitation. Validate the
  mapping and provider assignments carefully. Membership changes apply at the next sign-in; suspend
  a user in Sixb when access must stop immediately. Omitting `groups` leaves existing directory
  memberships untouched; returning an empty array removes only directory-owned memberships.
- A group already granted manually or by invitation retains its original source. Removing that
  group at the provider does not revoke the independently granted membership. Directory-owned
  groups cannot be removed through the member API or Atlas; edit them at the provider.
- Custom auth strategies calling `completeOidcSignIn` must validate address trust before storage:
  `emailVerified` and `autoLinkByVerifiedEmail` were removed. The unused
  `requireNoActiveUsersForUserCreation` input was removed from OIDC and magic-link completion.
  Update explicit member response types and fixtures for the required `managedGroupIds` field.

### Package versions

- `0.1.14`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.12`: `@sixb/atlas`.
- `0.1.4`: `@sixb/auth-oidc`.
- `0.1.5`: `@sixb/auth-magic-link`.

## 2026-09-28 — Framework 0.1.13

### Highlights

- Sign native clients and the CLI in with refreshable bearer sessions, including authenticated
  WebSockets. Authorize native clients and access tokens through grants independently of web-app
  access.
- Persist upload sessions across restarts and replicas with PostgreSQL and SQLite. Enforce
  expiration and clean up abandoned provider uploads.
- Type SDK surfaces from a shared ontology registry, add user references with `ref.user()`, and
  render Atlas values from their declared schemas.
- Fence objects returned by Action query and list reads, reporting changed reads as
  `action.read_conflict`.
- Attribute ontology commits and events to their requester and executor.
- Add Instagram and Facebook media publishing and semantic search through vector profiles in the
  CLI.
- Resolve relative sandbox command directories against the workspace and run SmolVM commands in the
  guest workspace. Introduce a separately published Agent image with document, rendering, and
  browser tools.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, server, client, and CLI together to 0.1.13. Upgrade
  the changed sandbox providers and rebuild custom-app and Atlas assets with the matching
  dependencies.
- Apply PostgreSQL and SQLite migrations 046–049. Migration 046 normalizes intervention actors to
  `{ type, id }`. Migration 047 replaces commit `actor` with requester/executor attribution,
  backfills existing commits, and rewrites unpublished outbox events. Migration 048 adds persistent
  upload sessions. Migration 049 adds native-session state and removes the device authorization
  token-name and token-expiration columns.
- Stop old runtime roles before migration and rehearse on a backup of a 0.1.12 database. Measure
  migration 047 against representative commit and outbox volumes. Do not assume old and new
  binaries can safely overlap. Plan rollback through database restoration and matching old
  binaries; with SQLite, migrate once before starting multiple roles with `--no-migrate`.
- Update consumers of event/commit `actor` to `requestedBy` and `executor`. Review replay consumers
  of historical events as well as live delivery; the migration rewrites the database outbox, not
  external event archives.
- Update explicit SDK type annotations to the shared ontology registry. Removed exports include
  `EventActor`, `SecurityContext`, `RegisteredObjectType`, `RegisteredValueTypes`, and the former
  `ActionReadObjectByIdHandle`, `ActionReadObjectSet`, and `ActionReadObjectSetSource` types. Use
  the current `ObjectReader`, `ObjectReadByIdHandle`, and `ObjectReadSet` contracts where
  applicable.
- Handle `action.read_conflict` explicitly in custom Action interfaces and integrations; do not
  treat an obsolete read as a successful write.
- Interactive CLI login now establishes a renewable native session. Personal access-token profiles
  remain supported. Verify login, refresh, revocation/logout, and native WebSockets after
  upgrading; coordinate new CLI/client deployment with the new server.
- Check `trustedProxies` against deployment topology. The server defaults to trusting private,
  loopback, and link-local proxy networks when resolving forwarded client addresses.
- Upload-session routes return 501 if storage does not implement `fileUploadSessions`; there is no
  in-memory fallback for these routes. Single-request file uploads remain separate.
- Configure SmolVM with an explicit `image`. A local archive supports offline boot and must match
  the host architecture. Its normal working directory is `/workspace` in the guest.
- The Agent image is versioned independently of npm as `ghcr.io/sixb-ai/sixb-agent:1.2.0`. Pin a
  verified digest in production; the npm framework version is not an image tag.

### Package versions

- `0.1.13`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.10`: `@sixb/agent-ui`.
- `0.1.11`: `@sixb/atlas`.
- `0.1.6`: `@sixb/cli-core`, `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`,
  `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-vercel`.
- `0.1.3`: `@sixb/connector-companycam`, `@sixb/connector-pandadoc`, `@sixb/connector-pipedrive`,
  `@sixb/connector-stripe`, `@sixb/connector-unipile`.
- `0.1.4`: `@sixb/connector-github`, `@sixb/connector-mercury`, `@sixb/connector-meta`.

## 2026-09-24 — Framework 0.1.12

### Highlights

- Introduce named vector profiles, automatic batched indexing, server-side text embedding for
  search, PostgreSQL and SQLite search, and Atlas profile visibility. Add Foundry embeddings with
  pinned representation identity and usage accounting.
- Add typed decision evaluation, the TypeSafe provider, and Vercel AI Gateway decision models.
- Persist conversation sandbox files across runs, recover confirmed lost state, and configure
  source/setup environments. Add execution-scoped GitHub App access to private repositories.
- Unify Agent surfaces and preserve conversation state across navigation.
- Add the Monday connector, LinkedIn and TikTok media publishing, Google Drive streaming downloads,
  and QuickBooks documents, attachments, and aging reports.
- Preserve safe error explanations across runtime boundaries.

### Upgrade notes

- Upgrade core, exact worker/storage consumers, and CLI together to 0.1.12. Upgrade sandbox
  providers and rebuild custom-app and Atlas assets.
- Apply PostgreSQL and SQLite migrations 041–045. SQLite 043 rebuilds executions; PostgreSQL 043
  changes execution constraints. Stop old runtime roles and rehearse against a backup of a 0.1.11
  database. Plan rollback through database restoration and matching old binaries. With SQLite,
  migrate once before starting multiple roles with --no-migrate.
- Replace removed query.vector and search.vector metadata with named search.vectors profiles. Adapt
  queries and reindex; do not assume legacy embedding properties migrate automatically.
- Vector persistence needs no extension. PostgreSQL search requires pgvector in the public schema.
  SQLite search loads sqlite-vec; macOS requires an extension-capable SQLite library configured
  before connections open. Search is exact and bounded to 10,000 eligible vectors and 16 million
  coordinates.
- Review third-party sandbox implementations against the new creation, resume, and
  execution-prepared authentication contracts. Bound conversations require a persistence-capable
  provider; workflows and subagents remain ephemeral.
- Confirmed lost sandbox state may be recreated without restoring local edits. Uncertain state
  blocks further runs until explicit recovery. Provider retention still applies. Normal cleanup
  revokes managed GitHub access; a worker crash cannot guarantee immediate revocation. Never put
  credentials in guest-readable environment variables or thread parameters.
- Replace the removed ThreadSidebar export. AgentWorkspaceProvider no longer accepts sidebarHeader,
  sidebarFooter, or sidebarWidth; adapt custom Agent layouts.

### Package versions

- `0.1.12`: `@sixb/core`, `@sixb/client`, `@sixb/server`, `@sixb/cli`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/sqlite`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/pipeline-worker`,
  `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/sync-worker`, `@sixb/workflow-worker`.
- `0.1.9`: `@sixb/agent-ui`, `@sixb/app`.
- `0.1.10`: `@sixb/atlas`.
- `0.1.2`: `@sixb/azure-ai-foundry`.
- `0.1.4`: `@sixb/vercel-ai-gateway`, `@sixb/connector-tiktok`.
- `0.1.5`: `@sixb/queues-bullmq`, `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`,
  `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-vercel`.
- `0.1.1`: `@sixb/sandboxes-azure`, `@sixb/connector-quickbooks`.
- `0.1.3`: `@sixb/connector-github`.
- `0.1.6`: `@sixb/connector-google`.
- `0.1.7`: `@sixb/connector-linkedin`.
- `0.1.0`, first publications: `@sixb/typesafe`, `@sixb/connector-monday`.

## 2026-09-20 — Framework 0.1.11

### Highlights

- Add Azure AI Foundry deployment discovery, model capabilities and pricing, publisher display,
  and Responses, Chat, and Messages inference through shared model protocol implementations.
  Move Anthropic and Vercel AI Gateway onto those protocols and guard interrupted tool calls.
- Introduce Azure Blob Storage with verified multipart uploads and an Azure Container Apps
  sandbox provider for ephemeral agent execution.
- Expose browser-safe `SIXB_PUBLIC_` runtime environment values through `publicEnv` in custom apps,
  and allow file navigation to authenticate with the app session.
- Preserve OAuth callback redirects and let users resume pending connector account selection
  after returning to the application, without an account-selection deadline.
- Accelerate outbox delivery, drain safely during shutdown, and recover failed Redis command
  connections. Add an indexed, bounded SQLite outbox claim path.
- Stream large DuckLake reads with bounded concurrency, fix SQLite catalog writes, and bound
  dataset version scans used by pipelines, projections, and maintenance.

### Upgrade notes

- Upgrade core, its exact worker and storage consumers, and the CLI to `0.1.11` together. Rebuild
  custom-app assets with the updated app and client packages.
- Apply SQLite migration 040 before deployment; it adds the outbox publication-order index.
  PostgreSQL has no new migration since `0.1.10`. Rehearse on a backup; there is no database
  downgrade path. For SQLite, migrate once before starting runtime roles with `--no-migrate`.
- Account-selection run responses no longer contain `expiresAt`. Update custom connection UIs
  that rely on that field; OAuth authorization deadlines still apply before account selection.
- Only put browser-safe values in `SIXB_PUBLIC_` variables: they are visible to every app user.
  Restart the app server to pick up changes; rebuilding the app is unnecessary for value changes.
- Foundry requires a full Azure project URL and an API key with deployment-discovery and inference
  access. Azure sandboxes require an existing sandbox group and support ephemeral execution only;
  named persistence and resume are unsupported.
- Four packages require first publication: `@sixb/model-protocols`, `@sixb/azure-ai-foundry`,
  `@sixb/blob-azure`, and `@sixb/sandboxes-azure`. Preserve their existing manifest versions below.
  Rehearse their bootstrap against a local registry before explicitly publishing them under
  `latest`. The normal `next` plan is blocked until `@sixb/model-protocols@0.1.1` is available,
  because the updated Anthropic and Vercel AI Gateway providers require it exactly. Stage core
  `0.1.11` under `next` first to satisfy the new packages' packed dependency floors. Bootstrap
  model protocols before Foundry, then stage the remaining existing-package updates under `next`,
  verify them, and promote the same artifacts to `latest`.

### Package versions

- `0.1.11`: `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`, `@sixb/core`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`.
- `0.1.8`: `@sixb/app`.
- `0.1.7`: `@sixb/ducklake`.
- `0.1.6`: `@sixb/broker-redis`.
- `0.1.5`: `@sixb/lake-local`.
- `0.1.3`: `@sixb/anthropic`, `@sixb/vercel-ai-gateway`.
- `0.1.1`: `@sixb/azure-ai-foundry`, `@sixb/blob-azure`, `@sixb/model-protocols`
  (first publications).
- `0.1.0`: `@sixb/sandboxes-azure` (first publication).

## 2026-09-19 — Framework 0.1.10

### Highlights

- Materialize only changed object and link projection roots with DuckLake and in-memory lake
  storage, retaining complete replacement as a fallback. Show incremental changes read in Atlas
  and expose the counter through the API and generated client.
- Reduce projection, queue, PostgreSQL cardinality validation, and outbox overhead. Bound broker
  consumer buffering, await asynchronous handlers, and retry runtime dispatch within the handler.
- Support per-stream retention overrides in the in-memory, Redis, and NATS brokers.
- Add OAuth callback parameters, encrypted provider authorization context, configurable PKCE,
  and managed connection clients in webhook handlers. Adapt LinkedIn and TikTok OAuth handling.
- Add Microsoft Graph subscriptions, Outlook mail subscription helpers, and verified webhook
  delivery, including subscription validation and lifecycle notifications.
- Introduce the QuickBooks Online Accounting connector with managed OAuth, queries, change data
  capture, verified webhooks, and typed accounting reads and writes.

### Upgrade notes

- Upgrade core, its exact worker and storage consumers, and the CLI to `0.1.10` together. Rebuild
  Atlas assets to include incremental projection counters.
- Apply PostgreSQL migrations 038–040 or SQLite migrations 038–039. These add projection source
  root history and optional OAuth PKCE; PostgreSQL also adds an outbox publication-order index.
  The source-root migration backfills existing materializations, and SQLite rebuilds the OAuth
  authorization-attempt table. Stop old runtime roles and rehearse on a backup before migrating.
  There is no database downgrade path; rollback requires the backup and matching old binaries.
  For SQLite, migrate once before starting multiple runtime roles with `--no-migrate`.
- Custom OAuth adapters must handle optional `codeChallenge`, `codeChallengeMethod`, and
  `codeVerifier` fields. S256 remains the default; explicitly disable PKCE only for providers
  that do not support it. Managed OAuth webhook handlers resolve clients through
  `connections.forAccount(accountId)`.
- Broker subscribers must return their processing promise to apply backpressure. Handler errors
  do not request redelivery; reliable consumers must retry before returning. Retention overrides
  apply when streams are created; existing streams keep their configuration.
- QuickBooks is a first publication at `0.1.0`. The `next` release plan defers its bootstrap;
  rehearse against a local registry before publishing it explicitly under `latest`.

### Package versions

- `0.1.10`: `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`, `@sixb/core`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`.
- `0.1.9`: `@sixb/atlas`.
- `0.1.6`: `@sixb/connector-linkedin`, `@sixb/ducklake`.
- `0.1.5`: `@sixb/broker-redis`.
- `0.1.4`: `@sixb/broker-nats`.
- `0.1.3`: `@sixb/connector-tiktok`.
- `0.1.1`: `@sixb/connector-microsoft`.
- `0.1.0`: `@sixb/connector-quickbooks` (first publication).

## 2026-09-18 — Framework 0.1.9

This release includes breaking API changes, a database migration, and a new minimum Bun version.
Review the upgrade notes before updating dependencies or deploying.

### Highlights

- Add direct language-model generation to execution-bound SDKs, including Actions and workflows,
  with shared model-call accounting, recovery, and request/Action/workflow cost attribution.
- Move requester-group snapshots to durable executions so child work inherits the admitted
  snapshot, and expose the expanded attribution in the API, generated client, and Atlas.
- Improve failure details and redact sensitive HTTP context in Atlas and server responses.
- Add web search and web fetch source previews to Agent UI, preserve streamed Gateway reasoning,
  and fix structured output when a model's capability metadata is absent.
- Keep attachment metadata out of assistant history and share production modules between CLI
  configuration loading and discovery.
- Introduce the Microsoft Graph connector for SharePoint/OneDrive files, Outlook mail and delta,
  and calendars, events, and attachments. Subscriptions and webhooks are not part of this release.
- Add Stripe invoice line items and invoice payments, and explicit named Vercel sandbox creation
  and resume.
- Require Bun `1.4.2` or later throughout the published packages. Packages without source changes
  receive a patch release to publish this runtime requirement. Update the starter's dependency
  floors to the versions in this release.

### Upgrade notes

- Upgrade Bun to at least `1.4.2` on development machines, CI, and runtime hosts before installing
  this release. The CLI enforces this minimum.
- Upgrade core, its exact worker and storage consumers, and the CLI to `0.1.9` together. Rebuild
  custom-app and Atlas assets with the selected package versions. Commit the resulting lockfile
  and use frozen installs for deployment.
- Apply PostgreSQL or SQLite migration 037. It moves `requester_group_ids` from Agent and workflow
  runs onto executions, preserves historical snapshots, and drops the former columns. Stop old
  runtime roles before migrating; older binaries must not use the migrated database. Rehearse on
  a backup first. There is no database downgrade path; rolling back requires restoring the backup
  and the matching previous runtime versions. For SQLite, migrate once before starting multiple
  runtime roles with `--no-migrate`.
- Code that reads requester groups from Agent or workflow run records must read the associated
  execution's `requesterGroupIds` instead. Historical snapshots must not be reconstructed from
  current group membership.
- The Vercel factory no longer accepts `persistent`, including `persistent: false`. Remove the
  option for ephemeral sandboxes. Replace persistent creation with
  `factory.create({ persistence: { name } })` and resume stopped state with `factory.resume(name)`.
  Pass current environment and authority on each session. `stop()` preserves persistent state;
  `destroy()` deletes it. Local, Apple Container, and SmolVM providers reject named persistence.
- Implementation helpers are removed from public core exports. Root-level `requestAction`,
  `requestActionAndWait`, `waitForActionRun`, `requestAgentRun`, `requestSyncRun`,
  `requestPipelineRun`, and `requestWorkflowRun` must be replaced with execution-bound SDK calls.
  Root `emptyGrantIndex` and `validateSchemaOrRefValue` are also removed. Client-package request
  helpers and methods on `sixb.objects(...)` are not removed by this export cleanup.
- The `@sixb/core/actions/worker` and `@sixb/core/events/scope` subpaths are removed, along with
  runtime normalization, stream production/control, and storage mutation helpers previously
  exposed through ontology, query, logging, Agent context/streams, and storage entrypoints.
  In particular, `validateSchemaOrRefValue` is no longer exported from `@sixb/core/ontology`.
  Use application-owned validation or supported SDK APIs; `@sixb/core/internal/*` is reserved for
  framework packages and is not an application migration target.

### Package versions

- `0.1.9`: `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`, `@sixb/core`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`.
- `0.1.8`: `@sixb/agent-ui`, `@sixb/atlas`.
- `0.1.7`: `@sixb/app`.
- `0.1.5`: `@sixb/cli-core`, `@sixb/connector-google`, `@sixb/connector-linkedin`,
  `@sixb/ducklake`.
- `0.1.4`: `@sixb/auth-magic-link`, `@sixb/broker-redis`, `@sixb/lake-local`,
  `@sixb/queues-bullmq`, `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`,
  `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-vercel`.
- `0.1.3`: `@sixb/auth-oidc`, `@sixb/broker-nats`, `@sixb/connector-mercury`,
  `@sixb/connector-meta`, `@sixb/connector-pennylane`, `@sixb/connector-rest`, `create-sixb`.
- `0.1.2`: `@sixb/anthropic`, `@sixb/blob-local`, `@sixb/blob-s3`, `@sixb/connector-companycam`,
  `@sixb/connector-github`, `@sixb/connector-imap`, `@sixb/connector-pandadoc`,
  `@sixb/connector-pipedrive`, `@sixb/connector-sftp`, `@sixb/connector-sql`,
  `@sixb/connector-stripe`, `@sixb/connector-teamleader`, `@sixb/connector-tiktok`,
  `@sixb/connector-unipile`, `@sixb/logger-pino`, `@sixb/ui`, `@sixb/vercel-ai-gateway`.
- `0.1.1`: `@sixb/connector-ace-iot`, `@sixb/connector-exa`, `@sixb/connector-notion`.
- `0.1.0`: `@sixb/connector-microsoft` (first publication).

## 2026-09-14 — Framework 0.1.8

### Highlights

- Add scoped Share grants and isolated shared sessions, with expiration, revocation, CSRF
  protection, and execution provenance. Ordinary custom-app pages and layouts can run under
  shared access without loading application code before authority is established.
- Enforce selected object, link, telemetry, metadata, and Action access throughout delegated
  runtimes, and expose inert, authority-scoped Action descriptors.
- Add `sixb.datasets.ingest` for backend and webhook ingestion, shared source-writing behavior,
  and `sequenceBy` ordering with retained deletion sequences and concurrent-merge retries.
- Initialize empty dataset snapshots, reconcile sequenced snapshots without deleting omitted
  rows, and validate pipeline outputs before committing them.
- Export Agent chat components and hooks for custom layouts, simplify model-message adapters,
  and defer model preparation until needed.
- Reload development apps after backend source changes and preserve Bun runtime options in
  development child processes.
- Clear generated ontology types when the last definition is deleted and correct unit inference
  for unitless telemetry.
- Introduce the token-authenticated Notion Pages and Markdown connector, and add Payment Intents
  and Charges resources to the Stripe connector.

### Upgrade notes

- Apply PostgreSQL or SQLite migrations 035 and 036 for Share grants, shared sessions, and
  delegated execution provenance. Migration 036 replaces execution constraints on PostgreSQL and
  rebuilds the executions table on SQLite. Rehearse on a backup of the previous release; there is
  no database downgrade path. Installations running intermediate main builds must also verify
  migration history and checksums because session migrations were consolidated before release.
- Upgrade core, its exact worker and storage consumers, and the CLI to `0.1.8` together. Rebuild
  custom-app and Atlas assets with the matching release. For SQLite, migrate once before starting
  multiple runtime roles with `--no-migrate`.
- Shared pages require the built-in app server and same-site App/API origins in V1. Static hosting
  adapters are unsupported. Open shared URLs with native links. Shared access excludes WebSockets,
  uploads, direct object/link/telemetry writes, and Action-run listing or files; shared pages are
  not installable as PWAs and require a browser reload after development edits.
- Replace removed legacy `AgentModel*`, `AgentUi*`, and `AgentInboundUi*` message types with the
  appropriate durable Agent types or `@sixb/core/models` types. The legacy `fromUiMessage` and
  `toUiMessage` adapters are removed; `toModelMessages` remains available.
- A sequenced dataset snapshot reconciles rather than replaces: omitted keys remain, and deletion
  requires an explicit sequenced delete. Equal sequences with different content fail the merge.
  Primary keys and `sequenceBy` are immutable; create and backfill a new dataset to change them.
  Timestamp columns in sequenced datasets reject precision beyond milliseconds.
- Dataset commits and notifications remain separate. A crash can leave committed data without a
  notification, and identical sequenced retries do not resend it. Rerun the downstream pipeline
  after a missed notification; durable receipts and automatic notification recovery remain deferred.
- Delegated readers and metadata now enforce the selected authority throughout the SDK. Verify
  custom application reads and Action targets against their intended grants when upgrading.

### Package versions

- `0.1.8`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`, and
  `@sixb/workflow-worker`.
- `0.1.7`: `@sixb/agent-ui` and `@sixb/atlas`.
- `0.1.6`: `@sixb/app`.
- `0.1.4`: `@sixb/ducklake`.
- `0.1.3`: `@sixb/lake-local`.
- `0.1.1`: `@sixb/connector-stripe`.
- `0.1.0`: `@sixb/connector-notion` (first publication).

## 2026-09-09 — Framework 0.1.7

### Highlights

- Move language-model inference into the Sixb runtime, add a project model catalog, and introduce
  the first-party `@sixb/anthropic` and `@sixb/vercel-ai-gateway` providers.
- Replace static agent definitions with one project Agent, add first-class conversations and
  workflow Agent steps, and persist the execution state needed for durable child tasks.
- Add aggregate monthly AI usage limits for projects, groups, users, and service accounts, with
  reservation, reconciliation, authorization, server APIs, and Atlas management views.
- Add per-turn model and reasoning controls to Agent UI, with provider branding and preserved user
  preferences.
- Add shared remote-instance commands through `@sixb/cli-core`, CLI profiles, and browser-approved
  device authorization for authenticated instances.
- Keep object file URLs fresh after replacement, refine Atlas workspace navigation and collections,
  and fix LinkedIn UGC analytics list serialization.

### Upgrade notes

- Apply bundled SQLite or PostgreSQL migrations 029–034 before or during deployment. They extend
  model-call accounting, add AI usage-limit state and durable child runs, retire stored static Agent
  identities, and add CLI device authorizations. Validate them on a backup first; this pre-1.0
  release has no database downgrade path.
- Replace `defineAgent` and `createSixb({ agents })` with project `models` and `tools`, move reusable
  instructions from `agents/` into `skills/`, and use `sixb.agent` or `GET /api/agent`. Existing
  conversation history is preserved without its former Agent identity.
- Configure at least one language-model binding for Agent conversations. The new Anthropic and
  Vercel AI Gateway packages read their normal provider credentials lazily; custom integrations
  must provide safe cost-reservation estimates before cost-based usage limits can admit calls.
- Conversational delegation tools remain temporarily disabled. Workflow Agent steps continue to use
  the durable Agent-task execution path.
- Deploy `@sixb/core`, its exact worker and storage consumers, and `@sixb/cli` as one coordinated
  release on `0.1.7`.

### Package versions

- `0.1.7`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`, and
  `@sixb/workflow-worker`.
- `0.1.6`: `@sixb/agent-ui` and `@sixb/atlas`.
- `0.1.4`: `@sixb/cli-core` and `@sixb/connector-linkedin`.
- `0.1.3`: `@sixb/queues-bullmq`.
- `0.1.1`: `@sixb/anthropic` and `@sixb/vercel-ai-gateway`.

## 2026-09-07 — Framework 0.1.6

### Highlights

- Add copyable invitation links to Atlas and the auth API, with opt-in support for magic-link and
  OIDC authentication.
- Let custom apps register document viewers through `documentPreviewRenderers`.
- Catch non-JSON Action writeback results at compile time while preserving result inference.
- Fix Action commits that read projected cardinality-many links.
- Fix Atlas navigation for object identifiers containing reserved or Unicode characters.
- Correct the stale core dependency pins published in 0.1.5 and prevent stale lockfile versions from
  reaching future releases.

### Upgrade notes

- No database migration is required.
- Writeback handlers must return JSON-shaped data or no result. Serialize dates and other non-JSON
  values explicitly; existing invalid handlers may now fail typechecking.
- Invitation links are returned only with `revealLink: true`. Treat revealed magic links as sign-in
  credentials.
- Upgrade core, its exact worker and storage consumers, and the CLI to `0.1.6` together.

### Package versions

- `0.1.6`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`, `@sixb/client`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`, and
  `@sixb/workflow-worker`.
- `0.1.5`: `@sixb/agent-ui`, `@sixb/app`, and `@sixb/atlas`.
- `0.1.3`: `@sixb/auth-magic-link`.
- `0.1.2`: `@sixb/auth-oidc`.

## 2026-09-03 — Framework 0.1.5

This selective release is anchored by `@sixb/core` `0.1.5`.

### Highlights

- Add typed, authorized batch telemetry history reads to Actions through
  `read.telemetry.historyBatch(...)`.
- Expose Action input schemas and the CLI command catalog to agents so they can inspect and request
  Actions with less prompt and tool overhead.
- Enable automatic prompt caching for AI Gateway models, with an explicit
  `loop.caching: "off"` opt-out.

### Upgrade notes

- This release contains no SQLite or PostgreSQL schema migration.
- AI Gateway prompt caching is enabled automatically. Set `loop.caching` to `"off"` for workloads
  that must retain the previous behavior. Direct-provider models are unchanged unless their AI SDK
  binding implements caching itself.
- Deploy `@sixb/core`, its exact worker and storage consumers, and `@sixb/cli` as one coordinated
  release so packages importing core internals remain on the same version line.
- This pre-1.0 release has no database downgrade path.

### Package versions

- `0.1.5`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/client`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`,
  `@sixb/workflow-worker`, and `@sixb/cli`.

## 2026-09-01 — Google connector 0.1.4

- `@sixb/connector-google` `0.1.4`: add the complete stable Google Meet REST API v2 surface for
  meeting spaces, conference records, participants and sessions, recordings, transcripts and
  structured entries, and smart notes, including paginated `listAll` iterators.

## 2026-09-01 — Framework 0.1.4

This selective release is anchored by `@sixb/core` `0.1.4`.

### Highlights

- Ship a self-documenting `sixb` CLI inside agent sandboxes, standardize the agent runtime profile,
  and validate each provisioned environment before model-issued commands can execute.
- Compact long agent conversations before they exceed model context limits, deriving budgets from
  the pinned Models.dev catalog while preserving the full durable transcript and exposing
  compaction progress in the agent UI.
- Add an optional project model catalog, validate agent models against it at startup, and expose the
  configured catalog through the server and generated client.
- Add exact-reference object query sources and paginated physical-link queries for object sets,
  with native SQLite and PostgreSQL execution and generated client support.
- Add grouped telemetry projections so one dataset row can atomically emit several readings for an
  object and instant; accept empty sync snapshots and safely handle DuckDB `BIGINT` sums.
- Add feature-owned nested layouts to custom applications and preserve superclass imports in
  production bundles.
- Add TikTok Login Kit Display API support, tighten LinkedIn campaign and creative write contracts,
  and accept equivalent OAuth authorization-code aliases.
- Add resumable npm dist-tag promotion tooling for selectively published framework packages.

### Upgrade notes

- This release contains no SQLite or PostgreSQL schema migration.
- Agent sandboxes are now checked against `sixb-agent-runtime/v1`. Custom images must provide Bash
  bootstrap support, the documented core file utilities, CA certificates, and either Bun 1.3+ or
  Node 22+. Rebuild versioned smolvm images and validate custom sandbox providers before deploying
  the matching agent worker.
- The project model catalog is optional. When configured, every registered agent model must appear
  in the catalog or `createSixb()` fails during startup.
- Deploy `@sixb/core`, its exact worker and storage consumers, and `@sixb/cli` as one coordinated
  release so packages importing core internals remain on the same version line.
- This pre-1.0 release has no database downgrade path.

### Package versions

- `0.1.4`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-ui`, `@sixb/agent-worker`,
  `@sixb/app`, `@sixb/atlas`, `@sixb/cli`, `@sixb/client`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/server`,
  `@sixb/sqlite`, `@sixb/sync-worker`, and `@sixb/workflow-worker`.
- `0.1.3`: `@sixb/connector-linkedin`, `@sixb/ducklake`,
  `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`, `@sixb/sandboxes-smolvm`, and
  `@sixb/sandboxes-vercel`.
- `0.1.1`: `@sixb/connector-tiktok`.

## 2026-08-30 — Framework 0.1.3

This selective release is anchored by `@sixb/core` `0.1.3`.

### Highlights

- Add catalog-backed AI model-call pricing, persist rated and unpriceable valuations, expose cost
  accounting through the server and generated client, and add AI usage analytics to Atlas.
- Preserve long-running agent progress with timeout recovery and durable context checkpoints; let
  agents inspect sandbox files and publish tool-created file and image artifacts.
- Unify conversation and workflow agent execution around one loop, expose detailed execution traces,
  and improve workflow node debugging in Atlas.
- Add configurable per-process worker concurrency while preserving safe defaults and bounded agent
  turn retries.
- Resolve projection sources and edits by recency, retain compact `mostRecent` assertion metadata,
  and persist per-property object override edit times.
- Add custom magic-link authentication experiences for applications and align LinkedIn analytics
  requests with the current API payload contract.

### Upgrade notes

- Apply the bundled SQLite or PostgreSQL migrations before rolling out all runtime roles. Migration
  026 adds AI model-call valuations, 027 adds durable agent context checkpoints, and 028 adds
  per-property edit timestamps to ontology object overrides. Validate the migrations on a backup
  before production rollout.
- Deploy `@sixb/core`, its exact worker and storage consumers, and `@sixb/cli` as one coordinated
  release so packages importing core internals remain on the same version line.
- This pre-1.0 release has no database downgrade path.

### Package versions

- `0.1.3`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-ui`, `@sixb/agent-worker`,
  `@sixb/app`, `@sixb/atlas`, `@sixb/cli`, `@sixb/client`, `@sixb/orchestrator`, `@sixb/pg`,
  `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/rules-worker`, `@sixb/server`,
  `@sixb/sqlite`, `@sixb/sync-worker`, and `@sixb/workflow-worker`.
- `0.1.2`: `@sixb/auth-magic-link` and `@sixb/connector-linkedin`.

## 2026-08-26 — Framework 0.1.2

This selective release is anchored by `@sixb/core` `0.1.2`.

### Highlights

- Add durable execution provenance and AI model-call cost accounting across actions, agents, syncs,
  pipelines, projections, workflows, webhooks, and ontology materialization.
- Persist portable, typed failure records and expose stable error codes through workers, run events,
  the server, and the generated client.
- Add keyed dataset merges, faster ontology materialization, and safer queue, scheduler, Redis, and
  action-wait recovery paths.
- Add managed connector connections with headless APIs and sync fan-out; introduce ACE IoT, Stripe,
  LinkedIn, and TikTok connectors, and expand Google, Meta, REST, and Unipile support.
- Refresh Atlas with an ontology graph explorer and improve the agent thread workspace.

### Upgrade notes

- Apply the bundled SQLite or PostgreSQL migrations before rolling out all runtime roles. Migrations
  022–024 deliberately stop when legacy projection runs, webhook runs or deliveries, or ontology
  commits cannot be assigned honest execution provenance; validate the migration on a backup first.
- This pre-1.0 release has no database downgrade path.

### Package versions

- `0.1.2`: `@sixb/core`, `@sixb/action-worker`, `@sixb/agent-ui`, `@sixb/agent-worker`,
  `@sixb/app`, `@sixb/atlas`, `@sixb/broker-nats`, `@sixb/cli`, `@sixb/client`,
  `@sixb/connector-mercury`, `@sixb/connector-meta`, `@sixb/connector-pennylane`,
  `@sixb/connector-rest`, `@sixb/ducklake`, `@sixb/lake-local`, `@sixb/orchestrator`,
  `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`, `@sixb/queues-bullmq`,
  `@sixb/rules-worker`, `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`,
  `@sixb/sandboxes-smolvm`, `@sixb/sandboxes-vercel`, `@sixb/server`, `@sixb/sqlite`,
  `@sixb/sync-worker`, `@sixb/workflow-worker`, and `create-sixb`.
- `0.1.3`: `@sixb/broker-redis` and `@sixb/connector-google`.
- `0.1.1`: `@sixb/ui`, `@sixb/connector-unipile`, and the new
  `@sixb/connector-linkedin`.
- `0.1.0`: the new `@sixb/connector-ace-iot`, `@sixb/connector-stripe`, and
  `@sixb/connector-tiktok`.

## 2026-08-14

### Redis subscription recovery

- `@sixb/broker-redis` `0.1.2`: recover live subscriptions after a blocked `XREAD`
  connection fails or stalls by replacing disposable subscription clients and resuming from the
  last observed cursor.
- Abort pending subscription client connections and reconnect attempts during unsubscribe or broker
  shutdown so drains complete promptly.


## 2026-08-07

### Workspace dependency compatibility

Adopt hybrid workspace dependency contracts so public packages can release selectively without
letting packages that share core internals drift apart:

- Exact core consumers at `0.1.1`: `@sixb/action-worker`, `@sixb/agent-worker`, `@sixb/cli`,
  `@sixb/orchestrator`, `@sixb/pg`, `@sixb/pipeline-worker`, `@sixb/projection-worker`,
  `@sixb/rules-worker`, `@sixb/server`, `@sixb/sqlite`, `@sixb/sync-worker`, and
  `@sixb/workflow-worker`.
- Compatible public packages at `0.1.1`: `@sixb/agent-ui`, `@sixb/app`, `@sixb/atlas`, and
  `@sixb/client`.
- Compatible plugins and providers at `0.1.1`: `@sixb/auth-magic-link`, `@sixb/auth-oidc`,
  `@sixb/blob-local`, `@sixb/blob-s3`, `@sixb/broker-nats`, `@sixb/broker-redis`,
  `@sixb/connector-companycam`, `@sixb/connector-github`, `@sixb/connector-imap`,
  `@sixb/connector-mercury`, `@sixb/connector-meta`, `@sixb/connector-pandadoc`,
  `@sixb/connector-pennylane`, `@sixb/connector-pipedrive`, `@sixb/connector-rest`,
  `@sixb/connector-sftp`, `@sixb/connector-sql`, `@sixb/connector-teamleader`, `@sixb/ducklake`,
  `@sixb/lake-local`, `@sixb/logger-pino`, `@sixb/queues-bullmq`,
  `@sixb/sandboxes-apple-container`, `@sixb/sandboxes-local`, `@sixb/sandboxes-smolvm`, and
  `@sixb/sandboxes-vercel`.
- `@sixb/connector-exa` adopts the compatible provider contract at `0.1.0`, while
  `@sixb/connector-google` advances to `0.1.2`.
- `create-sixb` advances to `0.1.1` and keeps an explicit compatible range for each framework
  package instead of deriving every range from its own version.

### Package updates

- `@sixb/core` and `@sixb/agent-worker` `0.1.1`: define reusable agent tools and run the tools
  selected by each agent.
- `@sixb/connector-github` `0.1.1`: add users, memberships, members, invitations, and outside
  collaborators.
- `@sixb/sync-worker`, `@sixb/pg`, and `@sixb/sqlite` `0.1.1`: handle empty initial snapshots
  without creating an unusable dataset version.
- `@sixb/connector-exa` `0.1.0`: add bounded web search and fetch tools as a new connector package.
- `@sixb/connector-google` `0.1.2`: add the complete typed Gmail v1 surface.

## 0.1.0

First minimally stable and tested release. Publish this immutable version under npm's `next` tag,
verify the developer flow, then promote the same artifacts to `latest`.

This release refreshes the `create-sixb` starter around a complete satellite-tracking project,
aligns the published documentation with that starter, and makes `0.1.0` the default install line.

### Compatibility

This is a 0.x release and carries no compatibility guarantee. Expect public APIs and persisted
state to change between minor versions. Database schema changes can require recreating the database
before 1.0, and there is no downgrade path.
