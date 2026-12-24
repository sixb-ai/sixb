/**
 * Branches next to production: production's data branched in production's own providers, what a
 * runtime on a copy is told, and how people sign into it. See README.md.
 */

export { assertBranchName } from "../provider-branches"
export {
  BRANCH_RUNTIME_GONE_MS,
  copyNeedsWork,
  openingRuntime,
  requestBranchCopyWork,
  runtimeLeftOnCopy,
  runtimeOnCopy,
} from "./copies"
export type { BranchCopiesRuntime, BranchCopyView } from "./copy-execution"
export { takeBranchCopySlot } from "./copy-slots"
export {
  type BranchDataHost,
  branchNamespaceName,
  createBranchData,
  dropBranchData,
  unbranchedProvider,
} from "./data"
export type { BranchesRuntime, BranchView } from "./execution"
export {
  BRANCH_HANDOVER_CODE_TTL_MS,
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  BRANCH_HANDOVER_STRATEGY_ID,
  BRANCH_HANDOVER_TOKEN_PATH,
  BRANCH_SESSION_MAX_MS,
  BranchHandover,
  type BranchHandoverPerson,
  branchHandoverAuth,
} from "./handover"
export { type BranchesUnavailable, branchesUnavailable } from "./hosting"
export { assertMayManageBranches } from "./people"
export { assertPreviewSiteApart, PREVIEW_DOMAIN_ENV, siteOf } from "./preview"
export type { BranchPreviewOpened, BranchPreviewsRuntime } from "./previews"
export {
  dropBranch,
  dropBranchCopy,
  inBranchTransaction,
  leaveBranchCopy,
  overMovingRows,
  writeBranch,
  writeCopy,
} from "./rows"
export {
  attachBranchRuntime,
  BRANCH_COPIED_AT_ENV,
  BRANCH_KEY_ENV,
  BRANCH_KEY_HEADER,
  BRANCH_PRODUCTION_ORIGIN_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  type BranchRuntime,
  branchRuntimeFromEnv,
  branchRuntimeOf,
} from "./runtime"
export { assertGitBranchName, type ProjectSource, sourceGitUrl } from "./source"
