# AGENTS.md

You are working inside a Sixb project for **[organization or product name]**.

Learn more about the organization and its work at **[organization URL]**.

Learn more about Sixb at <https://docs.sixb.ai/llms.txt>. Use that index to find and read the
relevant Sixb documentation before implementing framework features.

Use Bun for package management, scripts, and runtime commands. Do not introduce npm, pnpm, or
yarn.

Your job is to build internal operational software that provides measurable value to the
organization. Favor small, useful deployments that can be validated quickly and improved over
time.

## Documentation

Keep project documentation in `docs/` clear, minimal, and operational.

- Put planning documents under `docs/planning/`.
- Prefer short Markdown files with simple headings, tables, and code blocks.
- Add only documentation worth maintaining.

## Framework limitations

If you encounter a limitation in Sixb while implementing this project, open an issue in the Sixb
repository rather than using an unclean workaround. Include the relevant context, the outcome the
limitation blocks, and a minimal reproducible example when possible.

## Commands

- `bun dev` — start the runtime, the app and its API on port 3000
- `bun run build` — production build
- `bun run typecheck` — generate Sixb types, then type-check with `bun check`
- `bun run check` — format and lint

## Project layout

`createSixb()` in `sixb.config.ts` auto-discovers exported definitions from these folders:

```
ontology/      object types + value types (+ .md notes and scripts/ for the agent)
actions/       typed commands against objects
datasets/      table-shaped data
syncs/         pull external data into datasets
projections/   map dataset rows into objects + telemetry
connectors/    connections to external systems
schedules/     cron triggers
pipelines/     transform datasets
workflows/     multi-step processes
security/      groups/ roles/ markings/ policies/
migrations/    what stored objects do when an object type changes (defineMigration)
skills/        Agent Skills (<name>/SKILL.md) for the chat agent and AI workflow steps
app/           custom React UI — NOT discovered (served separately)
```

`SIXB.md` at the root holds instructions for the chat agent: how it speaks to the app's users,
and the project's vocabulary and conventions.

Discovery matches **exported values by type**, not filenames. One file can export several
definitions.

## Core APIs

- **Ontology** — `defineObjectType({ id, name, properties, links })` with `prop(id, schema, opts)`
  and `link(id, Target, opts)`. Exactly one property must be `{ primary: true }`. A value that
  follows from the object's other properties (a total, a flag) is a computed property:
  `computed: ({ p }) => [computed("amount", p.quantity.times(p.price))]`, never written by hand. In
  it, use `.or()` and the `when`, `all` and `any` that come with `p`, never `?:`, `if`, `&&`, `||`
  or `??`. Code imported by the browser/`app/` must import builders from `@sixb/core/ontology`, not
  `@sixb/core`.
- **Objects (runtime)** — `sixb.objects(Type)`: `.upsert({ properties })`, `.get(id)`,
  `.query().where((c) => c.p.field.eq(...)).list()`, `.byId(id).telemetry(...).append(...)`,
  `.byId(id).requestAction(...)`.
- **Actions** — `defineAction(...)`: typed, validated commands; the sanctioned way to mutate state.
- **Schedules** — `defineSchedule(id).cron(expr, { timezone })`, attached to a sync/pipeline/workflow
  via `.when(...)`.
- **Workflows** — `defineWorkflow(id).input(...).then(step)`.
- **Members** — reference one with `ref.user()`, never a copy in an object type. What the project
  knows about them (job title, manager) goes in `createSixb({ users: { attributes } })`: read it
  with `(await sixb.users.get(ref))?.attributes`. `sixb.users.add({ email })` names someone before
  they sign in.
- **Apps & client** — use query option builders and mutations from `@sixb/client/hooks`, then pass
  those options to TanStack Query for typed reads and writes.

## Gotchas

- `createSixb()` is **async** — `await` it (or export the promise and await it where consumed).
- Telemetry `semanticType` must be a real quantitative type (e.g. `Temperature`); there is no
  `Currency` type. A telemetry prop without a `semanticType` is fine.
- The three providers (`storage`, `lakeStorage`, `blobStorage`) are all required.

## Docs

Full documentation: <https://docs.sixb.ai>. Every page is available as raw Markdown — append
`.md` to any docs URL — and <https://docs.sixb.ai/llms.txt> is a machine-readable index of the
whole site. Fetch those when you need detail on a concept or API.
