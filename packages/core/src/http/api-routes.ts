/**
 * The single source of truth for the Sixb HTTP API surface and its auth capabilities.
 *
 * Two views are derived from this one table:
 * - `AGENT_API_ROUTES` (@sixb/core run tokens) = the `agentApi` rows, projected to {method, path}.
 * - `ACCESS_TOKEN_ROUTES` (@sixb/server bearer boundary) = the `accessToken` rows, with operationId.
 *
 * Because both views are projections of this table, what a run token may call is structurally a
 * subset of the bearer boundary — the invariant below enforces `agentApi ⇒ accessToken` at load
 * time. This table lives in @sixb/core (never @sixb/server) because @sixb/server depends on core,
 * not the reverse; the operationId strings are opaque here.
 */
export interface SixbApiRoute {
  /** OpenAPI operationId — the server keys its bearer security requirement off this. */
  readonly operationId: string
  readonly method: string
  readonly path: string
  /** The route accepts a bearer access token (enforced by the server access-token boundary). */
  readonly accessToken: boolean
  /** A run token may call the route (a strict subset of the accessToken routes). */
  readonly agentApi: boolean
  /**
   * What the route changes when the Agent calls it, for every `agentApi` route but a GET. A run
   * token's `action` and `workflow` calls wait for the requester's approval when their mode asks.
   */
  readonly agentEffect?: AgentApiEffect
  /** The canonical handler may run under an explicitly selected shared session. */
  readonly sharedSession?: boolean
}

/**
 * `read` changes nothing (a read sent as POST); `memory` writes the Agent's own notes; `file` stores
 * a blob nothing points at yet; `model` costs what AI limits already bound; `artifact` publishes
 * into the run's conversation, or answers a comment on one of its artifacts; `branch` works on the
 * conversation's own copy of production, which nothing else reads.
 */
export type AgentApiEffect =
  | "read"
  | "action"
  | "workflow"
  | "memory"
  | "file"
  | "model"
  | "artifact"
  | "branch"

