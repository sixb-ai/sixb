# @sixb/branch-worker

Looks after a project's git branches next to production: branches production's data for each,
inside production's own storage, and runs a branch in a sandbox of its own once started.
Production only records what is wanted of a branch (`sixb.branches.create`, `start`, `refresh`,
`stop`, `delete`, `attach`); this worker does the work.

You normally do not import it. Production's orchestrator starts `sixb worker branches` once the
project has a branch, and keeps one running while it has any: it reads the remote for branches
nobody holds too. It exits once there has been no branch for 30 s. `sixb dev` runs none. The
public guide is
`docs/deployment/branches.md`; the lifecycle, the attach protocol and the sign-in are in
`packages/core/src/branches/README.md`.

## What it does

Each tick (3 s), for every branch it holds, up to 4 at once (`concurrency`):

| Step | What happens |
|---|---|
| Read the remote | One `git ls-remote` for every branch (`mirror.ts`, every 10 s): a new head reaches the row's `remoteCommit`, and the holder pulls it |
| Claim | Takes a branch nobody holds that has work, as a lease on its row: a copy wanted with no machine on its data, a sandbox wanted once the remote has the branch, or a delete |
| Branch the data | `createBranchData` as the branch's creator, who must still hold `can.manage(project.source)` (`copy.ts`): storage, lake, then blob storage each `branches.create(name)`. Two at a time per process, one per person. A failure is written to `copyError`, and the branch waits for someone to ask again |
| Let go | Nothing more wanted, its data copied: the worker hands the branch back |
| Sandbox | Once wanted running: resumes it, or makes it anew under the branch's name: Bun if missing, clone, install, each a command bounded at 10 min. A failure fails the runtime, never the data |
| Runtime | `sixb dev` in branch mode, behind a front on the branch's port that answers production only |
| Stop | Stopped, unused for 20 min, or the worker drains: the runtime stops, the data stays |
| Delete | Deleted, gone from the remote, or 14 days unused: the sandbox by name, then each provider's `branches.drop(name)` |

A worker needs production's providers to branch their data. A sandbox needs more, the
repository and a sandbox provider that can run a branch (`branchSandboxUnavailable`): without
them, branches are still created and run on a computer, and only a start is refused.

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
code back, and hands the browser a link to the branch's origin, whose page posts the code and
gets a session for it.
The front's status and the handover's prepare refuse any request without the key.

## The sandbox's environment

| Gets | From |
|---|---|
| Production's values | `productionEnv`: the project's `.env` and every variable `sixb.env.ts` declares that the worker's environment sets, read again at each start. A sandbox recipe's own `env` is refused |
| `SIXB_BRANCH`, `NODE_ENV=production` | Branch mode: `createSixb()` opens every provider on the branch |
| `SIXB_BRANCH_KEY`, `SIXB_BRANCH_PORT` | The front: the handover's key and where it listens |
| `SIXB_BRANCH_PUBLIC_ORIGIN`, `SIXB_BRANCH_PRODUCTION_ORIGIN` | The branch's own origin, and production's app (`SIXB_APP_PUBLIC_ORIGIN` on the worker) for the bar on every page |
| `SIXB_BRANCH_COPIED_AT` | When the branch's data was branched |

## Usage

```ts
import { BranchWorker } from "@sixb/branch-worker"

const worker = new BranchWorker(sixb, {
  productionEnv: async () => productionValues,
  appPublicOrigin: "https://app.shop.example",
})
```
