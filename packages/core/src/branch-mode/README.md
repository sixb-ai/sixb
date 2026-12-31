# Branch mode

A branch runs a git branch's code on a copy of all of production's data, taken by someone holding
`can.manage(project.source)`. It may hold anything production holds, and it reaches nothing
outside it through Sixb but what a sync reads: connectors elsewhere, writebacks, effects, webhooks,
emails and directory checks are refused here, in core, and cron runs only by hand; the project's
configuration cannot turn that off. What the project's code reaches on its own is out of core's
sight (see the last section).

## Entering it

The host says so, as it says `NODE_ENV`: `SIXB_BRANCH=<git branch>` makes a runtime a branch, and
`SIXB_BRANCH_COPY` names the copy of production it runs on, which no other runtime does. Neither
starts without the other. `SIXB_BRANCH_USER` and `SIXB_BRANCH_PASSWORD` are the copy's own database
login, when a provider keeps it in one. Whatever starts a branch sets them (`sixb deploy --preview`
for each service, `sixb dev --branch` for each dev process); a project never does. A branch runs with
`NODE_ENV=production`.

`mode.ts` captures them once, when core is first evaluated. Core is imported before the
body of `sixb.config.ts` runs, so a project that deletes or changes one afterwards changes nothing.
`SixbHost` resolves them first thing in its constructor (`resolveHostBranch`), before any provider is
wrapped or any report is made. Code reads the result as `host.branch` or `sixb.branch`: `{ name,
copy }`, or `null` in production and plain `sixb dev`. Startup fails with a `[Sixb]` error when either is
not a git branch name.

The CLI checks the other way round: every command loads the project through `loadSixbFromEntry`,
which reads both before the project's code runs and refuses to start a host that does not run as
that branch on that copy, such as one the project wrapped or built around the variables.

An environment variable, not a `createSixb` option: the project's `sixb.config.ts` calls
`createSixb`, and a project must not be able to turn the gates off. Every process of a branch
(the API, the orchestrator, each worker) builds its own host from the same environment, so they all
agree without passing anything.

## Opened on the copy

The project's own providers say where production's data is. On a branch, `createSixb()` opens each of
them on the runtime's copy first thing, through the provider itself (`branches.open(copy, login)`,
`openOnBranch` in `opened.ts`), and builds the host on what they return: the host, and everything that
runs on it, never holds production's. The login replaces the user the configuration names, so the
configuration needs none. A provider without `branches`, or that does not hold the copy, is refused,
naming it. A broker that lives in the project's storage moves to the copy's (`Broker.withStorage`).

`SixbHost` checks it again (`resolveHostBranch`): in a process on a branch, a host built on a
provider that can still be branched (one with `branches`), such as one a project builds itself with
`new SixbHost` on its own providers, is refused before it uses any. It relies on the providers'
contract: what `branches.open` returns has no `branches` of its own. Only the variable makes a host
a branch, so this repo's tests of a branch host run in a process started with it, as production
starts one (`tests/on-branch/` in each package).

On a branch, `createSixb()` also replaces the project's sign-in with the handover
(`branchHandoverAuth`, `branches/handover.ts`): whoever started the branch, production or
`sixb dev --branch`, lets people in with the key it gave the runtime (`SIXB_BRANCH_KEY`), and
nothing else signs anyone in. What it was started with is `branchRuntimeOf(host)`
(`branches/runtime.ts`).

## The gates

Every gate answers with a `branch.refused` error, `[Sixb] Branch "<name>": …`, saying what and what
to do instead (`refusals.ts`). Nothing turned off is a silent no-op. The HTTP API answers it with
409.