export const SIXB_API_ROUTES: readonly SixbApiRoute[] = [
  {
    operationId: "getProjectInfo",
    method: "GET",
    path: "/api/project",
    accessToken: true,
    agentApi: true,
  },
  // Token and service-account management is bearer-capable so the CLI can authenticate with a
  // personal access token. It is NOT exposed to agents. The runtime still confines every operation
  // to the caller's own groups, and service-account tokens are rejected (only user principals may
  // manage credentials). Creating a token is the exception: it takes a signed-in session, so no
  // access token can mint one broader or longer-lived than itself.
  {
    operationId: "getAuthAccessManagementOptions",
    method: "GET",
    path: "/api/auth/access-management-options",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAuthAccessTokens",
    method: "GET",
    path: "/api/auth/access-tokens",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "createAuthPersonalAccessToken",
    method: "POST",
    path: "/api/auth/access-tokens",
    accessToken: false,
    agentApi: false,
  },
  {
    operationId: "revokeAuthAccessToken",
    method: "POST",
    path: "/api/auth/access-tokens/:tokenId/revoke",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAuthServiceAccounts",
    method: "GET",
    path: "/api/auth/service-accounts",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "createAuthServiceAccount",
    method: "POST",
    path: "/api/auth/service-accounts",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "disableAuthServiceAccount",
    method: "POST",
    path: "/api/auth/service-accounts/:serviceAccountId/disable",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAuthServiceAccountAccessTokens",
    method: "GET",
    path: "/api/auth/service-accounts/:serviceAccountId/access-tokens",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "createAuthServiceAccountAccessToken",
    method: "POST",
    path: "/api/auth/service-accounts/:serviceAccountId/access-tokens",
    accessToken: false,
    agentApi: false,
  },
  {
    operationId: "revokeAuthServiceAccountAccessToken",
    method: "POST",
    path: "/api/auth/service-accounts/:serviceAccountId/access-tokens/:tokenId/revoke",
    accessToken: true,
    agentApi: false,
  },
  // Share lifecycle management is bearer-capable for programmatic administration but never
  // agent-proxied. Shared sessions themselves use the canonical object/action routes and land in
  // the request boundary separately.
  {
    operationId: "issueSharedAccessGrant",
    method: "POST",
    path: "/api/share-grants",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listSharedAccessGrants",
    method: "GET",
    path: "/api/share-grants",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "revokeSharedAccessGrant",
    method: "DELETE",
    path: "/api/share-grants/:grantId",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listObjectTypes",
    method: "GET",
    path: "/api/object-types",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getObjectType",
    method: "GET",
    path: "/api/object-types/:objectTypeId",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  // Not for the Agent: it starts paid embedding calls nobody asked it for.
  {
    operationId: "retryFailedVectorIndexing",
    method: "POST",
    path: "/api/object-types/:objectTypeId/vectors/retry",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listObjects",
    method: "GET",
    path: "/api/objects",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "queryObjects",
    method: "POST",
    path: "/api/objects/query",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "queryObjectLinks",
    method: "POST",
    path: "/api/objects/query/links",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "countObjects",
    method: "POST",
    path: "/api/objects/query/count",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "existsObjects",
    method: "POST",
    path: "/api/objects/query/exists",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "facetObjects",
    method: "POST",
    path: "/api/objects/query/facets",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "getObject",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  // A read: POST only so the value, an email say, stays out of URLs and their logs.
  {
    operationId: "getObjectByUniqueProperty",
    method: "POST",
    path: "/api/objects/:objectTypeId/by/:propertyId",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  // Where a value comes from. Not open to shared sessions, which see no lineage, nor yet to run
  // tokens, which reach the API through the sandbox CLI.
  {
    operationId: "getObjectLineage",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId/lineage",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getObjectLinkLineage",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId/links/:linkId/lineage",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getBulkTelemetryHistory",
    method: "POST",
    path: "/api/telemetry/history",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "getTelemetryHistory",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId/telemetry/:propertyId/history",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getLatestTelemetry",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId/telemetry/:propertyId/latest",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getObjectFileContent",
    method: "GET",
    path: "/api/objects/:objectTypeId/:objectId/files/content",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    // Bearer-capable (CLI/programmatic existence + range probes) but NOT open to run tokens: an
    // agent gains nothing from HEAD over GET (a file's size already travels in its FileRef).
    operationId: "headObjectFileContent",
    method: "HEAD",
    path: "/api/objects/:objectTypeId/:objectId/files/content",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "listActions",
    method: "GET",
    path: "/api/actions",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getAction",
    method: "GET",
    path: "/api/actions/:actionId",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "requestAction",
    method: "POST",
    path: "/api/actions/:actionId",
    accessToken: true,
    agentApi: true,
    agentEffect: "action",
    sharedSession: true,
  },
  {
    operationId: "uploadFileRaw",
    method: "POST",
    path: "/api/files",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  // A file past the simple upload's ceiling is uploaded staged, as `sixb files upload` does: its
  // session is the caller's alone, and its content reaches blob storage without the server
  // holding it.
  {
    operationId: "createFileUpload",
    method: "POST",
    path: "/api/files/uploads",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  {
    operationId: "uploadFileContent",
    method: "PUT",
    path: "/api/files/uploads/:uploadId/content",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  {
    operationId: "signFileUploadPart",
    method: "POST",
    path: "/api/files/uploads/:uploadId/parts/:partNumber",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  {
    operationId: "completeFileUpload",
    method: "POST",
    path: "/api/files/uploads/:uploadId/complete",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  {
    operationId: "abortFileUpload",
    method: "POST",
    path: "/api/files/uploads/:uploadId/abort",
    accessToken: true,
    agentApi: true,
    agentEffect: "file",
  },
  {
    operationId: "listActionRuns",
    method: "GET",
    path: "/api/action-runs",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getActionRun",
    method: "GET",
    path: "/api/action-runs/:runId",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getActionRunFileContent",
    method: "GET",
    path: "/api/action-runs/:runId/files/content",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "headActionRunFileContent",
    method: "HEAD",
    path: "/api/action-runs/:runId/files/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listWorkflows",
    method: "GET",
    path: "/api/workflows",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getWorkflow",
    method: "GET",
    path: "/api/workflows/:workflowId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "requestWorkflowRun",
    method: "POST",
    path: "/api/workflows/:workflowId/runs",
    accessToken: true,
    agentApi: true,
    agentEffect: "workflow",
  },
  {
    operationId: "listWorkflowRuns",
    method: "GET",
    path: "/api/workflow-runs",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getWorkflowRun",
    method: "GET",
    path: "/api/workflow-runs/:runId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "cancelWorkflowRun",
    method: "POST",
    path: "/api/workflow-runs/:runId/cancel",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "retryWorkflowRun",
    method: "POST",
    path: "/api/workflow-runs/:runId/retry",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getWorkflowAgentNodeExecution",
    method: "GET",
    path: "/api/workflow-runs/:runId/nodes/:nodeKey/agent-execution",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getWorkflowRunFileContent",
    method: "GET",
    path: "/api/workflow-runs/:runId/files/content",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "headWorkflowRunFileContent",
    method: "HEAD",
    path: "/api/workflow-runs/:runId/files/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getWorkflowNodeRunFileContent",
    method: "GET",
    path: "/api/workflow-runs/:runId/nodes/:nodeKey/files/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "headWorkflowNodeRunFileContent",
    method: "HEAD",
    path: "/api/workflow-runs/:runId/nodes/:nodeKey/files/content",
    accessToken: true,
    agentApi: false,
  },
  // The Agent finds its requester's earlier conversations by meaning; the run decides which, as it
  // decides which of them it reads.
  {
    operationId: "searchAgentThreads",
    method: "POST",
    path: "/api/agent-threads/search",
    accessToken: true,
    agentApi: true,
    agentEffect: "read",
  },
  // The Agent reads its own conversation with `sixb threads messages`, the turns compaction
  // summarized included, and the earlier conversations its search finds: never the one a sub-agent
  // works for, and from a shared conversation none of its requester's private ones.
  {
    operationId: "listAgentThreadMessages",
    method: "GET",
    path: "/api/agent-threads/:threadId/messages",
    accessToken: true,
    agentApi: true,
  },
  // What waits beside the turn that runs, for the people reading and writing the thread. A run token
  // reaches none of it: a steer arrives in the turn by itself, and the Agent has no inbox to read.
  {
    operationId: "listAgentThreadInbox",
    method: "GET",
    path: "/api/agent-threads/:threadId/inbox",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getAgentMessageFileContent",
    method: "GET",
    path: "/api/agent-threads/:threadId/messages/:messageId/files/content",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "headAgentMessageFileContent",
    method: "HEAD",
    path: "/api/agent-threads/:threadId/messages/:messageId/files/content",
    accessToken: true,
    agentApi: false,
  },
  // A sub-agent's files are for people reading its conversation; its parent got them from
  // `wait`.
  {
    operationId: "getAgentChildFileContent",
    method: "GET",
    path: "/api/agent-threads/:threadId/child-files/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "headAgentChildFileContent",
    method: "HEAD",
    path: "/api/agent-threads/:threadId/child-files/content",
    accessToken: true,
    agentApi: false,
  },
  // The Agent reads and saves its memory with `sixb memory` in its sandbox. Its history and deleting
  // a repo are for people, so run tokens can't reach them.
  {
    operationId: "getAgentMemory",
    method: "GET",
    path: "/api/agent-memory/:repo",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listAgentMemoryRevisions",
    method: "GET",
    path: "/api/agent-memory/:repo/revisions",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "saveAgentMemory",
    method: "POST",
    path: "/api/agent-memory/:repo/revisions",
    accessToken: true,
    agentApi: true,
    agentEffect: "memory",
  },
  {
    operationId: "deleteAgentMemory",
    method: "DELETE",
    path: "/api/agent-memory/:repo",
    accessToken: true,
    agentApi: false,
  },
  // Artifacts are reachable with an access token, so the CLI and integrations can publish them. A
  // run token reads them as the run's requester, and publishes into the run's conversation. A
  // shared link's session reads those its objects hold and comments on them, as a guest: it never
  // writes one, lists the gallery, keeps page state, or resolves and deletes comments.
  {
    operationId: "listArtifacts",
    method: "GET",
    path: "/api/artifacts",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "createArtifact",
    method: "POST",
    path: "/api/artifacts",
    accessToken: true,
    agentApi: true,
    agentEffect: "artifact",
  },
  {
    operationId: "getArtifact",
    method: "GET",
    path: "/api/artifacts/:artifactId",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "listArtifactHolders",
    method: "GET",
    path: "/api/artifacts/:artifactId/holders",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactSharing",
    method: "GET",
    path: "/api/artifacts/:artifactId/sharing",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "shareArtifact",
    method: "POST",
    path: "/api/artifacts/:artifactId/sharing/people",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "unshareArtifact",
    method: "DELETE",
    path: "/api/artifacts/:artifactId/sharing/people",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "createArtifactLink",
    method: "POST",
    path: "/api/artifacts/:artifactId/links",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "revokeArtifactLink",
    method: "POST",
    path: "/api/artifacts/links/:linkId/revoke",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "deleteArtifact",
    method: "DELETE",
    path: "/api/artifacts/:artifactId",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getArtifactState",
    method: "GET",
    path: "/api/artifacts/:artifactId/state",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "clearArtifactState",
    method: "DELETE",
    path: "/api/artifacts/:artifactId/state",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "setArtifactState",
    method: "PUT",
    path: "/api/artifacts/:artifactId/state/:key",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "deleteArtifactStateValue",
    method: "DELETE",
    path: "/api/artifacts/:artifactId/state/:key",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "updateArtifact",
    method: "PUT",
    path: "/api/artifacts/:artifactId/content",
    accessToken: true,
    agentApi: true,
    agentEffect: "artifact",
  },
  // Creating a version and restoring are a person's: a run token neither freezes what it wrote
  // nor puts earlier content back.
  {
    operationId: "freezeArtifactVersion",
    method: "POST",
    path: "/api/artifacts/:artifactId/freeze",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listArtifactRestorePoints",
    method: "GET",
    path: "/api/artifacts/:artifactId/restore-points",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getArtifactRestorePoint",
    method: "GET",
    path: "/api/artifacts/:artifactId/restore-points/:revision",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getArtifactRestorePointFileContent",
    method: "GET",
    path: "/api/artifacts/:artifactId/restore-points/:revision/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "restoreArtifact",
    method: "POST",
    path: "/api/artifacts/:artifactId/restore-points/:revision/restore",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listArtifactComments",
    method: "GET",
    path: "/api/artifacts/:artifactId/comments",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "addArtifactComment",
    method: "POST",
    path: "/api/artifacts/:artifactId/comments",
    accessToken: true,
    agentApi: true,
    agentEffect: "artifact",
    sharedSession: true,
  },
  {
    operationId: "updateArtifactComment",
    method: "PATCH",
    path: "/api/artifacts/:artifactId/comments/:commentId",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "resolveArtifactComment",
    method: "POST",
    path: "/api/artifacts/:artifactId/comments/:commentId/resolve",
    accessToken: true,
    agentApi: true,
    agentEffect: "artifact",
  },
  {
    operationId: "deleteArtifactComment",
    method: "DELETE",
    path: "/api/artifacts/:artifactId/comments/:commentId",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getArtifactVersion",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "printArtifactPdf",
    method: "POST",
    path: "/api/artifacts/:artifactId/versions/:version/pdf",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactPdf",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/pdf",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "exportArtifactVideo",
    method: "POST",
    path: "/api/artifacts/:artifactId/versions/:version/video",
    accessToken: true,
    agentApi: true,
    // Rendering changes no artifact: its MP4 and segments are kept under what they are made of,
    // shared by every reader who asks, as a canvas's previews are.
    agentEffect: "read",
    sharedSession: true,
  },
  {
    operationId: "getArtifactVideo",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/video",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getArtifactVideoStill",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/scenes/:scene/still",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactVideoPoster",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/poster",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactBoardPreview",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/boards/:board/preview",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactQuery",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/queries/:name",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "createArtifactFrame",
    method: "POST",
    path: "/api/artifacts/:artifactId/versions/:version/frame",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "checkArtifactVersion",
    method: "POST",
    path: "/api/artifacts/:artifactId/versions/:version/check",
    accessToken: true,
    agentApi: true,
    // It issues a link to the version's frame, which serves what the caller reads.
    agentEffect: "read",
  },
  {
    operationId: "getArtifactFileContent",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/content",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "headArtifactFileContent",
    method: "HEAD",
    path: "/api/artifacts/:artifactId/versions/:version/content",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "getArtifactMedia",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/media",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "getArtifactMediaContent",
    method: "GET",
    path: "/api/artifacts/:artifactId/versions/:version/media/content",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "headArtifactMediaContent",
    method: "HEAD",
    path: "/api/artifacts/:artifactId/versions/:version/media/content",
    accessToken: true,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "searchObjects",
    method: "GET",
    path: "/api/objects/search",
    accessToken: true,
    agentApi: true,
    sharedSession: true,
  },
  {
    operationId: "listEvents",
    method: "GET",
    path: "/api/events",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listLogs",
    method: "GET",
    path: "/api/logs",
    accessToken: true,
    agentApi: false,
  },
  // A browser records its own activity, signed in or through a shared link. Access tokens never
  // do: a script is not a visit.
  {
    operationId: "getActivityCaptureConfig",
    method: "GET",
    path: "/api/activity/capture-config",
    accessToken: false,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "captureActivity",
    method: "POST",
    path: "/api/activity/events",
    accessToken: false,
    agentApi: false,
    sharedSession: true,
  },
  {
    operationId: "listActivityVisits",
    method: "GET",
    path: "/api/activity/visits",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listActivityUsers",
    method: "GET",
    path: "/api/activity/users",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getActivitySummary",
    method: "GET",
    path: "/api/activity/summary",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getActivityCalendar",
    method: "GET",
    path: "/api/activity/calendar",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getActivityVisitTimeline",
    method: "GET",
    path: "/api/activity/visits/:visitId/timeline",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listActivityConnections",
    method: "GET",
    path: "/api/activity/connections",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listUsers",
    method: "GET",
    path: "/api/users",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getUser",
    method: "GET",
    path: "/api/users/:userId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listGroups",
    method: "GET",
    path: "/api/groups",
    accessToken: true,
    agentApi: true,
  },
  // Data reads, for people and agents alike: datasets need dataset.view and redact marked columns;
  // syncs and pipelines list only what the caller may run. Running them stays session-only.
  {
    operationId: "listDatasets",
    method: "GET",
    path: "/api/datasets",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getDataset",
    method: "GET",
    path: "/api/datasets/:datasetId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listDatasetVersions",
    method: "GET",
    path: "/api/datasets/:datasetId/versions",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getDatasetVersionLineage",
    method: "GET",
    path: "/api/datasets/:datasetId/versions/:versionId/lineage",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listDatasetRows",
    method: "GET",
    path: "/api/datasets/:datasetId/rows",
    accessToken: true,
    agentApi: true,
  },
  // How the lake stores each dataset the caller may view: counts and sizes, never rows.
  {
    operationId: "getLakeHealth",
    method: "GET",
    path: "/api/lake/health",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listSyncs",
    method: "GET",
    path: "/api/syncs",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getSync",
    method: "GET",
    path: "/api/syncs/:syncId",
    accessToken: true,
    agentApi: true,
  },
  // Account labels are people's sign-in names: for the dashboard and scripts, not the Agent.
  {
    operationId: "listConnectorAccounts",
    method: "GET",
    path: "/api/connectors/:connectorId/accounts",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listSyncRuns",
    method: "GET",
    path: "/api/sync-runs",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listPipelines",
    method: "GET",
    path: "/api/pipelines",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getPipeline",
    method: "GET",
    path: "/api/pipelines/:pipelineId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listPipelineRuns",
    method: "GET",
    path: "/api/pipeline-runs",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getPipelineRun",
    method: "GET",
    path: "/api/pipeline-runs/:runId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "listModels",
    method: "GET",
    path: "/api/models",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "generateText",
    method: "POST",
    path: "/api/models/language/generations",
    accessToken: true,
    agentApi: true,
    agentEffect: "model",
  },
  {
    operationId: "generateImages",
    method: "POST",
    path: "/api/models/image/generations",
    accessToken: true,
    agentApi: true,
    agentEffect: "model",
  },
  {
    operationId: "startVideoGeneration",
    method: "POST",
    path: "/api/models/video/generations",
    accessToken: true,
    agentApi: true,
    agentEffect: "model",
  },
  {
    operationId: "getVideoGeneration",
    method: "GET",
    path: "/api/models/video/generations/:callId",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "generateSpeech",
    method: "POST",
    path: "/api/models/audio/speech",
    accessToken: true,
    agentApi: true,
    agentEffect: "model",
  },
  {
    operationId: "transcribeAudio",
    method: "POST",
    path: "/api/models/audio/transcriptions",
    accessToken: true,
    agentApi: true,
    agentEffect: "model",
  },
  {
    operationId: "getAiAccountingOverview",
    method: "GET",
    path: "/api/ai/accounting/overview",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAiModelCalls",
    method: "GET",
    path: "/api/ai/model-calls",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getAiModelCallFiles",
    method: "GET",
    path: "/api/ai/model-calls/:callId/files",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "getAiModelCallFileContent",
    method: "GET",
    path: "/api/ai/model-calls/:callId/files/content",
    accessToken: true,
    agentApi: true,
  },
  {
    operationId: "headAiModelCallFileContent",
    method: "HEAD",
    path: "/api/ai/model-calls/:callId/files/content",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAiModelCallGroups",
    method: "GET",
    path: "/api/ai/model-call-groups",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "listAiLimitPolicies",
    method: "GET",
    path: "/api/ai/limits",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getAiLimitStatus",
    method: "GET",
    path: "/api/ai/limits/status",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "getAiLimitSubjectOptions",
    method: "GET",
    path: "/api/ai/limits/subjects",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "createAiLimitPolicy",
    method: "POST",
    path: "/api/ai/limits",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "updateAiLimitPolicy",
    method: "PUT",
    path: "/api/ai/limits/:limitId",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "deleteAiLimitPolicy",
    method: "DELETE",
    path: "/api/ai/limits/:limitId",
    accessToken: true,
    agentApi: false,
  },
  // `sixb branches` and `sixb preview` manage branches as their person, with `sixb login`'s session
  // or a personal access token.
  {
    operationId: "listBranches",
    method: "GET",
    path: "/api/branches",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "deleteBranch",
    method: "DELETE",
    path: "/api/branches",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "signIntoBranch",
    method: "POST",
    path: "/api/branches/sign-in",
    accessToken: true,
    agentApi: false,
  },
  // `sixb dev --branch` runs a branch on its caller's own copy of production: a person's with
  // `sixb login`'s session or a personal access token, a conversation's with its agent's run token.
  // The runtime refuses a service account, and a workflow's agent.
  {
    operationId: "createBranchCopy",
    method: "POST",
    path: "/api/branches/copies",
    accessToken: true,
    agentApi: true,
    agentEffect: "branch",
  },
  {
    operationId: "openBranchCopy",
    method: "POST",
    path: "/api/branches/copies/open",
    accessToken: true,
    agentApi: true,
    agentEffect: "branch",
  },
  {
    operationId: "keepBranchCopyOpen",
    method: "POST",
    path: "/api/branches/copies/keep-open",
    accessToken: true,
    agentApi: true,
    agentEffect: "branch",
  },
  {
    operationId: "closeBranchCopy",
    method: "POST",
    path: "/api/branches/copies/close",
    accessToken: true,
    agentApi: true,
    agentEffect: "branch",
  },
  {
    operationId: "deleteBranchCopy",
    method: "DELETE",
    path: "/api/branches/copies",
    accessToken: true,
    agentApi: false,
  },
  // `sixb deploy --preview` runs a branch where the project's previews run: a person's, or the
  // service account the project's CI deploys with.
  {
    operationId: "createBranchPreview",
    method: "POST",
    path: "/api/branches/previews",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "openBranchPreview",
    method: "POST",
    path: "/api/branches/previews/open",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "reportBranchPreviewDeployed",
    method: "POST",
    path: "/api/branches/previews/deployed",
    accessToken: true,
    agentApi: false,
  },
  {
    operationId: "closeBranchPreview",
    method: "DELETE",
    path: "/api/branches/previews",
    accessToken: true,
    agentApi: false,
  },
  // `sixb use` signs the CLI into a branch as its person, with `sixb login`'s session or a
  // personal access token. The branch's token it gets reaches the branch alone.
  {
    operationId: "signIntoBranchFromCli",
    method: "POST",
    path: "/api/branches/cli-sign-in",
    accessToken: true,
    agentApi: false,
  },
]

/**
 * The table's invariants, enforced at module load. A route open to run tokens must also be a bearer
 * route, or run tokens would reach a surface the access-token boundary does not recognize. One that
 * can change state names what it changes, so a route added later cannot skip the approval gate by
 * accident.
 */
export function assertSixbApiRoutes(routes: readonly SixbApiRoute[]): void {
  for (const route of routes) {
    if (route.agentApi && !route.accessToken) {
      throw new Error(
        `[Sixb] agent API route '${route.method} ${route.path}' must also be an access-token route.`
      )
    }
    if (route.agentApi && route.method !== "GET" && route.agentEffect === undefined) {
      throw new Error(
        `[Sixb] agent API route '${route.method} ${route.path}' must declare its agentEffect.`
      )
    }
  }
}

assertSixbApiRoutes(SIXB_API_ROUTES)
