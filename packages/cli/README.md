# `@sixb/cli`

`sixb`, the command line for a Sixb API: sign in, read and query the ontology, run actions,
workflows, syncs and pipelines, manage tokens and service accounts, and read conversations and
memory. It has no dependencies and runs on Bun or Node. The agent runs the same program in its
sandbox.

## Install

A project gets `sixb` from its [`sixb`](../sixb/README.md) package, which uses this one. Outside a
project, for CI or a deployed instance, install this package alone:

```bash
bun add --global @sixb/cli
```

## Connect

```bash
sixb login https://api.example.com --profile production
sixb status
```

Each command finds its API and credential in this order:

1. `--api-url`, `--profile`, `--token`
2. `SIXB_API_URL` (`http(s)://…` or `unix:<path>`) and `SIXB_API_TOKEN`
3. `SIXB_PROFILE`, else the current profile in `~/.config/sixb/config.json`
   (`$XDG_CONFIG_HOME/sixb/config.json` when set)
4. In a Sixb project, its `sixb dev`, at `http://localhost:3000`

A sign-in renews itself while in use. Commands can run at the same time: they share it. `sixb logout` signs it out and removes the profile.

## Commands

| Group | Commands |
|---|---|
| Account | `login`, `logout`, `profile list\|show\|use`, `status` |
| Ontology | `project show`, `ontology list\|get`, `objects …`, `telemetry …` |
| Work | `actions`, `action-runs`, `workflows`, `workflow-runs`, `syncs`, `sync-runs`, `pipelines`, `pipeline-runs` |
| Data and files | `datasets`, `files upload\|download`, `artifacts`, `models` |
| Members and access | `users`, `tokens`, `service-accounts`, `shares` |
| Conversations | `threads list\|get\|messages\|runs\|approvals\|search`, `memory get\|pull\|save` |
| Observability | `logs list`, `activity`, `connectors accounts` |

`sixb --help` lists every command; `sixb <group> --help` gives its exact arguments.

API commands print JSON. In a terminal, `login`, `profile`, `status`, `tokens`,
`service-accounts` and `shares` print tables and summaries instead; `--json` or
`SIXB_OUTPUT=json` keeps JSON. Errors go to standard error: JSON outside a terminal, an `error:`
and a `hint:` line in one.

| Exit code | Meaning |
|---|---|
| `0` | Success or help |
| `1` | Command or runtime failure |
| `2` | Invalid arguments |
| `3` | API failure |
| `4` | The request waits for the user's approval and did not run |

## Project commands

`dev`, `serve <role>`, `build`, `check`, `typegen`, `run`, `env`, `deploy`, `db`, `lake`,
`desktop` and `connect` live in the [`sixb`](../sixb/README.md) package, which each project
installs; run them there as `bun sixb <command>`. This package runs API, account and help commands
itself, and hands anything else to the project's `sixb`, on Bun, at the version the project pins.
Outside a project, the error says where the command runs.

## Checking an artifact

`sixb artifacts publish` and `check` open a version in a browser on this computer (`src/check/`):

```text
POST /api/artifacts/:id/versions/:v/check    what to open: the version's frame, its parts, its theme
frame-server.ts                              serves that frame on localhost; its queries go to the API
pages.cjs | video.cjs                        run by Node: Playwright, or HyperFrames for a video
layout.ts | video.ts                         turn what they saw into pictures and warnings
```

- The browser script is a child process under a time limit: a page that hangs costs a partial
  report, never the publish, which is stored before the check starts and said on stderr.
- The scripts are plain Node, since Playwright does not run on Bun, and are inlined in the bundle as
  text.

## In an agent sandbox

The agent runtime writes this package's launcher and bundle (`src/bin/sixb`,
`src/generated/sixb.mjs`) into each sandbox, with `SIXB_API_URL`, `SIXB_THREAD_ID` and
`SIXB_RUN_ID` set for the run. The sandbox holds no token: its requests reach the API with the
run's own. The agent's prompt includes `renderAgentCliCatalog()`: a compact map of the API commands, scoped to
what the run can do.

## Development

The bundle is generated from `src/` and committed; CI fails when it is out of date.

```bash
bun run generate:cli
bun --filter @sixb/cli typecheck
bun --filter @sixb/cli test
```
