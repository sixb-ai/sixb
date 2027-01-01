import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { StorageMigrator } from "@sixb/core"
import type {
  MigrationHistoryStore,
  MigrationRecord,
  MigrationSet,
  MigrationStep,
  MigrationStepOptions,
} from "@sixb/core/storage"
import {
  defineStorageMigrations,
  describeMigrationHistory,
  runMigrationSet,
  step,
} from "@sixb/core/storage"
import initialSchemaSql from "./migrations/001-initial-schema.sql" with { type: "text" }
import workflowRunOutputSql from "./migrations/002-workflow-run-output.sql" with { type: "text" }
import mergeSyncRunsSql from "./migrations/003-merge-sync-runs.sql" with { type: "text" }
import executionsSql from "./migrations/004-executions.sql" with { type: "text" }
import workflowExecutionsSql from "./migrations/005-workflow-executions.sql" with { type: "text" }
import narrowOntologySourceRootIndexSql from "./migrations/006-narrow-ontology-source-root-index.sql" with { type: "text" }
import splitOverridesSql from "./migrations/007-split-overrides.sql" with { type: "text" }
import actionExecutionsSql from "./migrations/008-action-executions.sql" with { type: "text" }
import agentExecutionsSql from "./migrations/009-agent-executions.sql" with { type: "text" }
import aiUsageAccountingFoundationSql from "./migrations/010-ai-usage-accounting-foundation.sql" with { type: "text" }
import syncFailureRecordSql from "./migrations/011-sync-failure-record.sql" with { type: "text" }
import pipelineFailureRecordSql from "./migrations/012-pipeline-failure-record.sql" with { type: "text" }
import workflowFailureRecordSql from "./migrations/013-workflow-failure-record.sql" with { type: "text" }
import agentFailureRecordSql from "./migrations/014-agent-failure-record.sql" with { type: "text" }
import projectionFailureRecordSql from "./migrations/015-projection-failure-record.sql" with { type: "text" }
import webhookRunFailureRecordSql from "./migrations/016-webhook-run-failure-record.sql" with { type: "text" }
import actionFailureRecordSql from "./migrations/017-action-failure-record.sql" with { type: "text" }
import ontologyOutboxFailureRecordSql from "./migrations/018-ontology-outbox-failure-record.sql" with { type: "text" }
import webhookDeliveryFailureRecordSql from "./migrations/019-webhook-delivery-failure-record.sql" with { type: "text" }
import dropRunUsageProjectionsSql from "./migrations/020-drop-run-usage-projections.sql" with { type: "text" }
import syncPipelineExecutionsSql from "./migrations/021-sync-pipeline-executions.sql" with { type: "text" }
import projectionExecutionsSql from "./migrations/022-projection-executions.sql" with { type: "text" }
import webhookExecutionsSql from "./migrations/023-webhook-executions.sql" with { type: "text" }
import ontologyCommitExecutionsSql from "./migrations/024-ontology-commit-executions.sql" with { type: "text" }
import connectorConnectionsSql from "./migrations/025-connector-connections.sql" with { type: "text" }
import aiCostAccountingSql from "./migrations/026-ai-cost-accounting.sql" with { type: "text" }
import agentContextCheckpointsSql from "./migrations/027-agent-context-checkpoints.sql" with { type: "text" }
import objectOverrideEditTimesSql from "./migrations/028-object-override-edit-times.sql" with { type: "text" }
import modelAccountingSql from "./migrations/029-model-accounting.sql" with { type: "text" }
import aiUsageLimitsSql from "./migrations/030-ai-usage-limits.sql" with { type: "text" }
import subagentRunsSql from "./migrations/031-subagent-runs.sql" with { type: "text" }
import conversationRunSpecSql from "./migrations/032-conversation-run-spec.sql" with { type: "text" }
import retireAgentDefinitionsSql from "./migrations/033-retire-agent-definitions.sql" with { type: "text" }
import deviceAuthorizationsSql from "./migrations/034-device-authorizations.sql" with { type: "text" }
import shareGrantsSql from "./migrations/035-share-grants.sql" with { type: "text" }
import shareSessionsSql from "./migrations/036-share-sessions.sql" with { type: "text" }
import projectionSourceRootsSql from "./migrations/038-projection-source-roots.sql" with { type: "text" }
import outboxPublicationOrderSql from "./migrations/040-outbox-publication-order.sql" with { type: "text" }
import agentThreadWorkspacesSql from "./migrations/041-agent-thread-workspaces.sql" with { type: "text" }
import vectorProfilesSql from "./migrations/042-vector-profiles.sql" with { type: "text" }
import vectorIndexingSql from "./migrations/043-vector-indexing.sql" with { type: "text" }
import vectorBatchingSql from "./migrations/044-vector-batching.sql" with { type: "text" }
import agentThreadSandboxStateSql from "./migrations/045-agent-thread-sandbox-state.sql" with { type: "text" }
import workflowInterventionPrincipalsSql from "./migrations/046-workflow-intervention-principals.sql" with { type: "text" }
import ontologyCommitAttributionSql from "./migrations/047-ontology-commit-attribution.sql" with { type: "text" }
import nativeSessionsSql from "./migrations/049-native-sessions.sql" with { type: "text" }
import directoryGroupMembershipsSql from "./migrations/050-directory-group-memberships.sql" with { type: "text" }
import projectionRunSupersessionSql from "./migrations/051-projection-run-supersession.sql" with { type: "text" }
import compactSourceStorageSql from "./migrations/052-compact-source-storage.sql" with { type: "text" }
import replacementPlansSql from "./migrations/053-replacement-plans.sql" with { type: "text" }
import slimOntologyOutboxSql from "./migrations/054-slim-ontology-outbox.sql" with { type: "text" }
import commitTouchesSql from "./migrations/055-commit-touches.sql" with { type: "text" }
import audioTranscriptionSql from "./migrations/056-audio-transcription.sql" with { type: "text" }
import rerankingModelKindSql from "./migrations/057-reranking-model-kind.sql" with { type: "text" }

