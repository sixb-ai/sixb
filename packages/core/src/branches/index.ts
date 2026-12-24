/**
 * Branches next to production: production's data branched in production's own providers, the
 * runtime a branch runs its git branch's code in, and how people reach it. See README.md.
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
export { type BranchesRuntime, type BranchView, toBranchView } from "./execution"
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
export {
  type BranchesUnavailable,
  branchesUnavailable,
  branchSandboxUnavailable,
} from "./hosting"
export { assertMayManageBranches } from "./people"
export {
  assertPreviewSiteApart,
  branchPreviewOrigin,
  PREVIEW_DOMAIN_ENV,
  previewNamespaceOf,
  siteOf,
} from "./preview"
export type { BranchPreviewOpened, BranchPreviewsRuntime } from "./previews"
export {
  dropBranchCopy,
  inBranchTransaction,
  leaveBranchCopy,
  overMovingRows,
  writeCopy,
} from "./rows"
export {
  attachBranchRuntime,
  BRANCH_COPIED_AT_ENV,
  BRANCH_KEY_ENV,
  BRANCH_KEY_HEADER,
  BRANCH_PORT_ENV,
  BRANCH_PRODUCTION_ORIGIN_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  BRANCH_RUNTIME_COMMAND,
  BRANCH_STATUS_PATH,
  type BranchRuntime,
  type BranchRuntimeStatus,
  branchRuntimeFromEnv,
  branchRuntimeOf,
  parseBranchRuntimeStatus,
} from "./runtime"
export {
  assertGitBranchName,
  BRANCH_BUN_COMMAND,
  BRANCH_BUN_VERSION,
  BRANCH_CHECKOUT_MARK,
  BRANCH_DEPENDENCY_FILES,
  BRANCH_INSTALL_COMMAND,
  type BranchCheckoutStep,
  branchCheckout,
  type ProjectSource,
  sourceGitUrl,
} from "./source"
