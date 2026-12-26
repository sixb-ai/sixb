import { runOnBranch } from "../../core/tests/helpers/on-branch"

// A host on a branch exists only in a process on the branch, as production starts one: each file
// in `on-branch/` runs in a `bun test` process of its own with `SIXB_BRANCH` and
// `SIXB_BRANCH_COPY` set.
runOnBranch(`${import.meta.dir}/on-branch`)