const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sixb_migrations (
    adapter_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    id TEXT NOT NULL,
    checksum TEXT,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    PRIMARY KEY (adapter_id, version)
  );
`

export const SQLITE_STORAGE_ADAPTER_ID = "SixbSqliteStorage"
export const SQLITE_STORAGE_FILE = "storage.sqlite"

export const sqliteStorageMigrations = defineStorageMigrations({
  adapterId: SQLITE_STORAGE_ADAPTER_ID,
  steps: [
    sqliteSql("001-initial-schema", initialSchemaSql),
    sqliteSql("002-workflow-run-output", workflowRunOutputSql),
    sqliteSql("003-merge-sync-runs", mergeSyncRunsSql),
    sqliteSql("004-executions", executionsSql),
    sqliteSql("005-workflow-executions", workflowExecutionsSql),
    sqliteSql("006-narrow-ontology-source-root-index", narrowOntologySourceRootIndexSql),
    sqliteSql("007-split-overrides", splitOverridesSql),
    sqliteSql("008-action-executions", actionExecutionsSql),
    sqliteSql("009-agent-executions", agentExecutionsSql),
    sqliteSql("010-ai-usage-accounting-foundation", aiUsageAccountingFoundationSql),
    sqliteSql("011-sync-failure-record", syncFailureRecordSql),
    sqliteSql("012-pipeline-failure-record", pipelineFailureRecordSql),
    sqliteSql("013-workflow-failure-record", workflowFailureRecordSql),
    sqliteSql("014-agent-failure-record", agentFailureRecordSql),
    sqliteSql("015-projection-failure-record", projectionFailureRecordSql),
    sqliteSql("016-webhook-run-failure-record", webhookRunFailureRecordSql),
    sqliteSql("017-action-failure-record", actionFailureRecordSql),
    sqliteSql("018-ontology-outbox-failure-record", ontologyOutboxFailureRecordSql),
    sqliteSql("019-webhook-delivery-failure-record", webhookDeliveryFailureRecordSql),
    sqliteSql("020-drop-run-usage-projections", dropRunUsageProjectionsSql),
    sqliteSql("021-sync-pipeline-executions", syncPipelineExecutionsSql),
    sqliteStep(
      "022-projection-executions",
      (db) => {
        if (db.query("SELECT 1 FROM projection_runs LIMIT 1").get()) {
          throw new Error(
            "[SixbSqliteStorage] Projection execution migration cannot preserve legacy runs with unknown authority."
          )
        }
        db.run(projectionExecutionsSql)
      },
      { checksum: checksum(projectionExecutionsSql) }
    ),
    sqliteStep(
      "023-webhook-executions",
      (db) => {
        const hasRuns = db.query("SELECT 1 FROM webhook_runs LIMIT 1").get()
        const hasDeliveries = db.query("SELECT 1 FROM webhook_deliveries LIMIT 1").get()
        if (hasRuns || hasDeliveries) {
          throw new Error(
            "[SixbSqliteStorage] Webhook execution migration cannot preserve legacy runs or deliveries with unknown authority."
          )
        }
        db.run(webhookExecutionsSql)
      },
      { checksum: checksum(webhookExecutionsSql) }
    ),
    sqliteStep(
      "024-ontology-commit-executions",
      (db) => {
        if (db.query("SELECT 1 FROM ontology_commits LIMIT 1").get()) {
          throw new Error(
            "[SixbSqliteStorage] Ontology commit execution migration cannot preserve commits with unknown authority."
          )
        }
        db.run(ontologyCommitExecutionsSql)
      },
      { checksum: checksum(ontologyCommitExecutionsSql) }
    ),
    sqliteSql("025-connector-connections", connectorConnectionsSql),
    sqliteSql("026-ai-cost-accounting", aiCostAccountingSql),
    sqliteSql("027-agent-context-checkpoints", agentContextCheckpointsSql),
    sqliteSql("028-object-override-edit-times", objectOverrideEditTimesSql),
    sqliteSql("029-model-accounting", modelAccountingSql),
    sqliteSql("030-ai-usage-limits", aiUsageLimitsSql),
    sqliteSql("031-subagent-runs", subagentRunsSql),
    sqliteSql("032-conversation-run-spec", conversationRunSpecSql),
    sqliteSql("033-retire-agent-definitions", retireAgentDefinitionsSql),
    sqliteSql("034-device-authorizations", deviceAuthorizationsSql),
    sqliteSql("035-share-grants", shareGrantsSql),
    sqliteSql("036-share-sessions", shareSessionsSql),
    sqliteSql("037-execution-requester-groups", executionRequesterGroupsSql),
    sqliteSql("038-projection-source-roots", projectionSourceRootsSql),
    sqliteSql("039-connector-optional-pkce", connectorOptionalPkceSql),
    sqliteSql("040-outbox-publication-order", outboxPublicationOrderSql),
    sqliteSql("041-agent-thread-workspaces", agentThreadWorkspacesSql),
    sqliteSql("042-vector-profiles", vectorProfilesSql),
    sqliteSql("043-vector-indexing", vectorIndexingSql),
    sqliteSql("044-vector-batching", vectorBatchingSql),
    sqliteSql("045-agent-thread-sandbox-state", agentThreadSandboxStateSql),
    sqliteSql("046-workflow-intervention-principals", workflowInterventionPrincipalsSql),
    sqliteSql("047-ontology-commit-attribution", ontologyCommitAttributionSql),
    sqliteSql("048-file-upload-sessions", fileUploadSessionsSql),
    sqliteSql("049-native-sessions", nativeSessionsSql),
    sqliteSql("050-directory-group-memberships", directoryGroupMembershipsSql),
    sqliteSql("051-projection-run-supersession", projectionRunSupersessionSql),
    sqliteStep(
      "052-compact-source-storage",
      (db) => {
        // SQLite has no procedural block to check the copy in SQL: count around it instead.
        const before = sourceStorageCounts(db)
        db.run(compactSourceStorageSql)
        const after = sourceStorageCounts(db)
        if (
          after.versions !== before.versions ||
          after.roots !== before.roots ||
          after.rows !== before.rows
        ) {
          throw new Error(
            "[SixbSqliteStorage] Source versions, roots or rows were lost while compacting source storage."
          )
        }
      },
      { checksum: checksum(compactSourceStorageSql) }
    ),
    sqliteSql("053-replacement-plans", replacementPlansSql),
    sqliteStep(
      "054-slim-ontology-outbox",
      (db) => {
        // SQLite has no procedural block to refuse the conversion in SQL: check before it.
        const mismatched = unrebuildableOutboxEvents(db)
        if (mismatched > 0) {
          throw new Error(
            `[SixbSqliteStorage] ${mismatched} outbox events would not rebuild from their commit.`
          )
        }
        db.run(slimOntologyOutboxSql)
      },
      { checksum: checksum(slimOntologyOutboxSql) }
    ),
    sqliteSql("055-commit-touches", commitTouchesSql),
    sqliteSql("056-audio-transcription", audioTranscriptionSql),
    sqliteSql("057-reranking-model-kind", rerankingModelKindSql),
    sqliteSql("058-file-download-grants", fileDownloadGrantsSql),
    sqliteSql("059-drained-source-versions", drainedSourceVersionsSql),
    sqliteSql("060-terminal-action-runs", terminalActionRunsSql),
    sqliteSql("061-drop-auth-audience", dropAuthAudienceSql),
    sqliteSql("062-artifacts", artifactsSql),
    sqliteSql("063-drop-output-diagnostics", dropOutputDiagnosticsSql),
    sqliteSql("064-activity", activitySql),
    sqliteSql("065-activity-timeline", activityTimelineSql),
    sqliteSql("066-activity-interactions", activityInteractionsSql),
    sqliteSql("067-artifact-kinds", artifactKindsSql),
    sqliteSql("068-artifact-state", artifactStateSql),
    sqliteSql("069-agent-thread-participants", agentThreadParticipantsSql),
    sqliteSql("070-forked-context-checkpoints", forkedContextCheckpointsSql),
    sqliteSql("071-unique-values", uniqueValuesSql),
    sqliteSql("072-generated-media-usage", generatedMediaUsageSql),
    sqliteSql("073-model-call-files", modelCallFilesSql),
    sqliteSql("074-agent-memory", agentMemorySql),
    sqliteSql("075-artifact-threads", artifactThreadsSql),
    sqliteSql("076-agent-approvals", agentApprovalsSql),
    sqliteSql("077-agent-approval-resume", agentApprovalResumeSql),
    sqliteStep(
      "078-subagent-threads",
      (db) => {
        // The rebuild drops the old tables, so count around it: a row the copy missed is lost.
        const before = subagentThreadCounts(db)
        db.run(subagentThreadsSql)
        const after = subagentThreadCounts(db)
        if (
          after.runs !== before.runs ||
          after.threads !== before.threads + before.threadless ||
          after.messages !== before.messages + before.threadless ||
          after.threadless !== 0
        ) {
          throw new Error(
            "[SixbSqliteStorage] Agent runs, threads or messages were lost while giving sub-agents their threads."
          )
        }
      },
      { checksum: checksum(subagentThreadsSql) }
    ),
    sqliteSql("079-subagent-questions", subagentQuestionsSql),
    sqliteSql("080-agent-run-cancel-requests", agentRunCancelRequestsSql),
    sqliteSql("081-agent-thread-runs-on", agentThreadRunsOnSql),
    sqliteSql("082-agent-token-rates", agentTokenRatesSql),
    sqliteSql("083-agent-computer-sessions", agentComputerSessionsSql),
    sqliteSql("084-agent-computer-background-commands", agentComputerBackgroundCommandsSql),
    sqliteSql("085-web-search-model-kind", webSearchModelKindSql),
    sqliteSql("086-maintenance-heartbeats", maintenanceHeartbeatsSql),
    sqliteSql("087-lake-retention-runs", lakeRetentionRunsSql),
    sqliteSql("088-dataset-ingest-inbox", datasetIngestInboxSql),
    sqliteSql("089-run-recovery", runRecoverySql),
    sqliteSql("090-webhook-and-projection-leases", webhookAndProjectionLeasesSql),
    sqliteSql("091-artifact-board-previews", artifactBoardPreviewsSql),
    sqliteSql("092-artifact-open-versions", artifactOpenVersionsSql),
    sqliteSql("093-artifact-documents", artifactDocumentsSql),
    sqliteSql("094-artifact-frame-files", artifactFrameFilesSql),
    sqliteSql("095-artifact-comments", artifactCommentsSql),
    sqliteSql("096-object-artifact-refs", objectArtifactRefsSql),
    sqliteSql("097-shared-link-guests", sharedLinkGuestsSql),
    sqliteSql("098-connector-connection-owners", connectorConnectionOwnersSql),
    sqliteSql("099-user-suspension-source", userSuspensionSourceSql),
    sqliteSql("100-script-executions", scriptExecutionsSql),
    sqliteSql("101-artifact-pdfs", artifactPdfsSql),
    sqliteSql("102-guest-comment-links", guestCommentLinksSql),
    sqliteSql("103-agent-thread-inbox", agentThreadInboxSql),
    sqliteSql("104-agent-inbox-edits", agentInboxEditsSql),
    sqliteSql("105-agent-thread-reads", agentThreadReadsSql),
    sqliteSql("106-sync-run-connections", syncRunConnectionsSql),
    sqliteSql("107-video-artifacts", videoArtifactsSql),
    sqliteSql("108-artifact-media", artifactMediaSql),
    sqliteSql("109-artifact-video-renders", artifactVideoRendersSql),
    sqliteSql("110-video-generation", videoGenerationSql),
    sqliteSql("111-artifact-video-export-asks", artifactVideoExportAsksSql),
    sqliteSql("112-agent-message-artifact-context", agentMessageArtifactContextSql),
    sqliteSql("113-agent-turn-vectors", agentTurnVectorsSql),
    sqliteSql("114-branch-copy-executions", branchCopyExecutionsSql),
    sqliteSql("115-skipped-action-effects", skippedActionEffectsSql),
    sqliteSql("116-ontology-type-shapes", ontologyTypeShapesSql),
    sqliteSql("117-ontology-migrate-executions", ontologyMigrateExecutionsSql),
    sqliteSql("118-ontology-migration-runs", ontologyMigrationRunsSql),
    sqliteSql("119-ontology-migration-staged-values", ontologyMigrationStagedValuesSql),
    sqliteSql("120-drop-rule-states", dropRuleStatesSql),
    sqliteSql("121-drop-workflow-interventions", dropWorkflowInterventionsSql),
    sqliteSql("122-artifact-access", artifactAccessSql),
    sqliteSql("123-artifact-links", artifactLinksSql),
    sqliteSql("124-workflow-run-waits", workflowRunWaitsSql),
    sqliteSql("125-workflow-definitions", workflowDefinitionsSql),
    sqliteSql("126-workflow-node-attempts", workflowNodeAttemptsSql),
    sqliteSql("127-workflow-concurrency-keys", workflowConcurrencyKeysSql),
    sqliteSql("128-workflow-node-conditions", workflowNodeConditionsSql),
    sqliteSql("129-workflow-children", workflowChildrenSql),
    sqliteSql("130-workflow-run-retries", workflowRunRetriesSql),
    sqliteSql("131-sync-pipeline-run-joins", syncPipelineRunJoinsSql),
    sqliteSql("132-run-claims", runClaimsSql),
    sqliteSql("133-jobs", jobsSql),
    sqliteSql("134-simulated-action-writebacks", simulatedActionWritebacksSql),
    sqliteSql("135-action-run-simulations", actionRunSimulationsSql),
    sqliteSql("136-workflow-run-simulations", workflowRunSimulationsSql),
    sqliteSql("137-projection-runs-one-at-a-time", projectionRunsOneAtATimeSql),
    sqliteSql("138-source-assertion-revisions", sourceAssertionRevisionsSql),
    sqliteSql("139-source-root-hashes", sourceRootHashesSql),
    sqliteSql("140-pipeline-runs-one-at-a-time", pipelineRunsOneAtATimeSql),
    sqliteSql("141-one-row-per-source", oneRowPerSourceSql),
    sqliteSql("142-projection-chunk-commits", projectionChunkCommitsSql),
    sqliteSql("143-event-log", eventLogSql),
    sqliteSql("144-event-log-upgrade", eventLogUpgradeSql),
    sqliteSql("145-run-logs", runLogsSql),
    sqliteSql("146-artifact-comment-edits", artifactCommentEditsSql),
    sqliteSql("147-agent-run-uploads", agentRunUploadsSql),
    sqliteSql("148-artifact-history", artifactHistorySql),
    sqliteSql("149-pipeline-step-commits", pipelineStepCommitsSql),
    sqliteSql("150-agent-run-work", agentRunWorkSql),
    sqliteSql("151-pending-users", pendingUsersSql),
  ],
})

export function sqliteStoragePath(basePath: string): string {
  return `${basePath}/${SQLITE_STORAGE_FILE}`
}

export function sqliteSql(id: string, sqlText: string): MigrationStep<Database> {
  return sqliteStep(
    id,
    (db) => {
      db.run(sqlText)
    },
    { checksum: checksum(sqlText) }
  )
}

export function sqliteStep(
  id: string,
  up: (db: Database) => void | Promise<void>,
  options: MigrationStepOptions = {}
): MigrationStep<Database> {
  return step<Database>(id, up, options)
}

// Replaying every migration costs a few hundred milliseconds, and in-memory databases are made
// often (each test's storage, for one). The schema is built once per process and each new database
// starts as a copy of it.
let freshSchema: Uint8Array | undefined

/** A new in-memory database holding the current schema, as replaying every migration leaves it. */
export function freshSqliteDatabase(): Database {
  if (!freshSchema) {
    const template = new Database(":memory:")
    try {
      template.run("PRAGMA foreign_keys = ON")
      installFreshSqliteSchema(template)
      freshSchema = template.serialize()
    } finally {
      template.close()
    }
  }
  return Database.deserialize(freshSchema)
}

function installFreshSqliteSchema(db: Database): void {
  for (const migration of sqliteStorageMigrations.steps) {
    const installed = migration.up(db)
    if (installed instanceof Promise) {
      throw new Error(
        `[${sqliteStorageMigrations.adapterId}] Fresh SQLite schema installation must be synchronous`
      )
    }
  }
}

export function createSqliteStorageMigrators(basePath: string): readonly StorageMigrator[] {
  return [
    createSqliteMigrator({
      path: sqliteStoragePath(basePath),
      migrations: sqliteStorageMigrations,
    }),
  ]
}

export function createSqliteMigrator(params: {
  readonly path: string
  readonly migrations: MigrationSet<Database>
}): StorageMigrator {
  return {
    adapterId: params.migrations.adapterId,
    latestVersion: params.migrations.latestVersion,
    async status() {
      return describeMigrationHistory({
        migrations: params.migrations,
        rows: await readSqliteHistory(params.path, params.migrations.adapterId),
      })
    },
    async migrate() {
      return withSqliteDatabase(params.path, (db) =>
        runMigrationSet({
          context: db,
          migrations: params.migrations,
          state: sqliteMigrationHistoryStore(db),
        })
      )
    },
  }
}

export async function migrateSqliteStorage(basePath: string): Promise<void> {
  mkdirSync(basePath, { recursive: true })

  for (const migrator of createSqliteStorageMigrators(basePath)) {
    await migrator.migrate()
  }
}

function sqliteMigrationHistoryStore(db: Database): MigrationHistoryStore {
  return {
    ensure() {
      db.run(MIGRATIONS_TABLE_SQL)
    },
    readHistory(adapterId) {
      return db
        .query("SELECT * FROM sixb_migrations WHERE adapter_id = ? ORDER BY version")
        .all(adapterId)
        .map(rowToMigrationRecord)
    },
    markStarted(adapterId, migration, at) {
      db.query(
        `
        INSERT INTO sixb_migrations (
          adapter_id, version, id, checksum, status, started_at, finished_at
        ) VALUES (?, ?, ?, ?, 'started', ?, NULL)
        ON CONFLICT(adapter_id, version) DO UPDATE SET
          id = excluded.id,
          checksum = excluded.checksum,
          status = excluded.status,
          started_at = excluded.started_at,
          finished_at = NULL
      `
      ).run(adapterId, migration.version, migration.id, migration.checksum ?? null, at)
    },
    markApplied(adapterId, migration, at) {
      db.query(
        `
        UPDATE sixb_migrations
        SET status = 'applied', finished_at = ?
        WHERE adapter_id = ? AND version = ?
      `
      ).run(at, adapterId, migration.version)
    },
    async transaction(run) {
      // SQLite cannot rebuild a referenced parent table while foreign-key enforcement is active,
      // even when the replacement satisfies every deferred reference. Migrations therefore run
      // with enforcement paused, validate the complete schema before commit, then restore it.
      db.run("PRAGMA foreign_keys = OFF")
      db.run("BEGIN")

      try {
        const result = await run()
        const violations = db.query("PRAGMA foreign_key_check").all()
        if (violations.length > 0) {
          throw new Error(
            `[${SQLITE_STORAGE_ADAPTER_ID}] Migration produced ${violations.length} foreign-key violation(s).`
          )
        }
        db.run("COMMIT")
        return result
      } catch (error) {
        rollbackQuietly(db)
        throw error
      } finally {
        db.run("PRAGMA foreign_keys = ON")
      }
    },
  }
}

function rowToMigrationRecord(row: unknown): MigrationRecord {
  const migration = row as {
    adapter_id: string
    version: number
    id: string
    checksum: string | null
    status: "started" | "applied"
    started_at: string
    finished_at: string | null
  }

  return {
    adapterId: migration.adapter_id,
    version: migration.version,
    id: migration.id,
    checksum: migration.checksum ?? undefined,
    status: migration.status,
    startedAt: migration.started_at,
    finishedAt: migration.finished_at ?? undefined,
  }
}

function sourceStorageCounts(db: Database): {
  readonly versions: number
  readonly roots: number
  readonly rows: number
} {
  return db
    .query(
      `SELECT (SELECT count(*) FROM ontology_sources) AS versions,
      (SELECT count(*) FROM ontology_source_roots) AS roots,
      (SELECT count(*) FROM ontology_source_rows) AS rows`
    )
    .get() as { readonly versions: number; readonly roots: number; readonly rows: number }
}

function subagentThreadCounts(db: Database): {
  readonly runs: number
  readonly threads: number
  readonly messages: number
  /** Child runs without a thread. */
  readonly threadless: number
} {
  return db
    .query(
      `SELECT (SELECT count(*) FROM agent_runs) AS runs,
      (SELECT count(*) FROM agent_threads) AS threads,
      (SELECT count(*) FROM agent_messages) AS messages,
      (SELECT count(*) FROM agent_runs WHERE kind = 'subagent' AND thread_id IS NULL) AS threadless`
    )
    .get() as {
    readonly runs: number
    readonly threads: number
    readonly messages: number
    readonly threadless: number
  }
}

/**
 * Stored events that would not rebuild exactly from their commit and execution. Who asked and what
 * wrote are derived from the execution exactly as 047 derived the commit's copies; both sides were
 * written as canonical JSON, so equal JSON compares as equal text.
 */
function unrebuildableOutboxEvents(db: Database): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS mismatched
       FROM ontology_outbox AS outbox
       LEFT JOIN ontology_commits AS commits
         ON commits.project_id = outbox.project_id AND commits.id = outbox.commit_id
       LEFT JOIN executions
         ON executions.project_id = commits.project_id AND executions.id = commits.execution_id
       WHERE executions.id IS NULL
         OR outbox.envelope ->> '$.id' IS NOT outbox.id
         OR outbox.envelope ->> '$.commitOrdinal' IS NOT outbox.commit_ordinal
         OR outbox.envelope ->> '$.commitId' IS NOT commits.id
         OR outbox.envelope ->> '$.projectId' IS NOT commits.project_id
         OR outbox.envelope ->> '$.schemaVersion' IS NOT 1
         OR outbox.envelope ->> '$.occurredAt' IS NOT commits.committed_at
         OR outbox.envelope -> '$.origin' IS NOT json(commits.origin)
         OR outbox.envelope ->> '$.correlationId' IS NOT executions.correlation_id
         OR outbox.envelope -> '$.requestedBy' IS NOT CASE
           WHEN executions.requested_by_user_id IS NOT NULL
             THEN json_object('id', executions.requested_by_user_id, 'type', 'user')
           WHEN executions.requested_by_service_account_id IS NOT NULL
             THEN json_object('id', executions.requested_by_service_account_id, 'type', 'serviceAccount')
         END
         OR outbox.envelope -> '$.executor' IS NOT CASE executions.executor_kind
           WHEN 'request' THEN json_object('requestId', executions.executor_id, 'type', 'request')
           WHEN 'agent' THEN json_object('runId', executions.executor_id, 'type', 'agent')
           WHEN 'kernel' THEN json_object(
             'operation',
             CASE executions.authority_kernel_operation
               WHEN 'ontology.recover'
                 THEN json_object('recoveryId', executions.executor_id, 'type', 'ontology.recover')
               ELSE json_object('indexingId', executions.executor_id, 'type', 'ontology.indexVectors')
             END,
             'type', 'kernel'
           )
           ELSE json_object(
             'id', executions.authority_primitive_id,
             'kind', executions.executor_kind,
             'runId', executions.executor_id,
             'type', 'primitive'
           )
         END
         OR outbox.envelope ->> '$.topic' IS NOT CASE substr(outbox.envelope ->> '$.type', 1, 4)
           WHEN 'obje' THEN 'objects'
           WHEN 'link' THEN 'links'
           WHEN 'tele' THEN 'telemetry'
         END
         OR outbox.envelope ->> '$.partitionKey' IS NOT CASE outbox.envelope ->> '$.topic'
           WHEN 'objects' THEN (outbox.envelope ->> '$.payload.objectTypeId') || ':' ||
             (outbox.envelope ->> '$.payload.primaryId')
           WHEN 'links' THEN (outbox.envelope ->> '$.payload.sourceTypeId') || ':' ||
             (outbox.envelope ->> '$.payload.sourceId') || ':' ||
             (outbox.envelope ->> '$.payload.linkId')
           WHEN 'telemetry' THEN (outbox.envelope ->> '$.payload.objectTypeId') || ':' ||
             (outbox.envelope ->> '$.payload.objectId') || ':' ||
             (outbox.envelope ->> '$.payload.propertyId')
         END
         OR (
           outbox.envelope ->> '$.type' IN ('object.created', 'link.created')
           AND (
             (SELECT COUNT(*) FROM json_each(outbox.envelope, '$.payload.propertyChanges'))
               IS NOT (SELECT COUNT(*) FROM json_each(outbox.envelope, '$.payload.properties'))
             OR EXISTS (
               SELECT 1
               FROM json_each(outbox.envelope, '$.payload.propertyChanges') AS change
               LEFT JOIN json_each(outbox.envelope, '$.payload.properties') AS property
                 ON property.key = change.key
               WHERE property.key IS NULL
                 OR change.value ->> '$.operation' IS NOT 'created'
                 OR json_type(change.value, '$.after') IS NOT property.type
                 OR change.value ->> '$.after' IS NOT property.value
                 OR (SELECT COUNT(*) FROM json_each(change.value)) IS NOT 2
             )
           )
         )`
    )
    .get() as { readonly mismatched: number }
  return row.mismatched
}

