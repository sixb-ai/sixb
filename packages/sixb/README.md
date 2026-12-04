# `@sixb/sixb`

The `sixb` command for a Sixb project: run it locally, build it, deploy it, and work with its API.
A project installs this package, `@sixb/sixb`; a new project already lists it.

```bash
bun sixb dev                    # the API, app and workers, restarting as you edit
bun sixb check                  # configuration and provider health
bun sixb build                  # the runtime and the app, into .sixb/dist
bun sixb deploy                 # to the server sixb.deploy.ts describes
bun sixb serve <role>           # a production role: api, app, orchestrator, rules, worker, worker-group
bun sixb objects list           # any API command, as @sixb/cli runs it
```

| Commands | What they do |
|---|---|
| `dev`, `check`, `typegen`, `build`, `run` | Run and build the project here |
| `env`, `deploy`, `desktop`, `serve <role>` | Configure, ship and serve it |
| `db`, `lake` | Maintain its storage |
| `connect` | Run the agent's turns on this computer, in folders you allow |
| API, account and help commands | Run in-process through [`@sixb/cli`](../cli/README.md), with the same output |

Every command prints plain screens (`src/ui/README.md`), so a person, a CI log and an agent read
the same thing. `sixb` runs on Bun.

Production servers run each role as `sixb serve <role>`; `@sixb/deploy-ssh` resolves this
package's `@sixb/sixb/command` export in the project and runs it directly.
