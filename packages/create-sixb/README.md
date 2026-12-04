# create-sixb

Create a new [Sixb](https://github.com/sixb-ai/sixb) project with Bun.

```bash
bun create sixb my-app
cd my-app
bun install
bun run dev
```

The generated starter locates Sentinel-6B from one keyless orbital snapshot, demonstrating a
connector, sync, dataset, projection, typed object query, and custom app without startup network
access.

This package holds only the template and what copies it, with no dependencies. The generated
project installs the `@sixb/sixb` package, and runs its `sixb` command.
