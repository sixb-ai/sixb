# @sixb/branch-worker

Looks after a project's git branches next to production: makes and drops their copies of
production's data, inside production's own storage, and runs each started preview in a sandbox of
its own. Production only records what is wanted (`sixb.branches`, `sixb.branches.copies`); this
worker does the work.

You normally do not import it. `sixb serve worker branches` constructs it, from the project
production runs. It is never started on its own: production names it. The public guide is
`docs/deployment/branches.md`; the copies, a preview's lifecycle and the sign-in are in
`packages/core/src/branches/README.md`.

## What it does

**Copies** (`copies.ts`): a `branch.copy` job each, two at a time per process, one per person.

| Step | What happens |
|---|---|
| Make | `createBranchData` as whoever asked, who must still hold `can.manage(project.source)`: storage, lake, then blob storage each `branches.create(copy)`. One that fails is dropped at once, or every 2 minutes until it goes, and its row says why: it waits for someone to ask again |
| Drop | `dropBranchData`, then the copy's row. Tried again every 2 minutes until it goes |
| Every minute | Copies unused, or of someone who lost the grant, are dropped; one whose job was lost gets another |

**Previews** (`held-branch.ts`): each tick (3 s), for every branch it holds, up to 4 at once
(`concurrency`).

| Step | What happens |
|---|---|
| Read the remote | One `git ls-remote` for every branch (`mirror.ts`, every 10 s): a new head reaches the row's `remoteCommit`, and the holder pulls it |
| Claim | Takes a branch nobody holds, as a lease on its row: a sandbox wanted, once its copy is made and the remote has the branch, or a sandbox to delete |
| Sandbox | Resumes it, or makes it anew under the branch's name: Bun if missing, clone, install, each a command bounded at 10 min. A failure fails the runtime, never the data |
| Runtime | `sixb dev` in branch mode on the preview's copy, behind a front on the branch's port that answers production only |
| Stop | Stopped, refreshed, unused for 20 min, or the worker drains: the runtime stops, the data stays |
| Delete | Deleted, gone from the remote, or 14 days unused: the sandbox by name, then everyone's copies, then its row |

A worker needs production's providers to branch their data. A sandbox needs more, the
repository and a sandbox provider that can run a branch (`branchSandboxUnavailable`): without
them, people still run branches on their computers, and only a start is refused.

## The lease

A worker holds a started branch for 60 s and renews it every 20 s, apart from its work, so a long
clone never lets another worker take it. A worker that cannot renew lets the branch go, and checks
the lease still holds for 15 s before any step that drops a sandbox. Its writes
compare the row's revision: a retry never writes its own `wanted` over a newer request.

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
| `SIXB_BRANCH`, `SIXB_BRANCH_COPY`, `NODE_ENV=production` | Branch mode: `createSixb()` opens every provider on the copy |
| `SIXB_BRANCH_KEY`, `SIXB_BRANCH_PORT` | The front: the handover's key and where it listens |
| `SIXB_BRANCH_PUBLIC_ORIGIN`, `SIXB_BRANCH_PRODUCTION_ORIGIN` | The branch's own origin, and production's app (`SIXB_PUBLIC_ORIGIN` on the worker) for the bar on every page |
| `SIXB_BRANCH_COPIED_AT` | When the copy was taken |

## Usage

```ts
import { BranchWorker } from "@sixb/branch-worker"

const worker = new BranchWorker(sixb, {
  productionEnv: async () => productionValues,
  appPublicOrigin: "https://app.shop.example",
})
```
