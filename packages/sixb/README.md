# `@sixb/project-cli`

Local project runtime, dev server, deployment, and storage for Sixb projects.

It has no command of its own. `sixb` (`@sixb/cli`) runs the project's copy, at the version the project pins, for these commands:

- `sixb dev`, `sixb check`, `sixb typegen`, `sixb build`, `sixb run`
- `sixb serve <api|app|orchestrator|rules|worker|worker-group>`
- `sixb deploy`, `sixb env`, `sixb db`, `sixb lake`, `sixb desktop`
- `sixb connect`
