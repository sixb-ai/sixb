/**
 * Branches next to production: production's data branched in production's own providers, the
 * runtime a branch runs its git branch's code in, and how people reach it.
 */

export { assertBranchName } from "../provider-branches"
export { takeBranchCopySlot } from "./copy-slots"
export {
  type BranchDataHost,
  branchNamespaceName,
  createBranchData,
  dropBranchData,
  unbranchedProvider,
} from "./data"
