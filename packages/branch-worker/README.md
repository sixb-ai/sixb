# @sixb/branch-worker

Makes and drops the copies of production's data that git branches run on, inside production's own
storage, and cleans up after branches nobody uses. It runs no branch code: production records what
is wanted (`sixb.branches.copies`, `sixb.branches.previews`), and this worker does it.

You normally do not import it. `sixb serve worker branches` constructs it, and `sixb serve
worker-group` too when production can branch its data. The public guide is
`docs/deployment/branches.md`; what a copy holds, who may open one and how people sign in are in
`packages/core/src/branches/README.md`.

## What it does

**Copies** (`copies.ts`): a `branch.copy` job each, two at a time by default, one per person.

| Step | What happens |
|---|---|
| Make | `createBranchData` as whoever asked, who must still hold `can.manage(project.source)`: storage, lake, then blob storage each `branches.create(copy)`. One that fails is dropped at once, or every 2 minutes until it goes, and its row says why: it waits for someone to ask again |
| Drop | `dropBranchData`, then the copy's row, then its branch's when it was the last. Tried again every 2 minutes until it goes |

**Every minute** (`worker.ts`, then `mirror.ts`):

| Look | What happens |
|---|---|
| A copy whose job was lost | Gets another |
| A copy unused for its time (`COPY_UNUSED_MS`), or of someone who lost the grant | Is dropped. A deployed preview's stays until the preview is taken down |
| A branch without a copy | Its row goes |
| The remote, with a `source` | One `git ls-remote` for every branch: a new head reaches the row's `remoteCommit`; a branch the remote had and has no more has its copies dropped. Nothing is fetched. It reads as the first of the branches' creators whose account can. A read that fails changes nothing, and is said once |

Several workers can run: a copy's job is one worker's at a time, and what a look finds is written
over the revision it read, so a copy someone moved on meanwhile stays.

## Usage

```ts
import { BranchWorker } from "@sixb/branch-worker"

const worker = new BranchWorker(sixb, { concurrency: 2 })
await worker.start()
```