| On a branch | Where | Why |
|---|---|---|
| Every connector client but a sync's refused: static clients, OAuth connection clients, their tokens and token refreshes | `ConnectorService` (`connectors/service.ts`) | Every client is made there, whoever asks: an action's writeback or effects, a workflow step, a webhook handler, an agent tool, a sandbox's source token from a connection. One place refuses them all. A sync asks for its own (`connectForSync`): it is there to read, and keeping its `read` from writing is the project's job. A source auth that calls its provider itself makes no client here (below) |
| Connecting, reauthorizing, disconnecting and revoking OAuth connections refused; listing stays | `refuseConnectionChanges` in `connectors/service.ts` | Connections belong to production |
| An action's writeback never runs: its `.simulate()` answers in its place, or, without one, no reply, recorded as a `simulated` writeback | `runWritebackPhase` (`actions/run/writeback.ts`) | The writeback writes outside Sixb. Edits that read its reply cannot be declared without `.simulate()`: the builder's types require it after a writeback that returns a value. A simulated reply counts as a completed writeback: edits replay on it, past the run's deadline, as in production |
| Action effects skipped, recorded as `skipped` on the run | `runActionEffects` (`actions/run/effects.ts`) | Effects notify people; a branch sends nothing |
| Cron schedules off, with a startup notice; `sixb schedules run <id>` (`POST /api/schedules/:scheduleId/runs`, `sixb.schedules.run`) runs one now, and refuses one that starts a sync of connected accounts | `SixbHost.startMaintenance`, `SchedulesRuntime.run` | Nothing starts on its own clock. That sync's dispatch would refuse it only after the run was accepted, out of the caller's sight |
| Event schedules on | Orchestrator routes, untouched | Rule → workflow chains stay testable, inside the branch |
| Syncs on, from the position the copy holds. One of connected accounts is refused, a trigger's dispatch and a requested run | `SyncRunDispatcher.dispatch`, `requestSyncRun` | A branch holds no connection: the run would succeed on nothing. The orchestrator reports a refused trigger to `onError` once and drops it |
| An `append` sync refused when the copy holds rows past its position | `assertCopyHoldsPosition` (`packages/sync-worker/src/copied-position.ts`) | The lake is copied after the sync runs: rows production added in between would be added twice |
| A connector's settings and the sign-in's not asked for as the project loads, nor the key that seals OAuth connections; production refuses to start without them | `requireInProduction` (`required-settings.ts`), `resolveWebhookVerification`, `connectorCredentialProtector` | A branch uses none of them but the keys of the syncs it runs, and its code may add one production has no key for yet |
| Inbound webhooks refused before a run is admitted | `registerWebhookRoutes` (server) | Providers call production |
| Directory checks off, and refused when called | `SixbHost.directoryPasses`, `AuthRuntime.checkDirectory` | They suspend people |
| No invitation and no sign-in link emailed | `withoutEmails` in `auth/runtime.ts` | A branch's members are production's people |
| No access token and no share link | `AuthRuntime.assertMakesAccessTokens`, `issueByDefinition` in `shares/execution.ts` | People come in through the handover only, for sessions that end within 4 hours |
| Agent turns and agent steps on | Nothing to gate | A model call writes nothing to production. Their actions and connectors hit the gates above; their sandbox's source access and their web tools do not (below) |

## Keeping to itself

- `onError` contexts carry `branch`, the branch's name (`SixbErrorReporter`).
- The broker gets a transport id, `<project>--branch-<slug>-<hash>`, instead of the project id
  (`transport.ts`): the copy's own, so on a broker shared with production, plain `sixb dev`, another
  branch or another runtime of this one, no subscriber reads what the runtime publishes. Storage and events keep the project id: the branch's
  providers hold its data apart already, and its work waits in its own storage's rows.
- Projection run ids are production's (`createProjectionRunId`): the copy holds production's applied
  sources and the runs of its telemetry projections, so a branch dispatching a version production
  applied finds it done (`ProjectionRunDispatcher.dispatch`) and projects nothing again.

## What core cannot see

- Code that reaches outside without a connector, such as `fetch` or an SDK built from an
  environment variable, is invisible to core. A branch runs with production's values, so such
  code reaches what production's does.
- The Agent's `web_search` and `web_fetch` reach the web ungated on a branch. They read, through
  the AI Gateway, but a fetched URL can still carry what the Agent puts in it.

## A sandbox's source access

The `auth` of a sandbox's source grants on a branch what it does in production, except what comes from
a connection. That is on purpose: an agent on a branch pushes its work like any other. Keeping a
push off the default branch is the project's job, with GitHub's branch protection or rulesets, as
it is in production.

| Source auth | What a branch's sandbox gets |
|---|---|
| `githubOAuth`, from a person's or the project's connection | Nothing: the connection's token comes from `ConnectorService`, which refuses it, so the run fails before the sandbox has source access |
| `githubOAuth`'s `fallback`, on a run no person requested | What the fallback grants, such as `githubApp` below |
| `githubApp` | A token for that one repository, from the App key the branch's environment holds, with the source's `access`. `"write"` can push to any branch, and merge or delete branches through the API |
| A project's own `SandboxSourceAuth` | Whatever it grants. Only a token it asks for through `connectionToken` is refused |
