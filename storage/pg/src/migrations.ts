import { createHash } from "node:crypto"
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
import projectionSourceRootsSql from "./migrations/039-projection-source-roots.sql" with { type: "text" }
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
import objectQueryPreparationSql from "./migrations/055-object-query-preparation.sql" with { type: "text" }
import commitTouchesSql from "./migrations/056-commit-touches.sql" with { type: "text" }
import audioTranscriptionSql from "./migrations/057-audio-transcription.sql" with { type: "text" }
import rerankingModelKindSql from "./migrations/058-reranking-model-kind.sql" with { type: "text" }
import type { ReservedSQL, SQL, SQLClient } from "./pg-client"
import { isLockConflict } from "./storage-errors"
import { runPgTransactionOn, undoOnFailure, withReservedPgConnection } from "./transactions"

export interface PostgresMigrationContext {
  exec(sqlText: string): Promise<void>
}

export const POSTGRES_STORAGE_ADAPTER_ID = "SixbPostgresStorage"

export function pgSql(id: string, sqlText: string): MigrationStep<PostgresMigrationContext> {
  return pgStep(id, (context) => context.exec(sqlText), { checksum: checksum(sqlText) })
}

export function pgStep(
  id: string,
  up: (context: PostgresMigrationContext) => void | Promise<void>,
  options: MigrationStepOptions = {}
): MigrationStep<PostgresMigrationContext> {
  return step<PostgresMigrationContext>(id, up, options)
}

export function createPostgresStorageMigrators(
  sql: SQL,
  schemaName: string
): readonly StorageMigrator[] {
  return [
    createPostgresMigrator({
      sql,
      schemaName,
      migrations: postgresStorageMigrations,
    }),
  ]
}

export function createPostgresMigrator(params: {
  readonly sql: SQL
  readonly schemaName: string
  readonly migrations: MigrationSet<PostgresMigrationContext>
}): StorageMigrator {
  return {
    adapterId: params.migrations.adapterId,
    latestVersion: params.migrations.latestVersion,
    async status() {
      return describeMigrationHistory({
        migrations: params.migrations,
        rows: await readPostgresHistory(params.sql, params.schemaName, params.migrations.adapterId),
      })
    },
    async migrate() {
      await requireSupportedServer(params.sql)

      return withPostgresMigrationLock(params, async (sql) => {
        const session = postgresMigrationSession(sql, params.schemaName)
        return runMigrationSet({
          context: session.context,
          migrations: params.migrations,
          state: session.state,
        })
      }).catch((error: unknown) => {
        throw isLockConflict(error) ? databaseInUse(error) : error
      })
    },
  }
}

export async function migratePostgresStorage(sql: SQL, schemaName: string): Promise<void> {
  await createPostgresMigrator({
    sql,
    schemaName,
    migrations: postgresStorageMigrations,
  }).migrate()
}

