import { randomUUID } from "node:crypto"
import { assertBranchName, type Branches } from "../../provider-branches"
import type { CreateExecutionInput } from "../executions/types"
import { compareStartedAt } from "../run-listing"
import type { SyncRunRecord } from "../sync-runs"
import type { InMemoryStorage, InMemoryStorageSnapshot } from "."

/**
 * Branches of an in-memory storage: each one a storage of its own, holding a copy of what
 * production held at `create`. They live as long as production's storage does.
 */
export class InMemoryStorageBranches implements Branches<InMemoryStorage> {
  readonly #branches = new Map<string, InMemoryStorage>()
  readonly #copy: () => Promise<InMemoryStorage>

  constructor(copy: () => Promise<InMemoryStorage>) {
    this.#copy = copy
  }

  async create(name: string): Promise<undefined> {
    assertBranchName(name)
    if (this.#branches.has(name)) throw branchExists(name)

    const branch = await this.#copy()

    // Another create of the same name may have finished while this one copied.
    if (this.#branches.has(name)) throw branchExists(name)
    this.#branches.set(name, branch)
  }

  async open(name: string): Promise<InMemoryStorage> {
    assertBranchName(name)
    const branch = this.#branches.get(name)
    if (!branch) throw branchMissing(name)
    return branch
  }

  async list(): Promise<readonly string[]> {
    return [...this.#branches.keys()].sort()
  }

  async drop(name: string): Promise<void> {
    assertBranchName(name)
    this.#branches.delete(name)
  }
}

/**
 * What a branch starts with, from production's snapshot and an empty storage's.
 *
 * It keeps the data: objects, links, edits, telemetry, vectors, unique values, projection state,
 * the shapes the objects fit and the migrations run on them, commits, members (users, their
 * identities, service accounts and group memberships), and the
 * artifacts objects hold, with their versions, restore points, what readers keep in them and what
 * Sixb derived from them. Every other store starts empty on purpose: a branch missing data is
 * visible, a branch holding a session or a credential is not.
 *
 * Run history stays behind, but for the telemetry projections' runs and each sync's last success,
 * which says where the branch's first run reads on (`lastSyncRuns`). Each other commit names the
 * one execution `create` records instead of the one that made it, and so does a migration run
 * production left open, which the branch finishes on its copy.
 *
 * An artifact's comments, the conversations it is shared in and the Agent turns that wrote it stay
 * behind, as conversations and runs do; so do its frame grants, which are credentials.
 *
 * Every store, and every part of a store it copies from, is named here: nothing is spread. A store
 * or a part the snapshot gains does not compile until it is either copied or left empty.
 */
export function branchSnapshot(
  production: InMemoryStorageSnapshot,
  empty: InMemoryStorageSnapshot,
  copyExecutionId: string
): InMemoryStorageSnapshot {
  // A telemetry projection has no source: its runs say which rows it applied. They go whole, with
  // their executions and commits, and the branch finishes one still open on its copy.
  const telemetryRuns = new Map(
    [...production.projectionRuns.rows].filter(([, run]) => run.identity.protocol === "telemetry")
  )
  const telemetryExecutions = new Set([...telemetryRuns.values()].map((run) => run.executionId))

  const commitsById = new Map(
    [...production.ontology.commitsById].map(([id, commit]) => [
      id,
      telemetryExecutions.has(commit.executionId)
        ? commit
        : { ...commit, executionId: copyExecutionId },
    ])
  )

  const migrationRuns = new Map(
    [...production.ontology.migrationRuns].map(([key, run]) => [
      key,
      { ...run, executionId: copyExecutionId },
    ])
  )

  const serviceAccounts = new Map(
    [...production.auth.serviceAccounts].map(([key, account]) => {
      // The session it was created in stays behind.
      const { createdBySessionId: _session, ...kept } = account
      return [key, kept]
    })
  )

  const artifacts = new Map(
    [...production.artifacts.artifacts].map(([key, stored]) => [
      key,
      { ...stored, threads: new Map(), turnWrites: new Map(), comments: [] },
    ])
  )

  return {
    // The data.
    objects: {
      rows: production.objects.rows,
      links: production.objects.links,
      uniqueValues: production.objects.uniqueValues,
      uniqueProperties: production.objects.uniqueProperties,
      artifactHolders: production.objects.artifactHolders,
    },
    timeseries: { pointsByKey: production.timeseries.pointsByKey },
    ontology: {
      vectors: production.ontology.vectors,
      commitsById,
      commitIdByIdempotency: production.ontology.commitIdByIdempotency,
      commitIdByOrigin: production.ontology.commitIdByOrigin,
      sources: production.ontology.sources,
      activeSourceRows: production.ontology.activeSourceRows,
      activeSourceLinkScopes: production.ontology.activeSourceLinkScopes,
      objectOverrides: production.ontology.objectOverrides,
      linkOverrides: production.ontology.linkOverrides,
      linkSlotOverrides: production.ontology.linkSlotOverrides,
      // The shape each type's objects fit: the branch's code is checked against it, as a deploy is.
      typeShapes: production.ontology.typeShapes,
      // Ontology migrations: those each type settled, and the runs, so the branch runs only those
      // production hasn't. A run open in production goes too, and the branch finishes it on its
      // copy: its batches name the copy's execution, as the copied commits do.
      migrationRuns,
      settledMigrations: production.ontology.settledMigrations,
      stagedMigrationValues: production.ontology.stagedMigrationValues,
      // Pending work.
      vectorIndexing: empty.ontology.vectorIndexing,
    },
    projectionRuns: { rows: telemetryRuns },
    executions: new Map(
      [...production.executions].filter(([, execution]) => telemetryExecutions.has(execution.id))
    ),
    auth: {
      users: production.auth.users,
      identities: production.auth.identities,
      serviceAccounts,
      serviceAccountGroupMemberships: production.auth.serviceAccountGroupMemberships,
      groupMemberships: production.auth.groupMemberships,
      // How members signed in, and the ones still signing in.
      sessions: empty.auth.sessions,
      accessTokens: empty.auth.accessTokens,
      invitations: empty.auth.invitations,
      magicLinks: empty.auth.magicLinks,
      oidcAuthorizationAttempts: empty.auth.oidcAuthorizationAttempts,
      deviceAuthorizations: empty.auth.deviceAuthorizations,
    },
    artifacts: {
      artifacts,
      state: production.artifacts.state,
      boardPreviews: production.artifacts.boardPreviews,
      pdfs: production.artifacts.pdfs,
      media: production.artifacts.media,
      videoRenders: production.artifacts.videoRenders,
      // Credentials, and pending work.
      frameGrants: empty.artifacts.frameGrants,
      videoExportAsks: empty.artifacts.videoExportAsks,
    },

    // Run history, conversations, accounting, credentials, pending work and records about
    // production itself.
    agents: empty.agents,
    aiUsage: empty.aiUsage,
    aiCosts: empty.aiCosts,
    aiLimits: empty.aiLimits,
    actionRuns: empty.actionRuns,
    syncRuns: { ...empty.syncRuns, runs: lastSyncRuns(production, copyExecutionId) },
    pipelineRuns: empty.pipelineRuns,
    workflowRuns: empty.workflowRuns,
    webhookRuns: empty.webhookRuns,
    shareGrants: empty.shareGrants,
    shareSessions: empty.shareSessions,
    fileUploadSessions: empty.fileUploadSessions,
    datasetIngest: empty.datasetIngest,
    fileDownloadGrants: empty.fileDownloadGrants,
    hostedBranches: empty.hostedBranches,
    maintenanceHeartbeats: empty.maintenanceHeartbeats,
    lakeRetentionRuns: empty.lakeRetentionRuns,
    events: empty.events,
    jobs: empty.jobs,
    connectorConnections: empty.connectorConnections,
    activity: empty.activity,
  }
}

/**
 * The last run of each sync that succeeded: it holds the checkpoint the sync's next run reads from.
 * Without it, a branch's first run would read its source from the start, and append every row the
 * copy already holds. Each names an execution of the copy's. The runs of connected accounts stay
 * behind with their connections.
 */
function lastSyncRuns(
  production: InMemoryStorageSnapshot,
  copyExecutionId: string
): Map<string, SyncRunRecord> {
  const last = new Map<string, [key: string, run: SyncRunRecord]>()

  for (const [key, run] of production.syncRuns.runs) {
    if (run.status !== "succeeded" || run.connectionId !== undefined) continue

    const sync = JSON.stringify([run.projectId, run.syncId])
    const kept = last.get(sync)
    if (!kept || compareStartedAt(run, kept[1], "desc") < 0) last.set(sync, [key, run])
  }

  return new Map(
    [...last.values()].map(([key, run]) => [
      key,
      { ...run, executionId: `${copyExecutionId}:${run.id}` },
    ])
  )
}

/** The executions the copy records: one in each project with commits, and one for each sync run. */
export function branchCopyExecutions(
  copied: InMemoryStorageSnapshot,
  copyExecutionId: string
): readonly CreateExecutionInput[] {
  const projects = new Set(
    [...copied.ontology.commitsById.values()].map((commit) => commit.projectId)
  )

  return [
    ...[...projects].map((projectId) => branchCopyExecution(projectId, copyExecutionId)),
    ...[...copied.syncRuns.runs.values()].map((run) =>
      branchCopyExecution(run.projectId, run.executionId)
    ),
  ]
}

/**
 * The execution a branch's copied commits name: the kernel operation that loads a branch's data.
 * The executions that made them are run history, which a branch starts without.
 */
function branchCopyExecution(projectId: string, executionId: string): CreateExecutionInput {
  const operation = { type: "storage.createBranch", copyId: executionId } as const
  return {
    id: executionId,
    projectId,
    executor: { type: "kernel", operation },
    source: { type: "http", requestId: executionId },
    correlationId: executionId,
    authorizationRef: { type: "kernel", operation },
    requesterGroupIds: [],
  }
}

export function newCopyExecutionId(): string {
  return `exec_branch_${randomUUID()}`
}

function branchExists(name: string): Error {
  return new Error(
    `[Sixb] Branch '${name}' exists already: open it, or drop it to create it again.`
  )
}

function branchMissing(name: string): Error {
  return new Error(`[Sixb] No branch '${name}' in this storage: create it first.`)
}