function checksum(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/**
 * Reads migration history without creating anything. `null` means there is no history
 * to read, which is a state and not a failure.
 *
 * `new Database(path)` creates the file, and `withSqliteDatabase` additionally mkdirs
 * its parent — fine on the way to a migration, wrong for a probe. So: `existsSync`
 * first, then open `readonly` so even a mistake below cannot write. `:memory:` is
 * always empty on a fresh connection, so there is nothing to report.
 */
async function readSqliteHistory(
  path: string,
  adapterId: string
): Promise<readonly MigrationRecord[] | null> {
  if (path === ":memory:" || !existsSync(path)) {
    return null
  }

  const db = new Database(path, { readonly: true })
  try {
    const table = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sixb_migrations'")
      .get()
    if (!table) {
      return null
    }

    return db
      .query("SELECT * FROM sixb_migrations WHERE adapter_id = ? ORDER BY version")
      .all(adapterId)
      .map(rowToMigrationRecord)
  } finally {
    db.close()
  }
}

async function withSqliteDatabase<T>(path: string, run: (db: Database) => Promise<T>): Promise<T> {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)

  try {
    return await run(db)
  } finally {
    db.close()
  }
}

function rollbackQuietly(db: Database): void {
  try {
    db.run("ROLLBACK")
  } catch {
    // Ignore rollback errors so the original migration failure is preserved.
  }
}

