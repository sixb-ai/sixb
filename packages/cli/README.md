# `@sixb/cli`

`sixb`, the command line for a Sixb API: sign in, read and query the ontology, run actions,
workflows, syncs and pipelines, manage tokens and service accounts, and read conversations and
memory. It has no dependencies and runs on Bun or Node. The agent runs the same program in its
sandbox.

## Install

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

A sign-in renews itself while in use. `sixb logout` signs it out and removes the profile.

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
`desktop` and `init` run a project, and `sixb` alone, `agent` and `connect` run the agent on this
computer. These live in [`@sixb/project-cli`](../project-cli/README.md), which `sixb` runs on Bun:

1. the copy the project in the current folder installed, at the version it pins;
2. else one installed beside `sixb`: `bun add --global @sixb/cli @sixb/project-cli`.

When there is neither, the error says which install adds it.

## In an agent sandbox

The agent runtime writes this package's launcher and bundle (`src/bin/sixb`,
`src/generated/sixb.mjs`) into each sandbox, with `SIXB_API_URL`, `SIXB_THREAD_ID` and
`SIXB_RUN_ID` set for the run. The sandbox holds no token: its requests reach the API with the
run's own. The agent's prompt includes `renderInstanceHelp()`: the API commands, with notes for
working in a sandbox.

## Development

The bundle is generated from `src/` and committed; CI fails when it is out of date.

```bash
bun run generate:cli
bun --filter @sixb/cli typecheck
bun --filter @sixb/cli test
```
