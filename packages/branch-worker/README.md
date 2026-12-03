# @sixb/branch-worker

Runs a project's git branches next to production: each in a sandbox of its own, on production's
data branched inside production's own storage. Production only records what is wanted of a branch
(`sixb.branches.start`, `refresh`, `stop`, `delete`, `attach`); this worker does the work.

You normally do not import it. `sixb serve worker branches` constructs it, from the project
production runs. It is never started on its own: production names it. The public guide is
`docs/deployment/branches.md`; the lifecycle, the attach protocol and the sign-in are in
`packages/core/src/branches/README.md`.

## What it does

Each tick (3 s), for every branch it holds, up to 4 at once (`concurrency`):

| Step | What happens |
|---|---|
| Read the remote | One `git ls-remote` for every branch (`mirror.ts`, every 10 s): a new head reaches the row's `remoteCommit`, and the holder pulls it |
| Claim | Takes a branch nobody holds once the remote has it, as a lease on its row |
| Sandbox | Resumes it, or makes it anew under the branch's name: Bun if missing, clone, install, each a command bounded at 10 min |
| Branch the data | `createBranchData` as the branch's creator, who must still hold `can.manage(project.source)` (`copy.ts`): storage, lake, then blob storage each `branches.create(name)`. Two at a time per process, one per person |
| Runtime | `sixb dev` in branch mode, behind a front on the branch's port that answers production only |
| Stop | Unused for 20 min, or the worker drains: the runtime stops, the data stays |
| Delete | Deleted, gone from the remote, or 14 days unopened: the sandbox by name, then each provider's `branches.drop(name)` |

## The lease

A worker holds a branch for 60 s and renews it every 20 s, apart from its work, so a long clone or
branching never lets another worker take it. A worker that cannot renew lets the branch go, and
checks the lease still holds for 15 s before any step that drops data or a sandbox. Its writes
compare the row's revision: a retry never writes its own `wanted` over a newer request.

A computer can hold the branch instead (`sixb dev --branch`): the worker sees the live lease, stops
the sandbox's runtime and keeps the sandbox and its pulls; once the lease ends, it starts the
runtime on the last push.

## The handover

Production signs people into a branch; the branch has no sign-in of its own. Each branch has a key
that only production and the branch's front hold. Production's `sixb.branches.signIn` sends the
key with the person and their groups to the branch (`POST /api/branch-handover`), gets a one-time
code back, and hands the browser a link that trades it for a session on the branch's origin.
The front's status and the handover's prepare refuse any request without the key.

## The sandbox's environment

| Gets | From |
|---|---|
| Production's values | `productionEnv`: the project's `.env` and every variable `sixb.env.ts` declares that the worker's environment sets, read again at each start. A sandbox recipe's own `env` is refused |
| `SIXB_BRANCH`, `NODE_ENV=production` | Branch mode: `createSixb()` opens every provider on the branch |
| `SIXB_BRANCH_KEY`, `SIXB_BRANCH_PORT` | The front: the handover's key and where it listens |
| `SIXB_BRANCH_PUBLIC_ORIGIN`, `SIXB_BRANCH_PRODUCTION_ORIGIN` | The branch's own origin, and production's app (`SIXB_APP_PUBLIC_ORIGIN` on the worker) for the bar on every page |
| `SIXB_BRANCH_COPIED_AT` | When the branch's data was branched |

The sandbox's network reaches only where production's providers connect, the git host, the package
registries, DuckDB's extensions, the project's model providers, and `SIXB_BRANCH_ALLOW`
(`network.ts`): a branch holds production's keys, and must make no live side effect outside the
project's own services.

## Usage

```ts
import { BranchWorker } from "@sixb/branch-worker"

const worker = new BranchWorker(sixb, {
  productionEnv: async () => productionValues,
  appPublicOrigin: "https://app.shop.example",
})
```
