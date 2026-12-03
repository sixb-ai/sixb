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
export {
  BRANCH_KEY_ENV,
  BRANCH_KEY_HEADER,
  BRANCH_PORT_ENV,
  BRANCH_PRODUCTION_ORIGIN_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  BRANCH_STATUS_PATH,
  type BranchRuntimeStatus,
  isBranchApiPath,
  parseBranchRuntimeStatus,
} from "./runtime"
