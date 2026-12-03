/**
 * Branches next to production: production's data branched in production's own providers, the
 * runtime a branch runs its git branch's code in, and how people reach it. See README.md.
 */

export { assertBranchName } from "../provider-branches"
export {
  BRANCH_ATTACHMENT_LEASE_MS,
  BRANCH_ATTACHMENT_SECRET_PREFIX,
  liveAttachment,
  revoked,
  revokedAttachment,
} from "./attachments"
export { takeBranchCopySlot } from "./copy-slots"
export {
  type BranchDataHost,
  branchNamespaceName,
  copyWanted,
  createBranchData,
  dropBranchData,
  loadedCopy,
  unbranchedProvider,
} from "./data"
export {
  assertMayManageBranches,
  type BranchesRuntime,
  type BranchView,
  toBranchView,
} from "./execution"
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
export {
  assertPreviewSiteApart,
  branchPreviewOrigin,
  previewNamespaceOf,
  siteOf,
} from "./preview"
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
  isBranchApiPath,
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