import executionRequesterGroupsSql from "./migrations/037-execution-requester-groups.sql" with { type: "text" }

import connectorOptionalPkceSql from "./migrations/039-connector-optional-pkce.sql" with { type: "text" }
import fileUploadSessionsSql from "./migrations/048-file-upload-sessions.sql" with { type: "text" }
import fileDownloadGrantsSql from "./migrations/058-file-download-grants.sql" with { type: "text" }
import drainedSourceVersionsSql from "./migrations/059-drained-source-versions.sql" with { type: "text" }
import terminalActionRunsSql from "./migrations/060-terminal-action-runs.sql" with { type: "text" }
import dropAuthAudienceSql from "./migrations/061-drop-auth-audience.sql" with { type: "text" }
import artifactsSql from "./migrations/062-artifacts.sql" with { type: "text" }
import dropOutputDiagnosticsSql from "./migrations/063-drop-output-diagnostics.sql" with { type: "text" }
import activitySql from "./migrations/064-activity.sql" with { type: "text" }
import activityTimelineSql from "./migrations/065-activity-timeline.sql" with { type: "text" }
import activityInteractionsSql from "./migrations/066-activity-interactions.sql" with { type: "text" }
import artifactKindsSql from "./migrations/067-artifact-kinds.sql" with { type: "text" }
import artifactStateSql from "./migrations/068-artifact-state.sql" with { type: "text" }
import agentThreadParticipantsSql from "./migrations/069-agent-thread-participants.sql" with { type: "text" }
import forkedContextCheckpointsSql from "./migrations/070-forked-context-checkpoints.sql" with { type: "text" }
import uniqueValuesSql from "./migrations/071-unique-values.sql" with { type: "text" }
import generatedMediaUsageSql from "./migrations/072-generated-media-usage.sql" with { type: "text" }
import modelCallFilesSql from "./migrations/073-model-call-files.sql" with { type: "text" }
import agentMemorySql from "./migrations/074-agent-memory.sql" with { type: "text" }
import artifactThreadsSql from "./migrations/075-artifact-threads.sql" with { type: "text" }
import agentApprovalsSql from "./migrations/076-agent-approvals.sql" with { type: "text" }
import agentApprovalResumeSql from "./migrations/077-agent-approval-resume.sql" with { type: "text" }
import subagentThreadsSql from "./migrations/078-subagent-threads.sql" with { type: "text" }
import subagentQuestionsSql from "./migrations/079-subagent-questions.sql" with { type: "text" }
import agentRunCancelRequestsSql from "./migrations/080-agent-run-cancel-requests.sql" with { type: "text" }
import agentThreadRunsOnSql from "./migrations/081-agent-thread-runs-on.sql" with { type: "text" }
import agentTokenRatesSql from "./migrations/082-agent-token-rates.sql" with { type: "text" }
import agentComputerSessionsSql from "./migrations/083-agent-computer-sessions.sql" with { type: "text" }
import agentComputerBackgroundCommandsSql from "./migrations/084-agent-computer-background-commands.sql" with { type: "text" }
import webSearchModelKindSql from "./migrations/085-web-search-model-kind.sql" with { type: "text" }
import maintenanceHeartbeatsSql from "./migrations/086-maintenance-heartbeats.sql" with { type: "text" }
import lakeRetentionRunsSql from "./migrations/087-lake-retention-runs.sql" with { type: "text" }
import datasetIngestInboxSql from "./migrations/088-dataset-ingest-inbox.sql" with { type: "text" }
import runRecoverySql from "./migrations/089-run-recovery.sql" with { type: "text" }
import webhookAndProjectionLeasesSql from "./migrations/090-webhook-and-projection-leases.sql" with { type: "text" }
import artifactBoardPreviewsSql from "./migrations/091-artifact-board-previews.sql" with { type: "text" }
import artifactOpenVersionsSql from "./migrations/092-artifact-open-versions.sql" with { type: "text" }
import artifactDocumentsSql from "./migrations/093-artifact-documents.sql" with { type: "text" }
import artifactFrameFilesSql from "./migrations/094-artifact-frame-files.sql" with { type: "text" }
import artifactCommentsSql from "./migrations/095-artifact-comments.sql" with { type: "text" }
import objectArtifactRefsSql from "./migrations/096-object-artifact-refs.sql" with { type: "text" }
import sharedLinkGuestsSql from "./migrations/097-shared-link-guests.sql" with { type: "text" }
import connectorConnectionOwnersSql from "./migrations/098-connector-connection-owners.sql" with { type: "text" }
import userSuspensionSourceSql from "./migrations/099-user-suspension-source.sql" with { type: "text" }
import scriptExecutionsSql from "./migrations/100-script-executions.sql" with { type: "text" }
import artifactPdfsSql from "./migrations/101-artifact-pdfs.sql" with { type: "text" }
import guestCommentLinksSql from "./migrations/102-guest-comment-links.sql" with { type: "text" }
import agentThreadInboxSql from "./migrations/103-agent-thread-inbox.sql" with { type: "text" }
import agentInboxEditsSql from "./migrations/104-agent-inbox-edits.sql" with { type: "text" }
import agentThreadReadsSql from "./migrations/105-agent-thread-reads.sql" with { type: "text" }
import syncRunConnectionsSql from "./migrations/106-sync-run-connections.sql" with { type: "text" }
import videoArtifactsSql from "./migrations/107-video-artifacts.sql" with { type: "text" }
import artifactMediaSql from "./migrations/108-artifact-media.sql" with { type: "text" }
import artifactVideoRendersSql from "./migrations/109-artifact-video-renders.sql" with { type: "text" }
import videoGenerationSql from "./migrations/110-video-generation.sql" with { type: "text" }
import artifactVideoExportAsksSql from "./migrations/111-artifact-video-export-asks.sql" with { type: "text" }
import agentMessageArtifactContextSql from "./migrations/112-agent-message-artifact-context.sql" with { type: "text" }
import agentTurnVectorsSql from "./migrations/113-agent-turn-vectors.sql" with { type: "text" }
import branchCopyExecutionsSql from "./migrations/114-branch-copy-executions.sql" with { type: "text" }
import skippedActionEffectsSql from "./migrations/115-skipped-action-effects.sql" with { type: "text" }
import ontologyTypeShapesSql from "./migrations/116-ontology-type-shapes.sql" with { type: "text" }
import ontologyMigrateExecutionsSql from "./migrations/117-ontology-migrate-executions.sql" with { type: "text" }
import ontologyMigrationRunsSql from "./migrations/118-ontology-migration-runs.sql" with { type: "text" }
import ontologyMigrationStagedValuesSql from "./migrations/119-ontology-migration-staged-values.sql" with { type: "text" }
import dropRuleStatesSql from "./migrations/120-drop-rule-states.sql" with { type: "text" }
import dropWorkflowInterventionsSql from "./migrations/121-drop-workflow-interventions.sql" with { type: "text" }
import artifactAccessSql from "./migrations/122-artifact-access.sql" with { type: "text" }
import artifactLinksSql from "./migrations/123-artifact-links.sql" with { type: "text" }
import workflowRunWaitsSql from "./migrations/124-workflow-run-waits.sql" with { type: "text" }
import workflowDefinitionsSql from "./migrations/125-workflow-definitions.sql" with { type: "text" }
import workflowNodeAttemptsSql from "./migrations/126-workflow-node-attempts.sql" with { type: "text" }
import workflowConcurrencyKeysSql from "./migrations/127-workflow-concurrency-keys.sql" with { type: "text" }
import workflowNodeConditionsSql from "./migrations/128-workflow-node-conditions.sql" with { type: "text" }
import workflowChildrenSql from "./migrations/129-workflow-children.sql" with { type: "text" }
import workflowRunRetriesSql from "./migrations/130-workflow-run-retries.sql" with { type: "text" }
import syncPipelineRunJoinsSql from "./migrations/131-sync-pipeline-run-joins.sql" with { type: "text" }
import runClaimsSql from "./migrations/132-run-claims.sql" with { type: "text" }
import jobsSql from "./migrations/133-jobs.sql" with { type: "text" }
import simulatedActionWritebacksSql from "./migrations/134-simulated-action-writebacks.sql" with { type: "text" }
import actionRunSimulationsSql from "./migrations/135-action-run-simulations.sql" with { type: "text" }
import workflowRunSimulationsSql from "./migrations/136-workflow-run-simulations.sql" with { type: "text" }
import projectionRunsOneAtATimeSql from "./migrations/137-projection-runs-one-at-a-time.sql" with { type: "text" }
import sourceAssertionRevisionsSql from "./migrations/138-source-assertion-revisions.sql" with { type: "text" }
import sourceRootHashesSql from "./migrations/139-source-root-hashes.sql" with { type: "text" }
import pipelineRunsOneAtATimeSql from "./migrations/140-pipeline-runs-one-at-a-time.sql" with { type: "text" }
import oneRowPerSourceSql from "./migrations/141-one-row-per-source.sql" with { type: "text" }
import projectionChunkCommitsSql from "./migrations/142-projection-chunk-commits.sql" with { type: "text" }
import eventLogSql from "./migrations/143-event-log.sql" with { type: "text" }
import eventLogUpgradeSql from "./migrations/144-event-log-upgrade.sql" with { type: "text" }
import runLogsSql from "./migrations/145-run-logs.sql" with { type: "text" }
import artifactCommentEditsSql from "./migrations/146-artifact-comment-edits.sql" with { type: "text" }
import agentRunUploadsSql from "./migrations/147-agent-run-uploads.sql" with { type: "text" }
import artifactHistorySql from "./migrations/148-artifact-history.sql" with { type: "text" }
import pipelineStepCommitsSql from "./migrations/149-pipeline-step-commits.sql" with { type: "text" }
import agentRunWorkSql from "./migrations/150-agent-run-work.sql" with { type: "text" }
import pendingUsersSql from "./migrations/151-pending-users.sql" with { type: "text" }