export async function dropSchema(sql: SQL, schemaName: string): Promise<void> {
  await sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName)} CASCADE`)
}

export function quoteIdent(identifier: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(identifier)) {
    throw new Error(`[SixbPg] Invalid identifier: ${identifier}`)
  }
  return `"${identifier}"`
}

function postgresMigrationSession(
  sql: ReservedSQL,
  schemaName: string
): { context: PostgresMigrationContext; state: MigrationHistoryStore } {
  const schema = quoteIdent(schemaName)
  const migrationsTable = `${schema}.sixb_migrations`
  // Migration steps receive a stable context; route exec() through the active transaction.
  let active: SQLClient | null = null
  const connection = (): SQLClient => active ?? sql

  return {
    context: {
      async exec(sqlText) {
        await connection().unsafe(sqlText)
      },
    },
    state: {
      async ensure() {
        // A branch's role owns its schema but may not create schemas, which PostgreSQL checks
        // before it sees that the schema exists.
        const [existing] = await sql<{ oid: string | null }[]>`
          SELECT to_regnamespace(${schema})::oid AS oid`
        await sql.unsafe(`
          ${existing?.oid ? "" : `CREATE SCHEMA IF NOT EXISTS ${schema};`}

          CREATE TABLE IF NOT EXISTS ${migrationsTable} (
            adapter_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            id TEXT NOT NULL,
            checksum TEXT,
            status TEXT NOT NULL CHECK (status IN ('started', 'applied')),
            started_at TIMESTAMPTZ NOT NULL,
            finished_at TIMESTAMPTZ,
            PRIMARY KEY (adapter_id, version)
          );
        `)
      },
      async readHistory(adapterId) {
        const rows = await sql.unsafe<PostgresMigrationRow[]>(
          `SELECT * FROM ${migrationsTable} WHERE adapter_id = $1 ORDER BY version`,
          [adapterId]
        )
        return rows.map(rowToMigrationRecord)
      },
      async markStarted(adapterId, migration, at) {
        await connection().unsafe(
          `
            INSERT INTO ${migrationsTable} (
              adapter_id, version, id, checksum, status, started_at, finished_at
            ) VALUES ($1, $2, $3, $4, 'started', $5, NULL)
            ON CONFLICT(adapter_id, version) DO UPDATE SET
              id = excluded.id,
              checksum = excluded.checksum,
              status = excluded.status,
              started_at = excluded.started_at,
              finished_at = NULL
          `,
          [adapterId, migration.version, migration.id, migration.checksum ?? null, at]
        )
      },
      async markApplied(adapterId, migration, at) {
        await connection().unsafe(
          `
            UPDATE ${migrationsTable}
            SET status = 'applied', finished_at = $1
            WHERE adapter_id = $2 AND version = $3
          `,
          [at, adapterId, migration.version]
        )
      },
      async transaction(run) {
        // `sql` is the reserved connection holding the migration advisory lock. porsager's
        // `.begin` would open the transaction on another pool connection, so drive it on this one
        // and route exec()/markStarted()/markApplied() through it via `active`.
        const previous = active
        active = sql
        try {
          return await runPgTransactionOn(sql, async () => {
            await sql.unsafe(`SET LOCAL search_path TO ${schema}`)
            return run()
          })
        } finally {
          active = previous
        }
      },
    },
  }
}

/**
 * Reads migration history without DDL and without the advisory lock. `null` means the
 * history table does not exist, which is a state and not a failure.
 *
 * `migrate()` cannot be used for this: it calls `ensure()` first, so it runs
 * `CREATE SCHEMA`/`CREATE TABLE` and reserves a connection to hold
 * `pg_advisory_lock`. A probe must need no DDL grant — `/ready` is public and
 * unauthenticated — and must not serialize N replicas behind one lock.
 *
 * `to_regclass` returns NULL for a missing relation (including a missing schema)
 * instead of raising, and needs no catalog privileges.
 */
async function readPostgresHistory(
  sql: SQL,
  schemaName: string,
  adapterId: string
): Promise<readonly MigrationRecord[] | null> {
  const schema = quoteIdent(schemaName)
  const probe = await sql.unsafe<{ oid: string | null }[]>(`SELECT to_regclass($1) AS oid`, [
    `${schema}.sixb_migrations`,
  ])
  if (!probe[0]?.oid) {
    return null
  }

  const rows = await sql.unsafe<PostgresMigrationRow[]>(
    `SELECT * FROM ${schema}.sixb_migrations WHERE adapter_id = $1 ORDER BY version`,
    [adapterId]
  )
  return rows.map(rowToMigrationRecord)
}

/** Migrations run alone: a lock one of them can't have is a process that should have stopped. */
function databaseInUse(cause: unknown): Error {
  return new Error(
    `[SixbPg] Another process is using the database: ${cause instanceof Error ? cause.message : cause}. ` +
      "Stop every process of the previous version, on every machine, then run `sixb db migrate` " +
      "again. It goes on after the last migration applied.",
    { cause }
  )
}

/** The oldest PostgreSQL the migrations and queries are written for. */
const MINIMUM_POSTGRES_MAJOR = 14

/** Refuses an older server before any schema change, instead of failing inside one of them. */
async function requireSupportedServer(sql: SQL): Promise<void> {
  const [server] = await sql.unsafe<{ number: number; version: string }[]>(`
    SELECT current_setting('server_version_num')::int AS number,
      current_setting('server_version') AS version
  `)
  if (server && server.number >= MINIMUM_POSTGRES_MAJOR * 10_000) return

  throw new Error(
    `[SixbPg] Sixb needs PostgreSQL ${MINIMUM_POSTGRES_MAJOR} or later; this server runs ` +
      `${server?.version}. Nothing was migrated: upgrade the server, then start again.`
  )
}

async function withPostgresMigrationLock<T>(
  params: {
    readonly sql: SQL
    readonly schemaName: string
    readonly migrations: MigrationSet<PostgresMigrationContext>
  },
  run: (sql: ReservedSQL) => Promise<T>
): Promise<T> {
  const [first, second] = advisoryLockParts(
    `storage:migration:${params.schemaName}:${params.migrations.adapterId}`
  )

  // A session-level lock outlives any transaction, so it is released before the connection goes
  // back to the pool — except when the connection was lost, which already released it.
  return withReservedPgConnection(params.sql, async (sql) => {
    const unlock = () => sql`SELECT pg_advisory_unlock(${first}, ${second})`
    await sql`SELECT pg_advisory_lock(${first}, ${second})`
    const result = await undoOnFailure(() => run(sql), unlock)
    await unlock()
    return result
  })
}

function advisoryLockParts(key: string): readonly [number, number] {
  const hash = createHash("sha256").update(key).digest()
  return [hash.readInt32BE(0), hash.readInt32BE(4)]
}

function rowToMigrationRecord(row: PostgresMigrationRow): MigrationRecord {
  return {
    adapterId: row.adapter_id,
    version: row.version,
    id: row.id,
    checksum: row.checksum ?? undefined,
    status: row.status,
    startedAt: toIsoString(row.started_at),
    finishedAt: row.finished_at ? toIsoString(row.finished_at) : undefined,
  }
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function checksum(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export const postgresStorageMigrations = defineStorageMigrations<PostgresMigrationContext>({
  adapterId: POSTGRES_STORAGE_ADAPTER_ID,
  steps: [
    pgSql("001-initial-schema", initialSchemaSql),
    pgSql("002-workflow-run-output", workflowRunOutputSql),
    pgSql("003-merge-sync-runs", mergeSyncRunsSql),
    pgSql("004-executions", executionsSql),
    pgSql("005-workflow-executions", workflowExecutionsSql),
    pgSql("006-narrow-ontology-source-root-index", narrowOntologySourceRootIndexSql),
    pgSql("007-split-overrides", splitOverridesSql),
    pgSql("008-action-executions", actionExecutionsSql),
    pgSql("009-agent-executions", agentExecutionsSql),
    pgSql("010-ai-usage-accounting-foundation", aiUsageAccountingFoundationSql),
    pgSql("011-sync-failure-record", syncFailureRecordSql),
    pgSql("012-pipeline-failure-record", pipelineFailureRecordSql),
    pgSql("013-workflow-failure-record", workflowFailureRecordSql),
    pgSql("014-agent-failure-record", agentFailureRecordSql),
    pgSql("015-projection-failure-record", projectionFailureRecordSql),
    pgSql("016-webhook-run-failure-record", webhookRunFailureRecordSql),
    pgSql("017-action-failure-record", actionFailureRecordSql),
    pgSql("018-ontology-outbox-failure-record", ontologyOutboxFailureRecordSql),
    pgSql("019-webhook-delivery-failure-record", webhookDeliveryFailureRecordSql),
    pgSql("020-drop-run-usage-projections", dropRunUsageProjectionsSql),
    pgSql("021-sync-pipeline-executions", syncPipelineExecutionsSql),
    pgSql("022-projection-executions", projectionExecutionsSql),
    pgSql("023-webhook-executions", webhookExecutionsSql),
    pgSql("024-ontology-commit-executions", ontologyCommitExecutionsSql),
    pgSql("025-connector-connections", connectorConnectionsSql),
    pgSql("026-ai-cost-accounting", aiCostAccountingSql),
    pgSql("027-agent-context-checkpoints", agentContextCheckpointsSql),
    pgSql("028-object-override-edit-times", objectOverrideEditTimesSql),
    pgSql("029-model-accounting", modelAccountingSql),
    pgSql("030-ai-usage-limits", aiUsageLimitsSql),
    pgSql("031-subagent-runs", subagentRunsSql),
    pgSql("032-conversation-run-spec", conversationRunSpecSql),
    pgSql("033-retire-agent-definitions", retireAgentDefinitionsSql),
    pgSql("034-device-authorizations", deviceAuthorizationsSql),
    pgSql("035-share-grants", shareGrantsSql),
    pgSql("036-share-sessions", shareSessionsSql),
    pgSql("037-execution-requester-groups", executionRequesterGroupsSql),
    pgSql("038-outbox-publication-order", outboxPublicationOrderSql),
    pgSql("039-projection-source-roots", projectionSourceRootsSql),
    pgSql("040-connector-optional-pkce", connectorOptionalPkceSql),
    pgSql("041-agent-thread-workspaces", agentThreadWorkspacesSql),
    pgSql("042-vector-profiles", vectorProfilesSql),
    pgSql("043-vector-indexing", vectorIndexingSql),
    pgSql("044-vector-batching", vectorBatchingSql),
    pgSql("045-agent-thread-sandbox-state", agentThreadSandboxStateSql),
    pgSql("046-workflow-intervention-principals", workflowInterventionPrincipalsSql),
    pgSql("047-ontology-commit-attribution", ontologyCommitAttributionSql),
    pgSql("048-file-upload-sessions", fileUploadSessionsSql),
    pgSql("049-native-sessions", nativeSessionsSql),
    pgSql("050-directory-group-memberships", directoryGroupMembershipsSql),
    pgSql("051-projection-run-supersession", projectionRunSupersessionSql),
    pgSql("052-compact-source-storage", compactSourceStorageSql),
    pgSql("053-replacement-plans", replacementPlansSql),
    pgSql("054-slim-ontology-outbox", slimOntologyOutboxSql),
    pgSql("055-object-query-preparation", objectQueryPreparationSql),
    pgSql("056-commit-touches", commitTouchesSql),
    pgSql("057-audio-transcription", audioTranscriptionSql),
    pgSql("058-reranking-model-kind", rerankingModelKindSql),
    pgSql("059-file-download-grants", fileDownloadGrantsSql),
    pgSql("060-drained-source-versions", drainedSourceVersionsSql),
    pgSql("061-terminal-action-runs", terminalActionRunsSql),
    pgSql("062-drop-auth-audience", dropAuthAudienceSql),
    pgSql("063-artifacts", artifactsSql),
    pgSql("064-drop-output-diagnostics", dropOutputDiagnosticsSql),
    pgSql("065-plan-work-payload-statistics", planWorkPayloadStatisticsSql),
    pgSql("066-activity", activitySql),
    pgSql("067-activity-timeline", activityTimelineSql),
    pgSql("068-activity-interactions", activityInteractionsSql),
    pgSql("069-artifact-kinds", artifactKindsSql),
    pgSql("070-artifact-state", artifactStateSql),
    pgSql("071-agent-thread-participants", agentThreadParticipantsSql),
    pgSql("072-forked-context-checkpoints", forkedContextCheckpointsSql),
    pgSql("073-unique-values", uniqueValuesSql),
    pgSql("074-generated-media-usage", generatedMediaUsageSql),
    pgSql("075-model-call-files", modelCallFilesSql),
    pgSql("076-agent-memory", agentMemorySql),
    pgSql("077-artifact-threads", artifactThreadsSql),
    pgSql("078-agent-approvals", agentApprovalsSql),
    pgSql("079-agent-approval-resume", agentApprovalResumeSql),
    pgSql("080-subagent-threads", subagentThreadsSql),
    pgSql("081-subagent-questions", subagentQuestionsSql),
    pgSql("082-agent-run-cancel-requests", agentRunCancelRequestsSql),
    pgSql("083-agent-thread-runs-on", agentThreadRunsOnSql),
    pgSql("084-agent-token-rates", agentTokenRatesSql),
    pgSql("085-agent-computer-sessions", agentComputerSessionsSql),
    pgSql("086-partition-objects", partitionObjectsSql),
    pgSql("087-agent-computer-background-commands", agentComputerBackgroundCommandsSql),
    pgSql("088-web-search-model-kind", webSearchModelKindSql),
    pgSql("089-maintenance-heartbeats", maintenanceHeartbeatsSql),
    pgSql("090-lake-retention-runs", lakeRetentionRunsSql),
    pgSql("091-dataset-ingest-inbox", datasetIngestInboxSql),
    pgSql("092-run-recovery", runRecoverySql),
    pgSql("093-webhook-and-projection-leases", webhookAndProjectionLeasesSql),
    pgSql("094-artifact-board-previews", artifactBoardPreviewsSql),
    pgSql("095-artifact-open-versions", artifactOpenVersionsSql),
    pgSql("096-artifact-documents", artifactDocumentsSql),
    pgSql("097-artifact-frame-files", artifactFrameFilesSql),
    pgSql("098-artifact-comments", artifactCommentsSql),
    pgSql("099-object-artifact-refs", objectArtifactRefsSql),
    pgSql("100-shared-link-guests", sharedLinkGuestsSql),
    pgSql("101-connector-connection-owners", connectorConnectionOwnersSql),
    pgSql("102-user-suspension-source", userSuspensionSourceSql),
    pgSql("103-script-executions", scriptExecutionsSql),
    pgSql("104-artifact-pdfs", artifactPdfsSql),
    pgSql("105-guest-comment-links", guestCommentLinksSql),
    pgSql("106-agent-thread-inbox", agentThreadInboxSql),
    pgSql("107-agent-inbox-edits", agentInboxEditsSql),
    pgSql("108-agent-thread-reads", agentThreadReadsSql),
    pgSql("109-sync-run-connections", syncRunConnectionsSql),
    pgSql("110-video-artifacts", videoArtifactsSql),
    pgSql("111-artifact-media", artifactMediaSql),
    pgSql("112-artifact-video-renders", artifactVideoRendersSql),
    pgSql("113-video-generation", videoGenerationSql),
    pgSql("114-artifact-video-export-asks", artifactVideoExportAsksSql),
    pgSql("115-agent-message-artifact-context", agentMessageArtifactContextSql),
    pgSql("116-agent-turn-vectors", agentTurnVectorsSql),
    pgSql("117-branch-copy-executions", branchCopyExecutionsSql),
    pgSql("118-skipped-action-effects", skippedActionEffectsSql),
    pgSql("119-hosted-branches", hostedBranchesSql),
    pgSql("120-hosted-branch-namespaces", hostedBranchNamespacesSql),
    pgSql("121-ontology-type-shapes", ontologyTypeShapesSql),
    pgSql("122-ontology-migrate-executions", ontologyMigrateExecutionsSql),
    pgSql("123-ontology-migration-runs", ontologyMigrationRunsSql),
    pgSql("124-ontology-migration-staged-values", ontologyMigrationStagedValuesSql),
    pgSql("125-compact-replacement-plans", compactReplacementPlansSql),
    pgSql("126-drop-rule-states", dropRuleStatesSql),
    pgSql("127-drop-workflow-interventions", dropWorkflowInterventionsSql),
    pgSql("128-artifact-access", artifactAccessSql),
    pgSql("129-artifact-links", artifactLinksSql),
    pgSql("130-workflow-run-waits", workflowRunWaitsSql),
    pgSql("131-workflow-definitions", workflowDefinitionsSql),
    pgSql("132-workflow-node-attempts", workflowNodeAttemptsSql),
    pgSql("133-workflow-concurrency-keys", workflowConcurrencyKeysSql),
    pgSql("134-workflow-node-conditions", workflowNodeConditionsSql),
    pgSql("135-workflow-children", workflowChildrenSql),
    pgSql("136-workflow-run-retries", workflowRunRetriesSql),
    pgSql("137-sync-pipeline-run-joins", syncPipelineRunJoinsSql),
    pgSql("138-links-full-key-indexes", linksFullKeyIndexesSql),
    pgSql("139-run-claims", runClaimsSql),
    pgSql("140-jobs", jobsSql),
    pgSql("141-simulated-action-writebacks", simulatedActionWritebacksSql),
    pgSql("142-action-run-simulations", actionRunSimulationsSql),
    pgSql("143-workflow-run-simulations", workflowRunSimulationsSql),
    pgSql("144-projection-runs-one-at-a-time", projectionRunsOneAtATimeSql),
    pgSql("145-source-assertion-revisions", sourceAssertionRevisionsSql),
    pgSql("146-source-root-hashes", sourceRootHashesSql),
    pgSql("147-run-claim-keys", runClaimKeysSql),
    pgSql("148-work-wakeups", workWakeupsSql),
    pgSql("149-source-applications", sourceApplicationsSql),
    pgSql("150-projection-chunk-commits", projectionChunkCommitsSql),
    pgSql("151-drop-replacement-plans", dropReplacementPlansSql),
    pgSql("152-telemetry-writers", telemetryWritersSql),
    pgSql("153-link-source-row-indexes", linkSourceRowIndexesSql),
    pgSql("154-event-log", eventLogSql),
    pgSql("155-event-log-upgrade", eventLogUpgradeSql),
    pgSql("156-run-logs", runLogsSql),
    pgSql("157-broker", brokerSql),
    pgSql("158-hosted-branch-copies", hostedBranchCopiesSql),
    pgSql("159-branch-copy-logins", branchCopyLoginsSql),
    pgSql("160-branches-without-sandboxes", branchesWithoutSandboxesSql),
    pgSql("161-link-override-indexes", linkOverrideIndexesSql),
    pgSql("162-artifact-comment-edits", artifactCommentEditsSql),
    pgSql("163-agent-run-uploads", agentRunUploadsSql),
    pgSql("164-artifact-history", artifactHistorySql),
    pgSql("165-pipeline-step-commits", pipelineStepCommitsSql),
    pgSql("166-agent-run-work", agentRunWorkSql),
    pgSql("167-pending-users", pendingUsersSql),
  ],
})

interface PostgresMigrationRow {
  readonly adapter_id: string
  readonly version: number
  readonly id: string
  readonly checksum: string | null
  readonly status: MigrationRecord["status"]
  readonly started_at: Date | string
  readonly finished_at: Date | string | null
}

import executionRequesterGroupsSql from "./migrations/037-execution-requester-groups.sql" with { type: "text" }
import outboxPublicationOrderSql from "./migrations/038-outbox-publication-order.sql" with { type: "text" }

import connectorOptionalPkceSql from "./migrations/040-connector-optional-pkce.sql" with { type: "text" }
import fileUploadSessionsSql from "./migrations/048-file-upload-sessions.sql" with { type: "text" }
import fileDownloadGrantsSql from "./migrations/059-file-download-grants.sql" with { type: "text" }
import drainedSourceVersionsSql from "./migrations/060-drained-source-versions.sql" with { type: "text" }
import terminalActionRunsSql from "./migrations/061-terminal-action-runs.sql" with { type: "text" }
import dropAuthAudienceSql from "./migrations/062-drop-auth-audience.sql" with { type: "text" }
import artifactsSql from "./migrations/063-artifacts.sql" with { type: "text" }
import dropOutputDiagnosticsSql from "./migrations/064-drop-output-diagnostics.sql" with { type: "text" }
import planWorkPayloadStatisticsSql from "./migrations/065-plan-work-payload-statistics.sql" with { type: "text" }
import activitySql from "./migrations/066-activity.sql" with { type: "text" }
import activityTimelineSql from "./migrations/067-activity-timeline.sql" with { type: "text" }
import activityInteractionsSql from "./migrations/068-activity-interactions.sql" with { type: "text" }
import artifactKindsSql from "./migrations/069-artifact-kinds.sql" with { type: "text" }
import artifactStateSql from "./migrations/070-artifact-state.sql" with { type: "text" }
import agentThreadParticipantsSql from "./migrations/071-agent-thread-participants.sql" with { type: "text" }
import forkedContextCheckpointsSql from "./migrations/072-forked-context-checkpoints.sql" with { type: "text" }
import uniqueValuesSql from "./migrations/073-unique-values.sql" with { type: "text" }
import generatedMediaUsageSql from "./migrations/074-generated-media-usage.sql" with { type: "text" }
import modelCallFilesSql from "./migrations/075-model-call-files.sql" with { type: "text" }
import agentMemorySql from "./migrations/076-agent-memory.sql" with { type: "text" }
import artifactThreadsSql from "./migrations/077-artifact-threads.sql" with { type: "text" }
import agentApprovalsSql from "./migrations/078-agent-approvals.sql" with { type: "text" }
import agentApprovalResumeSql from "./migrations/079-agent-approval-resume.sql" with { type: "text" }
import subagentThreadsSql from "./migrations/080-subagent-threads.sql" with { type: "text" }
import subagentQuestionsSql from "./migrations/081-subagent-questions.sql" with { type: "text" }
import agentRunCancelRequestsSql from "./migrations/082-agent-run-cancel-requests.sql" with { type: "text" }
import agentThreadRunsOnSql from "./migrations/083-agent-thread-runs-on.sql" with { type: "text" }
import agentTokenRatesSql from "./migrations/084-agent-token-rates.sql" with { type: "text" }
import agentComputerSessionsSql from "./migrations/085-agent-computer-sessions.sql" with { type: "text" }
import partitionObjectsSql from "./migrations/086-partition-objects.sql" with { type: "text" }
import agentComputerBackgroundCommandsSql from "./migrations/087-agent-computer-background-commands.sql" with { type: "text" }
import webSearchModelKindSql from "./migrations/088-web-search-model-kind.sql" with { type: "text" }
import maintenanceHeartbeatsSql from "./migrations/089-maintenance-heartbeats.sql" with { type: "text" }
import lakeRetentionRunsSql from "./migrations/090-lake-retention-runs.sql" with { type: "text" }
import datasetIngestInboxSql from "./migrations/091-dataset-ingest-inbox.sql" with { type: "text" }
import runRecoverySql from "./migrations/092-run-recovery.sql" with { type: "text" }
import webhookAndProjectionLeasesSql from "./migrations/093-webhook-and-projection-leases.sql" with { type: "text" }
import artifactBoardPreviewsSql from "./migrations/094-artifact-board-previews.sql" with { type: "text" }
import artifactOpenVersionsSql from "./migrations/095-artifact-open-versions.sql" with { type: "text" }
import artifactDocumentsSql from "./migrations/096-artifact-documents.sql" with { type: "text" }
import artifactFrameFilesSql from "./migrations/097-artifact-frame-files.sql" with { type: "text" }
import artifactCommentsSql from "./migrations/098-artifact-comments.sql" with { type: "text" }
import objectArtifactRefsSql from "./migrations/099-object-artifact-refs.sql" with { type: "text" }
import sharedLinkGuestsSql from "./migrations/100-shared-link-guests.sql" with { type: "text" }
import connectorConnectionOwnersSql from "./migrations/101-connector-connection-owners.sql" with { type: "text" }
import userSuspensionSourceSql from "./migrations/102-user-suspension-source.sql" with { type: "text" }
import scriptExecutionsSql from "./migrations/103-script-executions.sql" with { type: "text" }
import artifactPdfsSql from "./migrations/104-artifact-pdfs.sql" with { type: "text" }
import guestCommentLinksSql from "./migrations/105-guest-comment-links.sql" with { type: "text" }
import agentThreadInboxSql from "./migrations/106-agent-thread-inbox.sql" with { type: "text" }
import agentInboxEditsSql from "./migrations/107-agent-inbox-edits.sql" with { type: "text" }
import agentThreadReadsSql from "./migrations/108-agent-thread-reads.sql" with { type: "text" }
import syncRunConnectionsSql from "./migrations/109-sync-run-connections.sql" with { type: "text" }
import videoArtifactsSql from "./migrations/110-video-artifacts.sql" with { type: "text" }
import artifactMediaSql from "./migrations/111-artifact-media.sql" with { type: "text" }
import artifactVideoRendersSql from "./migrations/112-artifact-video-renders.sql" with { type: "text" }
import videoGenerationSql from "./migrations/113-video-generation.sql" with { type: "text" }
import artifactVideoExportAsksSql from "./migrations/114-artifact-video-export-asks.sql" with { type: "text" }
import agentMessageArtifactContextSql from "./migrations/115-agent-message-artifact-context.sql" with { type: "text" }
import agentTurnVectorsSql from "./migrations/116-agent-turn-vectors.sql" with { type: "text" }
import branchCopyExecutionsSql from "./migrations/117-branch-copy-executions.sql" with { type: "text" }
import skippedActionEffectsSql from "./migrations/118-skipped-action-effects.sql" with { type: "text" }
import hostedBranchesSql from "./migrations/119-hosted-branches.sql" with { type: "text" }
import hostedBranchNamespacesSql from "./migrations/120-hosted-branch-namespaces.sql" with { type: "text" }
import ontologyTypeShapesSql from "./migrations/121-ontology-type-shapes.sql" with { type: "text" }
import ontologyMigrateExecutionsSql from "./migrations/122-ontology-migrate-executions.sql" with { type: "text" }
import ontologyMigrationRunsSql from "./migrations/123-ontology-migration-runs.sql" with { type: "text" }
import ontologyMigrationStagedValuesSql from "./migrations/124-ontology-migration-staged-values.sql" with { type: "text" }
import compactReplacementPlansSql from "./migrations/125-compact-replacement-plans.sql" with { type: "text" }
import dropRuleStatesSql from "./migrations/126-drop-rule-states.sql" with { type: "text" }
import dropWorkflowInterventionsSql from "./migrations/127-drop-workflow-interventions.sql" with { type: "text" }
import artifactAccessSql from "./migrations/128-artifact-access.sql" with { type: "text" }
import artifactLinksSql from "./migrations/129-artifact-links.sql" with { type: "text" }
import workflowRunWaitsSql from "./migrations/130-workflow-run-waits.sql" with { type: "text" }
import workflowDefinitionsSql from "./migrations/131-workflow-definitions.sql" with { type: "text" }
import workflowNodeAttemptsSql from "./migrations/132-workflow-node-attempts.sql" with { type: "text" }
import workflowConcurrencyKeysSql from "./migrations/133-workflow-concurrency-keys.sql" with { type: "text" }
import workflowNodeConditionsSql from "./migrations/134-workflow-node-conditions.sql" with { type: "text" }
import workflowChildrenSql from "./migrations/135-workflow-children.sql" with { type: "text" }
import workflowRunRetriesSql from "./migrations/136-workflow-run-retries.sql" with { type: "text" }
import syncPipelineRunJoinsSql from "./migrations/137-sync-pipeline-run-joins.sql" with { type: "text" }
import linksFullKeyIndexesSql from "./migrations/138-links-full-key-indexes.sql" with { type: "text" }
import runClaimsSql from "./migrations/139-run-claims.sql" with { type: "text" }
import jobsSql from "./migrations/140-jobs.sql" with { type: "text" }
import simulatedActionWritebacksSql from "./migrations/141-simulated-action-writebacks.sql" with { type: "text" }
import actionRunSimulationsSql from "./migrations/142-action-run-simulations.sql" with { type: "text" }
import workflowRunSimulationsSql from "./migrations/143-workflow-run-simulations.sql" with { type: "text" }
import projectionRunsOneAtATimeSql from "./migrations/144-projection-runs-one-at-a-time.sql" with { type: "text" }
import sourceAssertionRevisionsSql from "./migrations/145-source-assertion-revisions.sql" with { type: "text" }
import sourceRootHashesSql from "./migrations/146-source-root-hashes.sql" with { type: "text" }
import runClaimKeysSql from "./migrations/147-run-claim-keys.sql" with { type: "text" }
import workWakeupsSql from "./migrations/148-work-wakeups.sql" with { type: "text" }
import sourceApplicationsSql from "./migrations/149-source-applications.sql" with { type: "text" }
import projectionChunkCommitsSql from "./migrations/150-projection-chunk-commits.sql" with { type: "text" }
import dropReplacementPlansSql from "./migrations/151-drop-replacement-plans.sql" with { type: "text" }
import telemetryWritersSql from "./migrations/152-telemetry-writers.sql" with { type: "text" }
import linkSourceRowIndexesSql from "./migrations/153-link-source-row-indexes.sql" with { type: "text" }
import eventLogSql from "./migrations/154-event-log.sql" with { type: "text" }
import eventLogUpgradeSql from "./migrations/155-event-log-upgrade.sql" with { type: "text" }
import runLogsSql from "./migrations/156-run-logs.sql" with { type: "text" }
import brokerSql from "./migrations/157-broker.sql" with { type: "text" }
import hostedBranchCopiesSql from "./migrations/158-hosted-branch-copies.sql" with { type: "text" }
import branchCopyLoginsSql from "./migrations/159-branch-copy-logins.sql" with { type: "text" }
import branchesWithoutSandboxesSql from "./migrations/160-branches-without-sandboxes.sql" with { type: "text" }
import linkOverrideIndexesSql from "./migrations/161-link-override-indexes.sql" with { type: "text" }
import artifactCommentEditsSql from "./migrations/162-artifact-comment-edits.sql" with { type: "text" }
import agentRunUploadsSql from "./migrations/163-agent-run-uploads.sql" with { type: "text" }
import artifactHistorySql from "./migrations/164-artifact-history.sql" with { type: "text" }
import pipelineStepCommitsSql from "./migrations/165-pipeline-step-commits.sql" with { type: "text" }
import agentRunWorkSql from "./migrations/166-agent-run-work.sql" with { type: "text" }
import pendingUsersSql from "./migrations/167-pending-users.sql" with { type: "text" }
