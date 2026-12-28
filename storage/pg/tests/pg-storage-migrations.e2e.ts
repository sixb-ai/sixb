import { describe, expect, test } from "bun:test"
import { defineObjectType, migrateStorage, OntologyRegistry, prop } from "@sixb/core"
import { parseSixbFailure } from "@sixb/core/internal/errors"
import {
  defineStorageMigrations,
  type MigrationReport,
  SYNC_RUN_FAILURE_CODES,
} from "@sixb/core/storage"
import {
  createMaterializerTestFixture,
  createTestAgentExecution,
  createTestWorkflowExecution,
  startTestProjectionRun,
  startTestSyncRun,
  startTestWebhookRun,
  startTestWorkflowRun,
} from "@sixb/core/testing"
import {
  type EnvelopeAt053,
  envelopesAt053,
  eventsAfter054,
  type OutboxAt053,
} from "../../tests/outbox-053-fixture"
import { PostgresStorage } from "../src"
import {
  createPostgresMigrator,
  POSTGRES_STORAGE_ADAPTER_ID,
  type PostgresMigrationContext,
  postgresStorageMigrations,
  quoteIdent,
} from "../src/migrations"
import { jsonParameter } from "../src/ontology-storage/shared"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, type TestStorageOptions } from "./helpers"

const LEGACY_WEBHOOK_DELIVERY_FAILURE_CODES = ["webhook.delivery_failed"] as const

/** Every shipped migration, in order: renaming or reordering one breaks deployed databases. */
const SHIPPED_MIGRATIONS = [
  "001-initial-schema",
  "002-workflow-run-output",
  "003-merge-sync-runs",
  "004-executions",
  "005-workflow-executions",
  "006-narrow-ontology-source-root-index",
  "007-split-overrides",
  "008-action-executions",
  "009-agent-executions",
  "010-ai-usage-accounting-foundation",
  "011-sync-failure-record",
  "012-pipeline-failure-record",
  "013-workflow-failure-record",
  "014-agent-failure-record",
  "015-projection-failure-record",
  "016-webhook-run-failure-record",
  "017-action-failure-record",
  "018-ontology-outbox-failure-record",
  "019-webhook-delivery-failure-record",
  "020-drop-run-usage-projections",
  "021-sync-pipeline-executions",
  "022-projection-executions",
  "023-webhook-executions",
  "024-ontology-commit-executions",
  "025-connector-connections",
  "026-ai-cost-accounting",
  "027-agent-context-checkpoints",
  "028-object-override-edit-times",
  "029-model-accounting",
  "030-ai-usage-limits",
  "031-subagent-runs",
  "032-conversation-run-spec",
  "033-retire-agent-definitions",
  "034-device-authorizations",
  "035-share-grants",
  "036-share-sessions",
  "037-execution-requester-groups",
  "038-outbox-publication-order",
  "039-projection-source-roots",
  "040-connector-optional-pkce",
  "041-agent-thread-workspaces",
  "042-vector-profiles",
  "043-vector-indexing",
  "044-vector-batching",
  "045-agent-thread-sandbox-state",
  "046-workflow-intervention-principals",
  "047-ontology-commit-attribution",
  "048-file-upload-sessions",
  "049-native-sessions",
  "050-directory-group-memberships",
  "051-projection-run-supersession",
  "052-compact-source-storage",
  "053-replacement-plans",
  "054-slim-ontology-outbox",
  "055-object-query-preparation",
  "056-commit-touches",
  "057-audio-transcription",
  "058-reranking-model-kind",
  "059-file-download-grants",
  "060-drained-source-versions",
  "061-terminal-action-runs",
  "062-drop-auth-audience",
  "063-artifacts",
  "064-drop-output-diagnostics",
  "065-plan-work-payload-statistics",
  "066-activity",
  "067-activity-timeline",
  "068-activity-interactions",
  "069-artifact-kinds",
  "070-artifact-state",
  "071-agent-thread-participants",
  "072-forked-context-checkpoints",
  "073-unique-values",
  "074-generated-media-usage",
  "075-model-call-files",
  "076-agent-memory",
  "077-artifact-threads",
  "078-agent-approvals",
  "079-agent-approval-resume",
  "080-subagent-threads",
  "081-subagent-questions",
  "082-agent-run-cancel-requests",
  "083-agent-thread-runs-on",
  "084-agent-token-rates",
  "085-agent-computer-sessions",
  "086-partition-objects",
  "087-agent-computer-background-commands",
  "088-web-search-model-kind",
  "089-maintenance-heartbeats",
  "090-lake-retention-runs",
  "091-dataset-ingest-inbox",
  "092-run-recovery",
  "093-webhook-and-projection-leases",
  "094-artifact-board-previews",
  "095-artifact-open-versions",
  "096-artifact-documents",
  "097-artifact-frame-files",
  "098-artifact-comments",
  "099-object-artifact-refs",
  "100-shared-link-guests",
  "101-connector-connection-owners",
  "102-user-suspension-source",
  "103-script-executions",
  "104-artifact-pdfs",
  "105-guest-comment-links",
  "106-agent-thread-inbox",
  "107-agent-inbox-edits",
  "108-agent-thread-reads",
  "109-sync-run-connections",
  "110-video-artifacts",
  "111-artifact-media",
  "112-artifact-video-renders",
  "113-video-generation",
  "114-artifact-video-export-asks",
  "115-agent-message-artifact-context",
  "116-agent-turn-vectors",
  "117-branch-copy-executions",
  "118-skipped-action-effects",
  "119-hosted-branches",
  "120-hosted-branch-namespaces",
  "121-ontology-type-shapes",
  "122-ontology-migrate-executions",
  "123-ontology-migration-runs",
  "124-ontology-migration-staged-values",
  "125-compact-replacement-plans",
  "126-drop-rule-states",
  "127-drop-workflow-interventions",
  "128-artifact-access",
  "129-artifact-links",
  "130-workflow-run-waits",
  "131-workflow-definitions",
  "132-workflow-node-attempts",
  "133-workflow-concurrency-keys",
  "134-workflow-node-conditions",
  "135-workflow-children",
  "136-workflow-run-retries",
  "137-sync-pipeline-run-joins",
  "138-links-full-key-indexes",
  "139-run-claims",
  "140-jobs",
  "141-simulated-action-writebacks",
  "142-action-run-simulations",
  "143-workflow-run-simulations",
  "144-projection-runs-one-at-a-time",
  "145-source-assertion-revisions",
  "146-source-root-hashes",
  "147-run-claim-keys",
  "148-work-wakeups",
  "149-source-applications",
  "150-projection-chunk-commits",
  "151-drop-replacement-plans",
  "152-telemetry-writers",
  "153-link-source-row-indexes",
  "154-event-log",
  "155-event-log-upgrade",
  "156-run-logs",
  "157-broker",
  "158-hosted-branch-copies",
  "159-branch-copy-logins",
  "160-branches-without-sandboxes",
  "161-link-override-indexes",
  "162-artifact-comment-edits",
  "163-agent-run-uploads",
  "164-artifact-history",
]

const steps = postgresStorageMigrations.steps

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string"),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
})
const ontology = new OntologyRegistry({ sources: [Room] })

describe("Postgres storage migrations", () => {
  test("moves historical snapshots to executions and preserves empty child snapshots", async () => {
    // Removal proof: omit 037's recursive backfill; the snapshots below become empty.
    await withDatabase({ migrate: false }, async ({ sql, schemaName, context }) => {
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`)
      await sql.unsafe(`
        CREATE TABLE executions (project_id TEXT, id TEXT, parent_execution_id TEXT);
        CREATE TABLE workflow_runs (project_id TEXT, execution_id TEXT, requester_group_ids JSONB);
        CREATE TABLE agent_runs (project_id TEXT, execution_id TEXT, requester_group_ids JSONB);
        INSERT INTO executions VALUES ('p', 'root', NULL), ('p', 'workflow', 'root'),
          ('p', 'task', 'workflow'), ('p', 'agent', 'root'), ('p', 'child', 'agent'),
          ('p', 'empty', 'agent'), ('other', 'workflow', NULL);
        INSERT INTO workflow_runs VALUES ('p', 'workflow', '["finance"]');
        INSERT INTO agent_runs VALUES ('p', 'agent', '["support"]'), ('p', 'empty', '[]');
      `)
      await steps[indexOf("037-execution-requester-groups")]!.up(context)
      const rows =
        await sql`SELECT project_id, id, requester_group_ids FROM executions ORDER BY project_id, id`
      expect([...rows]).toEqual([
        { project_id: "other", id: "workflow", requester_group_ids: [] },
        { project_id: "p", id: "agent", requester_group_ids: ["support"] },
        { project_id: "p", id: "child", requester_group_ids: ["support"] },
        { project_id: "p", id: "empty", requester_group_ids: [] },
        { project_id: "p", id: "root", requester_group_ids: [] },
        { project_id: "p", id: "task", requester_group_ids: ["finance"] },
        { project_id: "p", id: "workflow", requester_group_ids: ["finance"] },
      ])
    })
  })

  test("attributes existing commits and pending events from their executions", async () => {
    // Removal proof: drop 047's commit UPDATE; `SET NOT NULL` on executor then fails.
    await withDatabase({ migrate: false }, async ({ sql, schemaName, context }) => {
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`)
      await sql.unsafe(`
        CREATE TABLE executions (
          project_id TEXT, id TEXT, executor_kind TEXT, executor_id TEXT,
          requested_by_user_id TEXT, requested_by_service_account_id TEXT,
          authority_primitive_id TEXT, authority_kernel_operation TEXT
        );
        CREATE TABLE ontology_commits (
          project_id TEXT, id TEXT, execution_id TEXT, actor JSONB
        );
        CREATE TABLE ontology_outbox (project_id TEXT, commit_id TEXT, envelope JSONB NOT NULL);
        INSERT INTO executions VALUES
          ('p', 'request', 'request', 'req-1', 'alice', NULL, NULL, NULL),
          ('p', 'service', 'request', 'req-2', NULL, 'svc-import', NULL, NULL),
          ('p', 'action', 'action', 'run-1', 'alice', NULL, 'approve', NULL),
          ('p', 'agent', 'agent', 'agent-run', 'alice', NULL, NULL, NULL),
          ('p', 'scheduled', 'workflow', 'wf-run', NULL, NULL, 'nightly', NULL),
          ('p', 'recover', 'kernel', 'recovery-1', NULL, NULL, NULL, 'ontology.recover'),
          ('p', 'index', 'kernel', 'indexing-1', NULL, NULL, NULL, 'ontology.indexVectors');
        INSERT INTO ontology_commits
          SELECT project_id, 'c-' || id, id,
            CASE WHEN id = 'request' THEN '{"id":"alice","type":"user"}'::jsonb END
          FROM executions;
        INSERT INTO ontology_outbox VALUES
          ('p', 'c-request', '{"id":"e1","actor":{"id":"alice","type":"user"}}'),
          ('p', 'c-scheduled', '{"id":"e2"}');
      `)
      await steps[indexOf("047-ontology-commit-attribution")]!.up(context)

      expect(await readTableColumns(sql, "ontology_commits")).not.toContain("actor")
      expect(await readColumnNullable(sql, "ontology_commits", "executor")).toBe("NO")
      const commits = await sql`SELECT id, requested_by, executor FROM ontology_commits ORDER BY id`
      expect([...commits]).toEqual([
        {
          id: "c-action",
          requested_by: { type: "user", id: "alice" },
          executor: { type: "primitive", kind: "action", id: "approve", runId: "run-1" },
        },
        {
          id: "c-agent",
          requested_by: { type: "user", id: "alice" },
          executor: { type: "agent", runId: "agent-run" },
        },
        {
          id: "c-index",
          requested_by: null,
          executor: {
            type: "kernel",
            operation: { type: "ontology.indexVectors", indexingId: "indexing-1" },
          },
        },
        {
          id: "c-recover",
          requested_by: null,
          executor: {
            type: "kernel",
            operation: { type: "ontology.recover", recoveryId: "recovery-1" },
          },
        },
        {
          id: "c-request",
          requested_by: { type: "user", id: "alice" },
          executor: { type: "request", requestId: "req-1" },
        },
        {
          id: "c-scheduled",
          requested_by: null,
          executor: { type: "primitive", kind: "workflow", id: "nightly", runId: "wf-run" },
        },
        {
          id: "c-service",
          requested_by: { type: "serviceAccount", id: "svc-import" },
          executor: { type: "request", requestId: "req-2" },
        },
      ])

      const envelopes = await sql`SELECT envelope FROM ontology_outbox ORDER BY commit_id`
      expect([...envelopes].map((row) => row.envelope)).toEqual([
        {
          id: "e1",
          requestedBy: { type: "user", id: "alice" },
          executor: { type: "request", requestId: "req-1" },
        },
        {
          id: "e2",
          executor: { type: "primitive", kind: "workflow", id: "nightly", runId: "wf-run" },
        },
      ])
    })
  })

  test("upgrades model accounting in one step without losing historical evidence or constraints", async () => {
    // Regression proof: omit 029's reason conversion or native ID columns, or change shipped 026.
    await withDatabase({ migrate: false }, async ({ sql, schemaName, context }) => {
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`)
      await sql.unsafe(`CREATE TABLE ai_model_call_usage (
        project_id TEXT, id TEXT, provider_id TEXT, requested_model_id TEXT, occurred_at TEXT,
        PRIMARY KEY (project_id, id)
      )`)
      await sql.unsafe(
        "INSERT INTO ai_model_call_usage VALUES ('project', 'usage', 'mock', 'model', '2026-08-01')"
      )
      await steps[indexOf("026-ai-cost-accounting")]!.up(context)
      await sql.unsafe(`INSERT INTO ai_model_call_valuations (
        project_id, usage_record_id, status, provider_id, model_id, reason, details, rated_at
      ) VALUES ('project', 'usage', 'unpriceable', 'mock', 'model', 'missingCatalogEntry',
        '{"pricingContext":{}}', '2026-08-01')`)
      for (const sourceId of ["provider-reported", "model-rate-card", "unknown-old-source"]) {
        await sql`INSERT INTO ai_model_call_usage VALUES ('project', ${sourceId}, 'mock', 'model', '2026-08-01')`
        const details = JSON.stringify({
          pricingContext: {},
          priceSource: {
            sourceId,
            sourceEntryId: "model",
            sourceVersion: "v1",
            observedAt: "2026-08-01T00:00:00.000Z",
          },
          components: [
            {
              meter: "tokens.input.total",
              quantity: "10",
              rateAmountNanosPerMillion: "1000000000",
              chargeAmountNanos: "10000",
            },
          ],
        })
        await sql`INSERT INTO ai_model_call_valuations (project_id, usage_record_id, status,
          provider_id, model_id, currency, amount_nanos, details, rated_at)
          VALUES ('project', ${sourceId}, 'rated', 'mock', 'model', 'USD', 10000, ${details}::text::jsonb, '2026-08-01')`
      }
      await sql.unsafe(
        `UPDATE ai_model_call_valuations SET details = '{"pricingContext":{},"priceSource":{"sourceId":"provider-reported","sourceEntryId":"missing-report","sourceVersion":"v1","observedAt":"2026-08-01T00:00:00.000Z"}}' WHERE usage_record_id = 'usage'`
      )
      const before =
        await sql`SELECT usage_record_id, details FROM ai_model_call_valuations ORDER BY usage_record_id`
      await steps[indexOf("029-model-accounting")]!.up(context)
      const [converted] =
        await sql`SELECT reason FROM ai_model_call_valuations WHERE usage_record_id = 'usage'`
      expect(converted?.reason).toBe("missingRateCard")
      const after =
        await sql`SELECT usage_record_id, details FROM ai_model_call_valuations ORDER BY usage_record_id`
      expect([...after]).toEqual([...before])
      // Bun 1.3.14's rejects matcher hangs on postgres.js's lazy PendingQuery thenable.
      // Regression proof: remove Promise.resolve here and this test times out instead of finishing.
      await expect(
        Promise.resolve(
          sql.unsafe(
            "UPDATE ai_model_call_valuations SET reason = 'missingCatalogEntry' WHERE usage_record_id = 'usage'"
          )
        )
      ).rejects.toThrow()
      await expect(Promise.resolve(sql.unsafe("DELETE FROM ai_model_call_usage"))).rejects.toThrow()
      const [reasoning] =
        await sql`SELECT COUNT(*)::int AS count FROM ai_model_call_usage WHERE requested_reasoning IS NULL`
      expect(reasoning?.count).toBe(4)
      const [nativeIds] =
        await sql`SELECT COUNT(*)::int AS count FROM ai_model_call_usage WHERE provider_ids IS NULL`
      expect(nativeIds?.count).toBe(4)
    })
  })

  test("delegated execution migration preserves ancestry and rejects a missing kind", async () => {
    await withDatabase({ migrate: false }, async ({ sql, schemaName, context }) => {
      await sql.unsafe(`CREATE SCHEMA ${quoteIdent(schemaName)}`)
      // Keep the execution/share schema current, including 031's inherited Agent authority,
      // without replaying unrelated migrations in this focused upgrade fixture.
      for (const id of [
        "001-initial-schema",
        "004-executions",
        "022-projection-executions",
        "031-subagent-runs",
        "035-share-grants",
      ]) {
        await steps[indexOf(id)]!.up(context)
      }

      await sql.unsafe(`
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id,
          correlation_id, parent_execution_id, authority_kind, authority_primitive_kind,
          authority_primitive_id, created_at
        ) VALUES
          (
            'project-a', 'legacy-parent', 'request', 'request-1', 'http', 'request-1',
            'correlation-1', NULL, 'disabled', NULL, NULL, '2026-08-20T12:00:00.000Z'
          ),
          (
            'project-a', 'legacy-child', 'action', 'action-run-1', 'execution',
            'legacy-parent', 'correlation-1', 'legacy-parent', 'trustedPrimitive', 'action',
            'send-email', '2026-08-20T12:00:01.000Z'
          ),
          (
            'project-a', 'legacy-agent', 'agent', 'agent-run-1', 'execution',
            'legacy-parent', 'correlation-1', 'legacy-parent', 'disabled', NULL,
            NULL, '2026-08-20T12:00:02.000Z'
          );

        INSERT INTO share_grants (
          project_id, id, definition_id, target_object_type_id, target_primary_id,
          issued_by_type, issued_by_id, authority_version, authority_snapshot,
          authority_digest, token_hash, destination_path, created_at, expires_at
        ) VALUES (
          'project-a', 'grant-1', 'share-definition', 'Report', 'report-1',
          'user', 'user-1', 1, '{"version":1,"access":{"grants":[]}}'::jsonb,
          repeat('a', 64), repeat('b', 64), '/reports/report-1',
          '2026-08-20T12:00:00.000Z', '2026-08-20T13:00:00.000Z'
        );
      `)

      await steps[indexOf("036-share-sessions")]!.up(context)

      await sql.unsafe(`
        INSERT INTO share_sessions (
          project_id, id, grant_id, token_hash, created_at, expires_at, absolute_expires_at
        ) VALUES (
          'project-a', 'session-1', 'grant-1', repeat('c', 64),
          '2026-08-20T12:00:00.000Z', '2026-08-20T12:10:00.000Z',
          '2026-08-20T13:00:00.000Z'
        );
      `)

      const preserved = await sql.unsafe<
        {
          readonly authority_delegation_kind: string | null
          readonly authority_kind: string
          readonly id: string
          readonly parent_execution_id: string | null
          readonly source_id: string
        }[]
      >(`
        SELECT id, source_id, parent_execution_id, authority_kind, authority_delegation_kind
        FROM executions
        ORDER BY id
      `)
      expect([...preserved]).toEqual([
        {
          authority_delegation_kind: null,
          authority_kind: "disabled",
          id: "legacy-agent",
          parent_execution_id: "legacy-parent",
          source_id: "legacy-parent",
        },
        {
          authority_delegation_kind: null,
          authority_kind: "trustedPrimitive",
          id: "legacy-child",
          parent_execution_id: "legacy-parent",
          source_id: "legacy-parent",
        },
        {
          authority_delegation_kind: null,
          authority_kind: "disabled",
          id: "legacy-parent",
          parent_execution_id: null,
          source_id: "request-1",
        },
      ])

      // Regression proof: without the explicit NOT NULL term PostgreSQL treats the delegated
      // shape CHECK as unknown, which satisfies a CHECK and lets this malformed row through.
      // postgres.js queries are lazy Promise subclasses. Bun 1.3.14's rejects matcher does not
      // assimilate them, so normalize the query to a native Promise to ensure it is dispatched.
      await expect(
        Promise.resolve(
          sql.unsafe(`
            INSERT INTO executions (
              project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
              authority_kind, authority_delegation_kind, authority_delegation_id,
              authority_delegation_session_id, created_at
            ) VALUES (
              'project-a', 'invalid-delegated', 'request', 'request-2', 'http', 'request-2',
              'correlation-2', 'delegated', NULL, 'grant-1', 'session-1',
              '2026-08-20T12:01:00.000Z'
            )
          `)
        )
      ).rejects.toMatchObject({ code: "23514" })
    })
  })

  test("merge sync migration preserves existing runs and admits merge mode", async () => {
    // This fixture intentionally predates durable execution links. Exercise migration 003
    // without crossing migration 020, which must reject legacy runs with unknown authority.
    const merge = indexOf("003-merge-sync-runs")
    await withDatabase({ migrateThrough: merge }, async ({ sql, migrateThrough }) => {
      await sql.unsafe(
        `
          INSERT INTO sync_runs (
            project_id, id, sync_id, dataset_id, mode, status, started_at
          ) VALUES ($1, $2, $3, $4, 'append', 'succeeded', $5)
        `,
        ["project-a", "run-append", "sync-orders", "raw.orders", "2026-08-07T12:00:00.000Z"]
      )
      await migrateThrough(merge + 1)
      await sql.unsafe(
        `
          INSERT INTO sync_runs (
            project_id, id, sync_id, dataset_id, mode, status, started_at
          ) VALUES ($1, $2, $3, $4, 'merge', 'running', $5)
        `,
        ["project-a", "run-merge", "sync-invoices", "raw.invoices", "2026-08-07T12:01:00.000Z"]
      )

      const rows = await sql.unsafe<{ id: string; mode: string }[]>(
        "SELECT id, mode FROM sync_runs ORDER BY id"
      )
      expect([...rows]).toEqual([
        { id: "run-append", mode: "append" },
        { id: "run-merge", mode: "merge" },
      ])
    })
  })

  test("splits legacy overrides and derives unambiguous link slot authority", async () => {
    const split = indexOf("007-split-overrides")
    await withDatabase({ migrateThrough: split }, async ({ storage, sql }) => {
      const insertLegacyLinkOverride = async (input: {
        readonly sourceId: string
        readonly targetId: string
        readonly value: unknown
        readonly updatedAt: string
      }) => {
        const entityKey = JSON.stringify([
          "Device",
          input.sourceId,
          "parent",
          "Device",
          input.targetId,
        ])
        await sql.unsafe(
          `INSERT INTO ontology_overrides (
             project_id, entity_kind, entity_key, entity_sort_key,
             source_type_id, source_primary_id, link_id, target_type_id, target_primary_id,
             value, last_commit_id, updated_at
           ) VALUES (
             'project', 'link', $1::jsonb, $1::text,
             'Device', $2, 'parent', 'Device', $3,
             $4::jsonb, $5, $6::timestamptz
           )`,
          [
            entityKey,
            input.sourceId,
            input.targetId,
            jsonParameter(sql, input.value),
            `commit:${input.sourceId}:${input.targetId}`,
            input.updatedAt,
          ]
        )
      }
      await insertLegacyLinkOverride({
        sourceId: "document",
        targetId: "rockland",
        value: { kind: "upsert", properties: { rank: 1 } },
        updatedAt: "2026-01-02T00:00:00.000Z",
      })
      await insertLegacyLinkOverride({
        sourceId: "document",
        targetId: "haverstraw",
        value: { kind: "delete" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      await insertLegacyLinkOverride({
        sourceId: "ambiguous",
        targetId: "first",
        value: { kind: "upsert" },
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      await insertLegacyLinkOverride({
        sourceId: "ambiguous",
        targetId: "second",
        value: { kind: "upsert" },
        updatedAt: "2026-01-02T00:00:00.000Z",
      })

      await expect(migrateStorage(storage)).resolves.toMatchObject({ status: "migrated" })
      const rows = await sql.unsafe<{ source_primary_id: string; value: unknown }[]>(
        `SELECT source_primary_id, value
         FROM ontology_link_overrides
         WHERE identity_kind = 'slot'
         ORDER BY source_primary_id`
      )
      expect([...rows]).toEqual([
        { source_primary_id: "ambiguous", value: { kind: "legacy-conflict" } },
        {
          source_primary_id: "document",
          value: {
            kind: "set",
            target: { objectTypeId: "Device", primaryId: "rockland" },
            properties: { rank: 1 },
          },
        },
      ])
    })
  })

  test("a run in progress before 131 is at the last node it started", async () => {
    // Removal proof: drop 131's UPDATE; the waiting run reads with no current node.
    const index = indexOf("131-workflow-definitions")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const run = async (runId: string, status: string, nodes: number) => {
        const executionId = await createTestWorkflowExecution(storage.executions, {
          projectId: "p",
          workflowId: "resolve-invoice",
          runId,
        })
        await queueOlderWorkflowRun(sql, { projectId: "p", runId, executionId })
        await sql.unsafe("UPDATE workflow_runs SET status = $1 WHERE id = $2", [status, runId])
        for (let nodeIndex = 0; nodeIndex < nodes; nodeIndex++) {
          await sql.unsafe(
            `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id,
               node_index, node_type, node_id, node_key, status, input, started_at)
             VALUES ('p', $1, $2, 'resolve-invoice', $3, 'step', 'node', 'node', 'succeeded',
               '{}', now())`,
            [`${runId}:node:${nodeIndex}`, runId, nodeIndex]
          )
        }
      }
      await run("waiting", "waiting", 3)
      await run("finished", "succeeded", 2)
      await run("queued", "queued", 0)

      await migrateThrough(index + 1)

      const rows = await sql`SELECT id, current_node_index FROM workflow_runs ORDER BY id`
      expect([...rows]).toEqual([
        { id: "finished", current_node_index: null },
        { id: "queued", current_node_index: null },
        { id: "waiting", current_node_index: 2 },
      ])
    })
  })

  test("a run waiting from before 130 waits on its agent step, due once the step ended", async () => {
    // Removal proof: drop 130's UPDATE; every run below reads with no wait, and the finished agent
    // step has no wake time for the runs pass to find. Make it set now(): the run is due on upgrade
    // day instead of when its step ended.
    const index = indexOf("130-workflow-run-waits")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const runs = storage.workflowRuns
      const park = async (runId: string, nodeType: "agent" | "step") => {
        const executionId = await createTestWorkflowExecution(storage.executions, {
          projectId: "project-a",
          workflowId: "resolve-invoice",
          runId,
        })
        await queueOlderWorkflowRun(sql, { projectId: "project-a", runId, executionId })

        // What the older version's start and its two separate waits wrote: this version's claim and
        // `nodes.start` also write columns 130 doesn't have yet.
        await sql.unsafe(
          `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
             node_type, node_id, node_key, status, input, started_at)
           VALUES ('project-a', $1, $2, 'resolve-invoice', 0, $3, 'resolve-invoice',
             'resolveInvoice', 'waiting', '{}', now())`,
          [`${runId}:node:0`, runId, nodeType]
        )
        await sql.unsafe(
          `UPDATE workflow_runs SET status = 'waiting', attempt = 1, started_at = now(),
             execution_token = NULL, execution_queue_lease_expires_at = NULL WHERE id = $1`,
          [runId]
        )
      }

      await park("agent-going", "agent")
      await park("agent-done", "agent")
      await sql.unsafe(
        `UPDATE workflow_node_runs SET status = 'succeeded',
           finished_at = '2026-11-21T14:00:00.000Z' WHERE id = $1`,
        ["agent-done:node:0"]
      )
      await park("not-an-agent", "step")

      await migrateThrough(index + 1)

      const read = (id: string) => runs.getById({ projectId: "project-a", id })
      const agentGoing = await read("agent-going")
      const agentDone = await read("agent-done")
      const notAnAgent = await read("not-an-agent")

      // Due when the agent step ended, not on upgrade day.
      expect(agentGoing?.wait).toEqual({ reason: "agent", nodeRunId: "agent-going:node:0" })
      expect(agentDone?.wait).toEqual({
        reason: "agent",
        nodeRunId: "agent-done:node:0",
        wakeAt: new Date("2026-11-21T14:00:00.000Z"),
      })
      // Only an agent step parked a run: one waiting on anything else is left as it was.
      expect(notAnAgent).toMatchObject({ status: "waiting" })
      expect(notAnAgent?.wait).toBeUndefined()

      const due = await runs.listDue({
        projectId: "project-a",
        dueBy: new Date(Date.now() + 60_000),
        limit: 10,
      })
      expect(due.map((run) => run.id)).toEqual(["agent-done"])
    })
  })

  test("node runs from before 132 are on their first attempt, and a sleep is a node", async () => {
    // Removal proof: drop 132's DROP CONSTRAINT; the old node type check rejects the sleep below.
    // Drop its NOT VALID and the check validates every existing row under the table's lock. Drop
    // 'intervention' from its list and the node run recorded before that kind was removed can no
    // longer be cancelled.
    const index = indexOf("132-workflow-node-attempts")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const insertNode = (nodeIndex: number, nodeType: string) =>
        sql.unsafe(
          `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
             node_type, node_id, node_key, status, input, started_at)
           VALUES ('project-a', $1, 'run', 'classify', $2, $3, $4, $4, 'succeeded', '{}', now())`,
          [`run:node:${nodeIndex}`, nodeIndex, nodeType, `node-${nodeIndex}`]
        )
      await insertNode(0, "step")
      await sql.unsafe(
        `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
           node_type, node_id, node_key, status, input, started_at)
         VALUES ('project-a', 'older:node:0', 'older', 'classify', 0, 'intervention', 'confirm',
           'confirm', 'waiting', '{}', now())`
      )

      await migrateThrough(index + 1)
      await insertNode(1, "sleep")
      await sql.unsafe(
        "UPDATE workflow_node_runs SET status = 'cancelled' WHERE id = 'older:node:0'"
      )

      const nodes = await storage.workflowRuns.nodes.list({
        projectId: "project-a",
        workflowRunId: "run",
        order: "asc",
      })
      expect(
        nodes.nodes.map(({ nodeType, attempt, earlierErrors }) => ({
          nodeType,
          attempt,
          earlierErrors,
        }))
      ).toEqual([
        { nodeType: "step", attempt: 1, earlierErrors: undefined },
        { nodeType: "sleep", attempt: 1, earlierErrors: undefined },
      ])

      // Added without reading the rows there were, and still checked for every new one.
      const [check] = await sql.unsafe<{ convalidated: boolean }[]>(
        `SELECT convalidated FROM pg_constraint
         WHERE conrelid = 'workflow_node_runs'::regclass
           AND conname = 'workflow_node_runs_node_type_check'`
      )
      expect(check).toEqual({ convalidated: false })
      expect(await insertNode(2, "branch").catch((error) => error)).toBeInstanceOf(Error)
    })
  })

  test("runs from before 135 have no parent, and a node can run a workflow", async () => {
    // Removal proof: drop 135's DROP CONSTRAINT; the old check rejects the forEach node below. Drop
    // 'intervention' from its list and the node run recorded before that kind was removed can no
    // longer be cancelled.
    const index = indexOf("135-workflow-children")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      await sql.unsafe(
        `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
           node_type, node_id, node_key, status, input, started_at)
         VALUES ('project-a', 'run:node:0', 'run', 'history', 0, 'step', 'list', 'list',
           'succeeded', '{}', now()),
           ('project-a', 'older:node:0', 'older', 'history', 0, 'intervention', 'review', 'review',
           'waiting', '{}', now())`
      )

      await migrateThrough(index + 1)
      await sql.unsafe(
        "UPDATE workflow_node_runs SET status = 'cancelled' WHERE id = 'older:node:0'"
      )
      await sql.unsafe(
        `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
           node_type, node_id, node_key, status, input, started_at)
         VALUES ('project-a', 'run:node:1', 'run', 'history', 1, 'forEach', 'classify',
           'classify', 'waiting', '{"items":2}', now())`
      )

      const nodes = await storage.workflowRuns.nodes.list({
        projectId: "project-a",
        workflowRunId: "run",
        order: "asc",
      })
      expect(nodes.nodes.map((node) => node.nodeType)).toEqual(["step", "forEach"])

      const [check] = await sql.unsafe<{ convalidated: boolean }[]>(
        `SELECT convalidated FROM pg_constraint
         WHERE conrelid = 'workflow_node_runs'::regclass
           AND conname = 'workflow_node_runs_node_type_check'`
      )
      expect(check).toEqual({ convalidated: false })
    })
  })

  test("node runs from before 134 stay, and a node can be skipped or end the run", async () => {
    // Removal proof: drop either DROP CONSTRAINT of 134; its old check rejects the skipped node or
    // the end node below. Drop a NOT VALID and that check validates every row under the lock. Drop
    // 'intervention' from its list and the node run recorded before that kind was removed can no
    // longer be cancelled.
    const index = indexOf("134-workflow-node-conditions")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const insertNode = (nodeIndex: number, nodeType: string, status: string) =>
        sql.unsafe(
          `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
             node_type, node_id, node_key, status, input, started_at)
           VALUES ('project-a', $1, 'run', 'classify', $2, $3, $4, $4, $5, '{}', now())`,
          [`run:node:${nodeIndex}`, nodeIndex, nodeType, `node-${nodeIndex}`, status]
        )
      await insertNode(0, "step", "succeeded")
      await sql.unsafe(
        `INSERT INTO workflow_node_runs (project_id, id, workflow_run_id, workflow_id, node_index,
           node_type, node_id, node_key, status, input, started_at)
         VALUES ('project-a', 'older:node:0', 'older', 'classify', 0, 'intervention', 'review',
           'review', 'waiting', '{}', now())`
      )

      await migrateThrough(index + 1)
      await insertNode(1, "step", "skipped")
      await insertNode(2, "end", "succeeded")
      await sql.unsafe(
        "UPDATE workflow_node_runs SET status = 'cancelled' WHERE id = 'older:node:0'"
      )

      const nodes = await storage.workflowRuns.nodes.list({
        projectId: "project-a",
        workflowRunId: "run",
        order: "asc",
      })
      expect(nodes.nodes.map(({ nodeType, status }) => ({ nodeType, status }))).toEqual([
        { nodeType: "step", status: "succeeded" },
        { nodeType: "step", status: "skipped" },
        { nodeType: "end", status: "succeeded" },
      ])

      const checks = await sql.unsafe<{ conname: string; convalidated: boolean }[]>(
        `SELECT conname, convalidated FROM pg_constraint
         WHERE conrelid = 'workflow_node_runs'::regclass
           AND conname IN ('workflow_node_runs_status_check', 'workflow_node_runs_node_type_check')
         ORDER BY conname`
      )
      expect([...checks]).toEqual([
        { conname: "workflow_node_runs_node_type_check", convalidated: false },
        { conname: "workflow_node_runs_status_check", convalidated: false },
      ])
      expect(await insertNode(3, "step", "paused").catch((error) => error)).toBeInstanceOf(Error)
    })
  })

  test("keeps projection runs and admits superseded runs and retrying failures", async () => {
    // Removal proof: drop 051's DO block; the old status checks, still in place, reject both the
    // superseded run and the running run's error below.
    const index = indexOf("051-projection-run-supersession")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      const failure = JSON.stringify({
        code: "projection.execution_failed",
        message: "Projection execution failed.",
        retryable: false,
        at: "2026-09-01T12:00:00.000Z",
      })
      const insertRun = async (
        id: string,
        status: string,
        versionId: string,
        error: string | null
      ) => {
        await sql.unsafe(
          `
            INSERT INTO executions (
              project_id, id, executor_kind, executor_id, source_kind, source_id,
              correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
              created_at
            ) VALUES (
              'project-a', $1, 'projection', 'rooms', 'datasetVersion', $2, $1,
              'trustedPrimitive', 'projection', 'rooms', '2026-09-01T12:00:00.000Z'
            )
          `,
          [`execution-${id}`, versionId]
        )
        await sql.unsafe(
          `
            INSERT INTO projection_runs (
              project_id, id, execution_id, projection_id, projection_kind,
              materialization_protocol, dataset_id, dataset_version_id,
              dataset_version_created_at, ontology_revision, projection_revision,
              ownership_hash, object_type_id, status, queued_at, started_at, finished_at,
              attempt, execution_token, error
            ) VALUES (
              'project-a', $2, $1, 'rooms', 'object', 'replacement', 'rooms', $3,
              '2026-09-01T12:00:00.000Z', 'ontology', 'projection', 'ownership', 'Room', $4,
              '2026-09-01T12:00:00.000Z', '2026-09-01T12:00:00.000Z', $5, 1, $6,
              $7::text::jsonb
            )
          `,
          [
            `execution-${id}`,
            id,
            versionId,
            status,
            status === "running" ? null : "2026-09-01T12:01:00.000Z",
            status === "running" ? "token" : null,
            error,
          ]
        )
      }
      await insertRun("failed-run", "failed", "version-1", failure)
      await insertRun("running-run", "running", "version-2", null)

      await migrateThrough(index + 1)
      await insertRun("superseded-run", "superseded", "version-3", null)
      await sql.unsafe(
        `UPDATE projection_runs SET error = $1::text::jsonb WHERE id = 'running-run'`,
        [failure]
      )

      const rows = await sql.unsafe<{ id: string; status: string; error_code: string | null }[]>(
        `SELECT id, status, error->>'code' AS error_code FROM projection_runs ORDER BY id`
      )
      expect([...rows]).toEqual([
        { id: "failed-run", status: "failed", error_code: "projection.execution_failed" },
        { id: "running-run", status: "running", error_code: "projection.execution_failed" },
        { id: "superseded-run", status: "superseded", error_code: null },
      ])
      await expect(
        insertRun("superseded-with-error", "superseded", "version-4", failure)
      ).rejects.toThrow("projection_runs_superseded_check")
    })
  })

  test("shares each existing artifact in the threads its versions came from", async () => {
    // Removal proof: drop the INSERT from 077; the artifact is then shared nowhere.
    const index = indexOf("077-artifact-threads")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      await sql.unsafe(`
        INSERT INTO artifacts (
          project_id, id, kind, title, owner_principal_type, owner_principal_id,
          latest_version, next_version, created_at, updated_at
        ) VALUES (
          'project-a', 'art_0000000001', 'document', 'Report', 'user', 'usr-1', 3, 4,
          '2026-07-01T12:00:00.000Z', '2026-07-01T12:02:00.000Z'
        )
        `)
      for (const [version, thread, run, at] of [
        [1, "'thread-1'", "'run-1'", "2026-07-01T12:00:00.000Z"],
        [2, "'thread-1'", "'run-2'", "2026-07-01T12:01:00.000Z"],
        [3, "NULL", "NULL", "2026-07-01T12:02:00.000Z"],
      ] as const) {
        await sql.unsafe(`
          INSERT INTO artifact_versions (
            project_id, artifact_id, version, title, entry, files, outline, refs,
            author_principal_type, author_principal_id, origin_thread_id, origin_run_id, created_at
          ) VALUES (
            'project-a', 'art_0000000001', ${version}, 'Report', 'document.md', '[]'::jsonb,
            '{"kind":"document","headings":[]}'::jsonb, '[]'::jsonb, 'user', 'usr-1',
            ${thread}, ${run}, '${at}'
          )
          `)
      }

      await migrateThrough(index + 1)
      await expect(
        storage.artifacts.listThreadIds({ projectId: "project-a", id: "art_0000000001" })
      ).resolves.toEqual(["thread-1"])
    })
  })

  test("freezes every existing version, so an address pinned to one keeps naming it", async () => {
    // Removal proof: drop the UPDATE of `artifact_versions` from 090; the latest version is then
    // open, and the next write replaces what @2 names.
    const index = indexOf("095-artifact-open-versions")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      await sql.unsafe(`
        INSERT INTO artifacts (
          project_id, id, kind, title, owner_principal_type, owner_principal_id,
          latest_version, next_version, created_at, updated_at
        ) VALUES (
          'project-a', 'art_0000000001', 'document', 'Report', 'user', 'usr-1', 2, 4,
          '2026-07-01T12:00:00.000Z', '2026-07-01T12:01:00.000Z'
        )
        `)
      for (const [version, at] of [
        [1, "2026-07-01T12:00:00.000Z"],
        [2, "2026-07-01T12:01:00.000Z"],
      ] as const) {
        await sql.unsafe(`
          INSERT INTO artifact_versions (
            project_id, artifact_id, version, title, entry, files, outline, refs,
            author_principal_type, author_principal_id, origin_thread_id, origin_run_id, created_at
          ) VALUES (
            'project-a', 'art_0000000001', ${version}, 'Report', 'document.md', '[]'::jsonb,
            '{"kind":"document","headings":[]}'::jsonb, '[]'::jsonb, 'user', 'usr-1',
            'thread-1', 'run-1', '${at}'
          )
          `)
      }

      // Through 091 too, whose column the storage reads.
      await migrateThrough(index + 2)
      const at = { projectId: "project-a", artifactId: "art_0000000001" }
      expect(
        await storage.artifacts.get({ projectId: "project-a", id: at.artifactId })
      ).toMatchObject({ latestVersion: 2, revision: 2 })
      expect(await storage.artifacts.getVersion({ ...at, version: 2 })).toMatchObject({
        revision: 2,
        updatedAt: new Date("2026-07-01T12:01:00.000Z"),
        frozenAt: new Date("2026-07-01T12:01:00.000Z"),
        // Created by whoever published it.
        frozenBy: { type: "user", id: "usr-1" },
      })

      // The next write opens version 4: 3 was a retried turn's, and is never reused.
      const written = await storage.artifacts.publish({
        ...at,
        kind: "document",
        version: {
          title: "Report, revised",
          entry: "document.md",
          files: [],
          outline: { kind: "document", headings: [] },
          references: [],
          author: { type: "user", id: "usr-1" },
          updatedAt: new Date("2026-07-02T12:00:00.000Z"),
        },
      })
      expect(written.version).toMatchObject({ version: 4, revision: 3 })
      expect((await storage.artifacts.getVersion({ ...at, version: 2 }))?.title).toBe("Report")
    })
  })

  test("gives each earlier child a thread holding its task, under its conversation", async () => {
    // Removal proof: drop 080's backfill; restoring the run check then fails on the children
    // that have no thread.
    const index = indexOf("080-subagent-threads")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const projectId = "project-a"
      const digest = "a".repeat(64)
      await sql.unsafe(`
        INSERT INTO agent_threads (
          project_id, id, owner_principal_type, owner_principal_id, status, message_count,
          created_at, updated_at
        ) VALUES (
          'project-a', 'thread-1', 'user', 'usr-1', 'active', 2, '2026-07-01T12:00:00.000Z',
          '2026-07-01T12:00:00.000Z'
        )
      `)
      const parentExecution = await createTestAgentExecution(storage, { projectId, runId: "run-1" })
      await sql`
        INSERT INTO agent_runs (
          project_id, id, execution_id, kind, thread_id, trigger_message_id, status, created_at
        ) VALUES (
          ${projectId}, 'run-1', ${parentExecution}, 'conversation', 'thread-1', 'msg-1',
          'succeeded', '2026-07-01T12:00:00.000Z'
        )
      `
      for (const [id, status] of [
        [`agt_run_child_${digest}`, "succeeded"],
        ["legacy-child", "running"],
      ] as const) {
        const executionId = await createTestAgentExecution(storage, {
          projectId,
          runId: id,
          sourceExecutionId: parentExecution,
        })
        await sql`
          INSERT INTO agent_runs (
            project_id, id, execution_id, kind, parent_run_id, spawn_key, spec, result, status,
            created_at, completed_at
          ) VALUES (
            ${projectId}, ${id}, ${executionId}, 'subagent', 'run-1', ${`key-${id}`},
            ${JSON.stringify({ task: `Task of ${id}` })}::text::jsonb,
            ${status === "succeeded" ? JSON.stringify({ text: "Done." }) : null}::text::jsonb,
            ${status}, '2026-07-01T12:00:01.000Z',
            ${status === "running" ? null : "2026-07-01T12:00:05.000Z"}
          )
        `
      }

      await migrateThrough(index + 1)

      const children = [
        { run: `agt_run_child_${digest}`, thread: `agt_thr_child_${digest}`, active: null },
        { run: "legacy-child", thread: "agt_thr_child_legacy-child", active: "legacy-child" },
      ]
      const threads = await storage.agents.threads.getByIds({
        projectId,
        ids: children.map((child) => child.thread),
      })
      expect(threads).toEqual(
        children.map((child) => ({
          id: child.thread,
          projectId,
          kind: "subagent",
          parent: { threadId: "thread-1", spawnedBy: "run-1", key: `key-${child.run}` },
          ownerPrincipal: { type: "user", id: "usr-1" },
          title: undefined,
          status: "active",
          activeRunId: child.active,
          lastMessageAt: new Date("2026-07-01T12:00:01.000Z"),
          messageCount: 1,
          createdAt: new Date("2026-07-01T12:00:01.000Z"),
          updatedAt: new Date(
            child.active ? "2026-07-01T12:00:01.000Z" : "2026-07-01T12:00:05.000Z"
          ),
        }))
      )
      for (const child of children) {
        await expect(
          storage.agents.messages.list({ projectId, threadId: child.thread })
        ).resolves.toMatchObject({
          messages: [
            {
              runId: child.run,
              role: "user",
              seq: 1,
              parts: [{ type: "text", text: `Task of ${child.run}` }],
            },
          ],
          total: 1,
        })
        const run = await storage.agents.runs.getById({ projectId, id: child.run })
        expect(run).toMatchObject({ kind: "subagent", threadId: child.thread })
        await expect(
          storage.agents.messages.getById({
            projectId,
            id: run?.kind === "subagent" ? run.triggerMessageId : "",
          })
        ).resolves.toMatchObject({ threadId: child.thread, seq: 1 })
      }
      await expect(storage.agents.threads.list({ projectId })).resolves.toMatchObject({
        threads: [{ id: "thread-1", kind: "conversation" }],
        total: 1,
      })

      // A child run has a thread from now on, and a conversation's children go with it.
      const refused = await Promise.resolve(
        sql`UPDATE agent_runs SET thread_id = NULL WHERE id = 'legacy-child'`
      ).catch((error: unknown) => error)
      expect(refused).toMatchObject({ code: "23514" })
      await sql`DELETE FROM agent_threads WHERE id = 'thread-1'`
      expect(await sql`SELECT id FROM agent_threads`).toHaveLength(0)
    })
  })

  test("scopes a run's context checkpoint to its thread and keeps existing ones", async () => {
    // Removal proof: drop 072's DO block; the project-wide constraint stays, and the copy of
    // `run-2`'s checkpoint into another thread violates it.
    const index = indexOf("072-forked-context-checkpoints")
    await withDatabase(
      { migrateThrough: index },
      async ({ storage, sql, schemaName, migrateThrough }) => {
        const uniqueConstraints = async () => {
          const rows = await sql.unsafe<{ definition: string }[]>(
            `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid = $1::regclass AND contype = 'u' ORDER BY 1`,
            [`${quoteIdent(schemaName)}.agent_context_checkpoints`]
          )
          return rows.map((row) => row.definition)
        }

        await seedCompactedThread(storage, sql)
        expect(await uniqueConstraints()).toEqual(["UNIQUE (project_id, created_by_run_id)"])

        await migrateThrough(index + 1)
        expect(await uniqueConstraints()).toEqual([
          "UNIQUE (project_id, thread_id, created_by_run_id)",
        ])
        await expect(
          storage.agents.checkpoints.getLatest({ projectId: "project-a", threadId: "thread-1" })
        ).resolves.toMatchObject({ id: "checkpoint-1", createdByRunId: "run-2" })

        // What a fork writes: the same run's checkpoint, in another thread.
        await storage.agents.threads.create({
          projectId: "project-a",
          id: "thread-fork",
          ownerPrincipal: { type: "user", id: "usr-2" },
        })
        await sql.unsafe(
          `INSERT INTO ${quoteIdent(schemaName)}.agent_context_checkpoints
          SELECT project_id, 'checkpoint-copy', 'thread-fork', created_by_run_id,
            previous_checkpoint_id, reason, summary, summary_format_version,
            summarized_through_seq, observed_head_seq, estimated_input_tokens_before,
            estimated_input_tokens_after, summary_model_id, created_at
          FROM ${quoteIdent(schemaName)}.agent_context_checkpoints WHERE id = 'checkpoint-1'`
        )
        await expect(
          storage.agents.checkpoints.getLatest({ projectId: "project-a", threadId: "thread-fork" })
        ).resolves.toMatchObject({ id: "checkpoint-copy", createdByRunId: "run-2" })
      }
    )
  })

  test("keeps every Action run readable as a terminal record", async () => {
    // Removal proofs: drop the `jsonb_set` on `{details,phase}` from 061, and the enqueue failure
    // below keeps phase 'enqueue', which `parseActionRunFailure` rejects. Drop the UPDATE that
    // joins `ontology_commits`, and the runs whose edits committed are recorded as failed.
    const index = indexOf("061-terminal-action-runs")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const failure = (code: string, retryable: boolean, phase: string) =>
        JSON.stringify({
          code,
          message: "Stored failure.",
          retryable,
          at: "2026-01-01T00:00:02.000Z",
          details: { actionId: "send-quote", runId: "ignored", phase },
        })
      const insertRun = async (
        id: string,
        status: string,
        phase: string | null,
        startedAt: string | null,
        finishedAt: string | null,
        error: string | null
      ) => {
        await sql.unsafe(
          `
            INSERT INTO executions (
              project_id, id, executor_kind, executor_id, source_kind, source_id,
              correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
              created_at
            ) VALUES (
              'p', $1, 'action', $2, 'event', 'event', $1, 'trustedPrimitive', 'action',
              'send-quote', '2026-01-01T00:00:00.000Z'
            )
          `,
          [`execution-${id}`, id]
        )
        await sql.unsafe(
          `
            INSERT INTO action_runs (
              project_id, id, execution_id, action_id, subject_kind, status, phase, queued_at,
              started_at, finished_at, params, idempotency_key, error
            ) VALUES (
              'p', $1, $2, 'send-quote', 'none', $3, $4, '2026-01-01T00:00:00.000Z', $5, $6,
              '{"amount": 1}', $7, $8::text::jsonb
            )
          `,
          [id, `execution-${id}`, status, phase, startedAt, finishedAt, `action:p:${id}`, error]
        )
      }
      const started = "2026-01-01T00:00:01.000Z"
      const finished = "2026-01-01T00:00:02.000Z"
      const committedAt = "2026-01-01T00:00:03.000Z"
      await insertRun("queued", "queued", "request", null, null, null)
      await insertRun("running", "running", "edits", started, null, null)
      await insertRun(
        "cancelled",
        "cancelled",
        "cancelled",
        started,
        finished,
        failure("runtime.cancelled", false, "cancelled")
      )
      await insertRun(
        "enqueue-failed",
        "failed",
        "enqueue",
        null,
        finished,
        failure("queue.enqueue_failed", true, "enqueue")
      )
      await insertRun("unexplained", "failed", "commit", started, finished, null)
      await insertRun("succeeded", "succeeded", "commit", started, finished, null)
      // Runs a crash left running after their edits committed.
      for (const [id, phase] of [
        ["committed", "commit"],
        ["committed-in-effects", "effects"],
      ] as const) {
        await insertRun(id, "running", phase, started, null, null)
        await sql.unsafe(
          `
            INSERT INTO ontology_commits (
              project_id, id, idempotency_key, request_hash, execution_id, origin_kind,
              origin_run_id, origin, ontology_revision, intent, result, committed_at
            ) VALUES (
              'p', $1, $2, 'hash', $3, 'action', $4, '{}', 'revision', '{}', '{}', $5
            )
          `,
          [`commit-${id}`, `action:${id}:edits`, `execution-${id}`, id, committedAt]
        )
      }

      await migrateThrough(index + 1)
      const listed = await storage.actionRuns.list({ projectId: "p", limit: 10 })
      const runs = new Map(listed.runs.map((run) => [run.id, run]))

      expect(runs.get("queued")).toMatchObject({
        status: "failed",
        phase: "validation",
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        error: {
          code: "internal.unexpected",
          message: "Abandoned: Actions now run synchronously; this run never finished.",
          details: { actionId: "send-quote", runId: "queued", phase: "validation" },
        },
      })
      expect(runs.get("running")).toMatchObject({
        status: "failed",
        phase: "edits",
        startedAt: new Date(started),
        error: { code: "internal.unexpected", details: { phase: "edits" } },
      })
      expect(runs.get("running")?.finishedAt.getTime()).toBeGreaterThan(Date.parse(started))
      expect(runs.get("cancelled")).toMatchObject({
        status: "failed",
        phase: "validation",
        finishedAt: new Date(finished),
        error: { code: "runtime.cancelled", details: { phase: "validation" } },
      })
      expect(runs.get("enqueue-failed")).toMatchObject({
        status: "failed",
        phase: "validation",
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        error: { code: "internal.unexpected", retryable: false, message: "Stored failure." },
      })
      expect(runs.get("unexplained")).toMatchObject({
        status: "failed",
        phase: "commit",
        error: {
          code: "internal.unexpected",
          message: "This run failed before Sixb recorded why.",
          at: finished,
          details: { phase: "commit" },
        },
      })
      expect(runs.get("succeeded")).toMatchObject({ status: "succeeded", phase: "commit" })
      expect(runs.get("committed")).toMatchObject({
        status: "succeeded",
        phase: "commit",
        finishedAt: new Date(committedAt),
      })
      expect(runs.get("committed")?.error).toBeUndefined()
      expect(runs.get("committed")?.effects).toBeUndefined()
      expect(runs.get("committed-in-effects")).toMatchObject({
        status: "succeeded",
        phase: "effects",
        finishedAt: new Date(committedAt),
        effects: {
          status: "failed",
          error: {
            code: "internal.unexpected",
            message: "Abandoned: Actions now run synchronously; these effects never finished.",
            details: { actionId: "send-quote", runId: "committed-in-effects", phase: "effects" },
          },
        },
      })
      expect(await readTableColumns(sql, "action_runs")).not.toContain("queued_at")
      const refusal = await sql
        .unsafe(
          `INSERT INTO action_runs (
            project_id, id, execution_id, action_id, subject_kind, status, phase, started_at,
            finished_at, params, idempotency_key
          ) VALUES ('p', 'late', 'execution-queued', 'send-quote', 'none', 'queued',
            'validation', now(), now(), '{}', 'late')`
        )
        .then(
          () => "inserted",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        )
      expect(refusal).toContain("action_runs_status_check")
    })
  })

  test("Action runs from before 141 stay, and a writeback can be simulated with its source", async () => {
    // Removal proofs: drop 141's DO block and its old check rejects the simulated writebacks
    // below. Drop the source check and the writebacks with a missing, unknown or stray source are
    // admitted. Drop a NOT VALID and that check validates every row under the lock.
    const index = indexOf("141-simulated-action-writebacks")
    await withDatabase({ migrateThrough: index }, async ({ storage, sql, migrateThrough }) => {
      const at = "2026-01-01T00:00:01.000Z"
      // A failed writeback fails its run with the same failure.
      const failure = JSON.stringify({
        code: "action.phase_failed",
        message: "Upstream rejected it.",
        retryable: false,
        at,
        details: { actionId: "send-quote", runId: "failed-writeback", phase: "writeback" },
      })
      const insertRun = async (
        id: string,
        writeback: {
          readonly status: string
          readonly result?: string
          readonly source?: string
          readonly error?: string
        }
      ) => {
        await sql.unsafe(
          `
            INSERT INTO executions (
              project_id, id, executor_kind, executor_id, source_kind, source_id,
              correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
              created_at
            ) VALUES (
              'p', $1, 'action', $2, 'event', 'event', $1, 'trustedPrimitive', 'action',
              'send-quote', $3
            )
          `,
          [`execution-${id}`, id, at]
        )

        const failed = writeback.status === "failed"
        const source = writeback.source === undefined ? "" : "writeback_source, "
        await sql.unsafe(
          `
            INSERT INTO action_runs (
              project_id, id, execution_id, action_id, subject_kind, status, phase, started_at,
              finished_at, params, idempotency_key, writeback_status, writeback_completed_at,
              writeback_result, writeback_error, ${source} error
            ) VALUES (
              'p', $1, $2, 'send-quote', 'none', $3, $4, $5, $5, '{"amount": 1}', $6, $7, $5,
              $8::text::jsonb, $9::text::jsonb, ${source === "" ? "" : "$11, "} $10::text::jsonb
            )
          `,
          [
            id,
            `execution-${id}`,
            failed ? "failed" : "succeeded",
            failed ? "writeback" : "commit",
            at,
            `action:p:${id}`,
            writeback.status,
            writeback.result ?? null,
            writeback.error ?? null,
            failed ? failure : null,
            ...(writeback.source === undefined ? [] : [writeback.source]),
          ]
        )
      }
      const refusal = (id: string, writeback: Parameters<typeof insertRun>[1]) =>
        insertRun(id, writeback).then(
          () => "inserted",
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        )

      await insertRun("succeeded-writeback", { status: "succeeded", result: '{"quoteId": "q_1"}' })
      await insertRun("failed-writeback", { status: "failed", error: failure })
      const list = async () =>
        (await storage.actionRuns.list({ projectId: "p", limit: 10, order: "asc" })).runs
      const before = await list()
      expect(before).toHaveLength(2)
      expect(await refusal("early", { status: "simulated", result: "1" })).toContain(
        "action_runs_writeback_status_check"
      )

      await migrateThrough(index + 1)

      expect(await list()).toEqual(before)

      await insertRun("declared", {
        status: "simulated",
        result: '{"quoteId": "sim"}',
        source: "declared",
      })
      await insertRun("requested", { status: "simulated", result: "null", source: "request" })
      expect(await storage.actionRuns.getById({ projectId: "p", id: "declared" })).toMatchObject({
        writeback: { status: "simulated", result: { quoteId: "sim" }, source: "declared" },
      })
      expect(await storage.actionRuns.getById({ projectId: "p", id: "requested" })).toMatchObject({
        writeback: { status: "simulated", result: null, source: "request" },
      })

      // A simulated writeback names its source, and only a simulated one has a source.
      for (const [id, writeback] of [
        ["unsourced", { status: "simulated", result: "1" }],
        ["unknown-source", { status: "simulated", result: "1", source: "upstream" }],
        ["sourced-success", { status: "succeeded", result: "1", source: "declared" }],
      ] as const) {
        expect(await refusal(id, writeback)).toContain("action_runs_writeback_source_check")
      }

      const checks = await sql.unsafe<{ conname: string; convalidated: boolean }[]>(
        `SELECT conname, convalidated FROM pg_constraint
         WHERE conrelid = 'action_runs'::regclass
           AND conname IN ('action_runs_writeback_status_check', 'action_runs_writeback_source_check')
         ORDER BY conname`
      )
      expect([...checks]).toEqual([
        { conname: "action_runs_writeback_source_check", convalidated: false },
        { conname: "action_runs_writeback_status_check", convalidated: false },
      ])
    })
  })

  // Removal proof: drop the UPDATE from 062 and the Atlas browser session stays active, listed
  // among the person's sessions though no cookie can reach it.
  test("ends Atlas's browser sessions and keeps the app's and native ones", async () => {
    const index = indexOf("062-drop-auth-audience")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      await sql.unsafe(
        `INSERT INTO auth_users (project_id, id, email, status, created_at, updated_at)
        VALUES ('p', 'usr_1', 'ava@acme.com', 'active', now(), now())`
      )
      // A native (CLI) session has a refresh token, a client name and a short access expiry;
      // the bearer-state constraint requires all three together.
      for (const [id, audience, refreshTokenHash, clientName] of [
        ["atlas", "atlas", null, null],
        ["app", "app", null, null],
        ["native", "atlas", "refresh-hash", "Sixb CLI"],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO auth_sessions (
            project_id, id, user_id, strategy_id, audience, token_hash, created_at, expires_at,
            refresh_token_hash, client_name, access_expires_at
          ) VALUES (
            'p', $1, 'usr_1', 'magic-link', $2, $3, now(), now() + interval '1 day', $4, $5,
            CASE WHEN $4::text IS NULL THEN NULL ELSE now() + interval '1 hour' END
          )`,
          [id, audience, `hash-${id}`, refreshTokenHash, clientName]
        )
      }

      await migrateThrough(index + 1)

      const rows = await sql.unsafe<{ id: string; revoked: boolean }[]>(
        "SELECT id, revoked_at IS NOT NULL AS revoked FROM auth_sessions ORDER BY id"
      )
      expect(rows.map((row) => [row.id, row.revoked])).toEqual([
        ["app", false],
        ["atlas", true],
        ["native", false],
      ])
      expect(await readTableColumns(sql, "auth_sessions")).not.toContain("audience")
    })
  })

  test("migrates failed run records from the version 10 main schema", async () => {
    await withDatabase({ migrateThrough: 10 }, async ({ sql, migrateThrough }) => {
      await sql.unsafe(`
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
          authority_kind, authority_primitive_kind, authority_primitive_id, created_at
        ) VALUES (
          'project-a', 'execution-action-legacy', 'action', 'action-legacy', 'event',
          'event-action-legacy', 'correlation-action-legacy', 'trustedPrimitive', 'action',
          'approve', '2026-08-10T12:00:00.000Z'
        );

        INSERT INTO sync_runs (
          project_id, id, sync_id, dataset_id, mode, status, started_at, finished_at,
          error_name, error_message
        ) VALUES (
          'project-a', 'sync-legacy', 'sync.orders', 'orders', 'snapshot', 'failed',
          '2026-08-10T12:00:00.000Z', '2026-08-10T12:01:00.000Z',
          'ProviderError', 'secret sync diagnostic'
        );

        INSERT INTO action_runs (
          project_id, id, execution_id, action_id, subject_kind, status, phase, queued_at,
          finished_at, params, idempotency_key, error_name, error_message, error_phase
        ) VALUES (
          'project-a', 'action-legacy', 'execution-action-legacy', 'approve', 'none', 'failed',
          'enqueue',
          '2026-08-10T12:00:00.000Z', '2026-08-10T12:01:00.000Z', '{}'::jsonb,
          'action-legacy', 'QueueError', 'secret queue diagnostic', 'enqueue'
        );
      `)

      // Up to the execution links of 021, which reject legacy runs.
      await expect(migrateThrough(indexOf("021-sync-pipeline-executions"))).resolves.toMatchObject({
        status: "migrated",
      })

      const [sync] = await sql.unsafe<Array<{ readonly error: unknown }>>(
        "SELECT error FROM sync_runs WHERE id = 'sync-legacy'"
      )
      const [action] = await sql.unsafe<Array<{ readonly error: unknown }>>(
        "SELECT error FROM action_runs WHERE id = 'action-legacy'"
      )
      expect(parseSixbFailure(sync?.error, SYNC_RUN_FAILURE_CODES)).toMatchObject({
        code: "internal.unexpected",
        message: "An unexpected internal error occurred.",
        details: { syncId: "sync.orders", runId: "sync-legacy" },
      })
      // 061 later rewrites this failure: enqueue failures and phases are gone.
      expect(parseSixbFailure(action?.error)).toMatchObject({
        code: "queue.enqueue_failed",
        retryable: true,
        details: { actionId: "approve", runId: "action-legacy", phase: "enqueue" },
      })
      expect(JSON.stringify(sync)).not.toContain("secret")
      expect(await readTableColumns(sql, "sync_runs")).not.toContain("error_message")
      expect(await readTableColumns(sql, "action_runs")).not.toContain("error_phase")
    })
  })

  test("ontology outbox failure migration replaces legacy diagnostics with a safe failure", async () => {
    const index = indexOf("018-ontology-outbox-failure-record")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      await sql.unsafe(`
        INSERT INTO ontology_outbox (
          project_id, id, commit_id, commit_ordinal, envelope, available_at,
          attempts, published_at, last_error, created_at
        ) VALUES
          (
            'project-a', 'event-failed', 'commit-failed', 0,
            '{"type":"object.created"}'::jsonb, '2026-08-10T12:01:00.000Z',
            2, NULL, 'Error: broker unavailable', '2026-08-10T12:00:00.000Z'
          ),
          (
            'project-a', 'event-stopped', 'commit-stopped', 0,
            '{"type":"object.updated"}'::jsonb, '2026-08-10T12:02:00.000Z',
            1, NULL, 'Outbox dispatcher stopped before publication completed.',
            '2026-08-10T12:00:00.000Z'
          )
      `)

      // Only through 018: its rows have no commit, so 054 would rightly refuse them.
      await migrateThrough(index + 1)

      const rows = await sql.unsafe<
        Array<{ readonly id: string; readonly last_failure: unknown | null }>
      >("SELECT id, last_failure FROM ontology_outbox ORDER BY id")
      expect(parseSixbFailure(rows[0]?.last_failure, ["event.delivery_failed"])).toEqual({
        code: "event.delivery_failed",
        message: "Event delivery failed.",
        retryable: true,
        at: "2026-08-10T12:01:00.000Z",
        details: {
          attempts: 2,
          eventIds: ["event-failed"],
          eventTypes: ["object.created"],
          migratedFromLegacyLastError: true,
          timestampSource: "availableAt",
        },
      })
      expect(rows[1]).toEqual({ id: "event-stopped", last_failure: null })
      expect(await readTableColumns(sql, "ontology_outbox")).toContain("last_failure")
      expect(await readTableColumns(sql, "ontology_outbox")).not.toContain("last_error")
    })
  })

  describe("054 slim ontology outbox", () => {
    const index = indexOf("054-slim-ontology-outbox")
    const outbox: OutboxAt053 = {
      commit: {
        projectId: "p",
        id: "c-1",
        committedAt: "2026-10-01T08:00:00.000Z",
        origin: { kind: "runtime", requestId: "req-1" },
      },
      /** What the execution below says, and what 053 copied onto the commit. */
      execution: {
        correlationId: "correlation-1",
        executor: { type: "request", requestId: "req-1" },
      },
      drafts: [
        {
          type: "object.created",
          payload: { objectTypeId: "Room", primaryId: "r-1", properties: { b: 2, a: [1] } },
        },
        {
          type: "link.updated",
          payload: {
            sourceTypeId: "Room",
            sourceId: "r-1",
            linkId: "site",
            targetTypeId: "Site",
            targetId: "s-1",
            properties: { since: 2020 },
            propertyChanges: { since: { operation: "updated", before: 2019, after: 2020 } },
          },
        },
        {
          type: "telemetry.appended",
          payload: {
            objectTypeId: "Room",
            objectId: "r-1",
            propertyId: "temperature",
            value: 21.5,
            at: "2026-10-01T07:59:00.000Z",
            unit: "celsius",
          },
        },
      ],
    }
    const { commit, execution, drafts } = outbox
    const envelopes = envelopesAt053(outbox)

    /** Stores `commit` and its events as 053 stored them. */
    async function seedAt053(sql: SQL, stored: readonly EnvelopeAt053[]) {
      await sql`
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
          authority_kind, created_at
        ) VALUES (
          'p', 'x-1', 'request', 'req-1', 'http', 'req-1', 'correlation-1', 'disabled',
          ${commit.committedAt}
        )
      `
      await sql`
        INSERT INTO ontology_commits (
          project_id, id, idempotency_key, request_hash, execution_id, origin_kind, origin,
          executor, ontology_revision, intent, result, committed_at
        ) VALUES (
          'p', 'c-1', 'runtime:c-1', 'hash', 'x-1', 'runtime',
          ${jsonParameter(sql, commit.origin)}, ${jsonParameter(sql, execution.executor)},
          'revision', '{}'::jsonb, '{}'::jsonb, ${commit.committedAt}
        )
      `
      for (const envelope of stored) {
        await sql`
          INSERT INTO ontology_outbox (
            project_id, id, commit_id, commit_ordinal, envelope, available_at, created_at
          ) VALUES (
            'p', ${envelope.id}, 'c-1', ${envelope.commitOrdinal}, ${jsonParameter(sql, envelope)},
            ${commit.committedAt}, ${commit.committedAt}
          )
        `
      }
    }

    // Removal proof: keep `propertyChanges` in a created draft; the stored events no longer equal
    // the drafts, and the ones read no longer equal the events written now.
    test("keeps every pending event and delivers it as an event written now", async () => {
      await withDatabase({ migrateThrough: index }, async ({ storage, sql }) => {
        await seedAt053(sql, envelopes)
        await expect(migrateStorage(storage)).resolves.toMatchObject({ status: "migrated" })

        expect(await readTableColumns(sql, "ontology_outbox")).not.toContain("envelope")
        const commitColumns = await readTableColumns(sql, "ontology_commits")
        expect(commitColumns).not.toContain("requested_by")
        expect(commitColumns).not.toContain("executor")
        expect([...(await sql`SELECT event FROM ontology_outbox ORDER BY commit_ordinal`)]).toEqual(
          drafts.map((event) => ({ event }))
        )
        const pending = await storage.ontology.outbox.read({ projectId: "p", limit: 10 })
        expect(pending).toStrictEqual(eventsAfter054(outbox))
      })
    })

    // Removal proof: drop the DO block from 054; the tampered event is converted and would reach
    // consumers with its execution's correlation id instead of its own.
    test("refuses to convert an event that would not rebuild from its commit", async () => {
      await withDatabase({ migrateThrough: index }, async ({ storage, sql }) => {
        const [first, ...rest] = envelopes
        await seedAt053(sql, [{ ...first!, correlationId: "elsewhere" }, ...rest])
        await expect(migrateStorage(storage)).rejects.toThrow(
          "1 outbox events would not rebuild from their commit"
        )
        expect(await readTableColumns(sql, "ontology_outbox")).toContain("envelope")
      })
    })
  })

  test("webhook delivery failure migration replaces legacy diagnostics with a safe failure", async () => {
    const index = indexOf("019-webhook-delivery-failure-record")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      await sql.unsafe(`
        INSERT INTO webhook_deliveries (
          project_id, connector_id, webhook_id, idempotency_key, status,
          received_at, completed_at, failed_at, error
        ) VALUES
          (
            'project-a', 'github', 'events', 'delivery-failed-at', 'failed',
            '2026-08-10T12:00:00.000Z', NULL, '2026-08-10T12:01:00.000Z',
            'Error: handler unavailable'
          ),
          (
            'project-a', 'stripe', 'payments', 'delivery-received-at', 'failed',
            '2026-08-10T12:02:00.000Z', NULL, NULL,
            'Error: legacy row without failure time'
          )
      `)

      // Stop at 019: later authority migrations deliberately reject these legacy deliveries.
      await expect(migrateThrough(index + 1)).resolves.toMatchObject({ status: "migrated" })

      const rows = await sql.unsafe<
        Array<{ readonly idempotency_key: string; readonly failure: unknown | null }>
      >("SELECT idempotency_key, failure FROM webhook_deliveries ORDER BY idempotency_key")
      expect(rows[0]?.idempotency_key).toBe("delivery-failed-at")
      expect(parseSixbFailure(rows[0]?.failure, LEGACY_WEBHOOK_DELIVERY_FAILURE_CODES)).toEqual({
        code: "webhook.delivery_failed",
        message: "Webhook delivery failed.",
        retryable: true,
        at: "2026-08-10T12:01:00.000Z",
        details: {
          connectorId: "github",
          webhookId: "events",
          idempotencyKey: "delivery-failed-at",
          migratedFromLegacyError: true,
          timestampSource: "failedAt",
        },
      })
      expect(parseSixbFailure(rows[1]?.failure, LEGACY_WEBHOOK_DELIVERY_FAILURE_CODES)).toEqual({
        code: "webhook.delivery_failed",
        message: "Webhook delivery failed.",
        retryable: true,
        at: "2026-08-10T12:02:00.000Z",
        details: {
          connectorId: "stripe",
          webhookId: "payments",
          idempotencyKey: "delivery-received-at",
          migratedFromLegacyError: true,
          timestampSource: "receivedAt",
        },
      })
      expect(await readTableColumns(sql, "webhook_deliveries")).toContain("failure")
      expect(await readTableColumns(sql, "webhook_deliveries")).not.toContain("error")
    })
  })

  test("recorded old checksums are rejected before schema mutation", async () => {
    await withDatabase({}, async ({ storage, sql }) => {
      await sql.unsafe(
        "UPDATE sixb_migrations SET checksum = 'old-checksum' WHERE adapter_id = $1 AND version = 1",
        [POSTGRES_STORAGE_ADAPTER_ID]
      )

      await expect(migrateStorage(storage)).rejects.toThrow("checksum")
      expect((await readMigrationRows(sql))[0]?.checksum_length).toBe("old-checksum".length)
      expect(await readTableNames(sql)).toContain("ontology_outbox")
    })
  })

  test("fresh schema installs the exact ontology table set, provenance columns, and no retired column", async () => {
    await withDatabase({}, async ({ sql }) => {
      expect((await readTableNames(sql)).filter((name) => name.startsWith("ontology_"))).toEqual([
        "ontology_commits",
        "ontology_link_overrides",
        "ontology_links_pending",
        "ontology_migration_run_lanes",
        "ontology_migration_runs",
        "ontology_migration_staged_values",
        "ontology_migrations_settled",
        "ontology_object_overrides",
        "ontology_outbox",
        "ontology_source_roots",
        "ontology_source_rows",
        "ontology_sources",
        "ontology_type_shapes",
      ])
      // A commit references its execution; who asked and what wrote live only there.
      const commitColumns = await readTableColumns(sql, "ontology_commits")
      for (const copy of ["actor", "requested_by", "executor", "correlation_id"]) {
        expect(commitColumns).not.toContain(copy)
      }
      expect(await readTableColumns(sql, "objects")).toContain("last_commit_id")
      expect(await readTableColumns(sql, "links")).toContain("last_commit_id")
      expect(await readTableColumns(sql, "timeseries")).toContain("last_commit_id")
      expect(await readTableColumns(sql, "ontology_commits")).toContain("execution_id")
      expect(await readTableColumns(sql, "objects")).not.toContain("source_event_id")
      expect(await readTableColumns(sql, "links")).not.toContain("source_event_id")
      expect(await readTableColumns(sql, "timeseries")).not.toContain("source_event_id")
      expect(await readTableNames(sql)).not.toContain("applied_events_objects")
      expect(await readColumnNullable(sql, "objects", "last_commit_id")).toBe("NO")
      expect(await readColumnNullable(sql, "links", "last_commit_id")).toBe("NO")
      expect(await readColumnNullable(sql, "timeseries", "last_commit_id")).toBe("NO")
      expect(await readColumnNullable(sql, "ontology_commits", "execution_id")).toBe("NO")
      expect(await readTableColumns(sql, "timeseries_latest")).toEqual(
        expect.arrayContaining([
          "object_type_id",
          "object_id",
          "property_id",
          "at",
          "last_commit_id",
        ])
      )
      expect(await readTableColumns(sql, "projection_runs")).toEqual(
        expect.arrayContaining([
          "attempt",
          "execution_id",
          "execution_token",
          "queued_at",
          "materialization_protocol",
          "dataset_version_created_at",
          "fixed_batch_size",
          "next_batch_ordinal",
          "next_row_offset",
          "input_exhausted",
          "error",
        ])
      )
      expect(await readColumnNullable(sql, "projection_runs", "execution_id")).toBe("NO")
      expect(await readColumnNullable(sql, "projection_runs", "queued_at")).toBe("NO")
      expect(await readColumnNullable(sql, "projection_runs", "started_at")).toBe("YES")
      expect(await readTableColumns(sql, "workflow_runs")).toEqual(
        expect.arrayContaining(["execution_id"])
      )
      expect(await readTableColumns(sql, "workflow_runs")).not.toEqual(
        expect.arrayContaining([
          "source",
          "requested_by_principal_type",
          "requested_by_principal_id",
        ])
      )
      expect(await readColumnNullable(sql, "workflow_runs", "execution_id")).toBe("NO")
      expect(await readTableColumns(sql, "action_runs")).toContain("execution_id")
      expect(await readColumnNullable(sql, "action_runs", "execution_id")).toBe("NO")
      for (const table of ["sync_runs", "pipeline_runs"] as const) {
        expect(await readColumnNullable(sql, table, "execution_id")).toBe("NO")
        expect(await readColumnNullable(sql, table, "queued_at")).toBe("NO")
        expect(await readColumnNullable(sql, table, "started_at")).toBe("YES")
      }
      expect(await readTableNames(sql)).not.toContain("webhook_deliveries")
      expect(await readTableColumns(sql, "webhook_runs")).not.toContain("delivery_claim_result")
      expect(await readColumnNullable(sql, "webhook_runs", "execution_id")).toBe("NO")
      expect(await readColumnNullable(sql, "webhook_runs", "request_body_bytes")).toBe("NO")
      expect(await readColumnNullable(sql, "webhook_runs", "request_body_sha256")).toBe("NO")
      expect(await readUniqueConstraints(sql, "webhook_runs")).toEqual(
        expect.arrayContaining([
          ["project_id", "execution_id"],
          ["project_id", "connector_id", "webhook_id", "idempotency_key"],
        ])
      )

      // Model-call usage belongs to an execution, which cannot be deleted from under it.
      expect(await readTableForeignKeys(sql, "ai_model_call_usage")).toContainEqual({
        column_name: "execution_id",
        delete_action: "r",
        foreign_column_name: "id",
        foreign_table_name: "executions",
      })
      expect(await readTableColumns(sql, "workflow_agent_node_runs")).toContain("actor_id")
      for (const [table, retired] of [
        ["auth_sessions", ["audience"]],
        ["ai_model_call_usage", ["execution_kind", "requester_principal_id"]],
        [
          "agent_runs",
          [
            "agent_id",
            "requester_group_ids",
            "usage_input_tokens",
            "usage_output_tokens",
            "usage_total_tokens",
            "usage_reasoning_tokens",
            "usage_cached_input_tokens",
          ],
        ],
        ["agent_threads", ["agent_id"]],
        ["workflow_agent_node_runs", ["agent_id", "usage"]],
        ["workflow_runs", ["requester_group_ids"]],
      ] as const) {
        const columns = await readTableColumns(sql, table)
        for (const column of retired) expect(columns).not.toContain(column)
      }
    })
  })

  test("widens the kernel operation check without validating every execution", async () => {
    // Removal proof: drop `NOT VALID` from 111's ADD CONSTRAINT; the check is then validated,
    // which scans `executions` under the migration's ACCESS EXCLUSIVE lock.
    await withDatabase({}, async ({ sql }) => {
      const rows = await sql<{ convalidated: boolean }[]>`
        SELECT convalidated
        FROM pg_constraint
        WHERE conrelid = 'executions'::regclass
          AND conname = 'executions_authority_kernel_operation_check'
      `

      expect([...rows]).toEqual([{ convalidated: false }])
    })
  })

  test("backfills canonical workflow outputs by node index", async () => {
    await withDatabase({ migrate: false }, async ({ sql, schemaName, context }) => {
      await sql.unsafe(`CREATE SCHEMA ${quoteIdent(schemaName)}`)
      await steps[0]!.up(context)
      await sql.unsafe(`
        INSERT INTO workflow_runs (
          project_id, id, workflow_id, status, input, started_at
        ) VALUES
          ('project-a', 'data-run', 'data-workflow', 'succeeded', '{"seed":true}', '2026-01-01T00:00:00.000Z'),
          ('project-a', 'action-run', 'action-workflow', 'succeeded', '{"seed":"kept"}', '2026-01-01T00:00:00.000Z'),
          ('project-a', 'failed-run', 'data-workflow', 'failed', '{"seed":false}', '2026-01-01T00:00:00.000Z');

        INSERT INTO workflow_node_runs (
          project_id, id, workflow_run_id, workflow_id, node_index, node_type,
          node_id, node_key, status, input, started_at, output
        ) VALUES
          ('project-a', 'data-run:node:2', 'data-run', 'data-workflow', 2, 'step',
           'early', 'early', 'succeeded', '{}', '2026-01-01T00:00:00.000Z', '{"winner":2}'),
          ('project-a', 'data-run:node:10', 'data-run', 'data-workflow', 10, 'step',
           'final-data', 'finalData', 'succeeded', '{}', '2026-01-01T00:00:00.000Z', '{"winner":10}'),
          ('project-a', 'data-run:node:11', 'data-run', 'data-workflow', 11, 'action',
           'notify', 'notify', 'succeeded', '{}', '2026-01-01T00:00:00.000Z', '{"actionRunId":"act-1"}'),
          ('project-a', 'action-run:node:0', 'action-run', 'action-workflow', 0, 'action',
           'notify', 'notify', 'succeeded', '{}', '2026-01-01T00:00:00.000Z', '{"actionRunId":"act-2"}');
      `)

      await steps[1]!.up(context)

      const rows = await sql.unsafe<{ id: string; output: unknown }[]>(
        "SELECT id, output FROM workflow_runs ORDER BY id"
      )
      expect([...rows]).toEqual([
        { id: "action-run", output: { seed: "kept" } },
        { id: "data-run", output: { winner: 10 } },
        { id: "failed-run", output: null },
      ])
    })
  })

  test("rewrites legacy intervention actors to the canonical principal shape", async () => {
    // Regression proof: remove 046; the legacy { principalType, principalId } values survive.
    const index = indexOf("046-workflow-intervention-principals")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      await sql.unsafe(`
        INSERT INTO workflow_interventions (
          project_id, id, workflow_id, workflow_run_id, node_run_id, node_index, node_id,
          node_key, intervention_id, input, default_response, status, requested_at,
          submitted_by, cancelled_by
        ) VALUES
          ('project-a', 'submitted', 'wf', 'run', 'node-run', 0, 'node', 'node', 'review',
           '{}', '{}', 'submitted', '2026-01-01T00:00:00.000Z',
           '{"principalType":"user","principalId":"usr_1"}', NULL),
          ('project-a', 'cancelled', 'wf', 'run', 'node-run', 0, 'node', 'node', 'review',
           '{}', '{}', 'cancelled', '2026-01-01T00:00:00.000Z',
           NULL, '{"principalType":"system","principalId":"workflow-timeout"}'),
          ('project-a', 'current', 'wf', 'run', 'node-run', 0, 'node', 'node', 'review',
           '{}', '{}', 'submitted', '2026-01-01T00:00:00.000Z',
           '{"type":"serviceAccount","id":"sa_1"}', NULL),
          ('project-a', 'pending', 'wf', 'run', 'node-run', 0, 'node', 'node', 'review',
           '{}', '{}', 'pending', '2026-01-01T00:00:00.000Z', NULL, NULL);
      `)

      await steps[index]!.up(context)

      const rows = await sql.unsafe<{ id: string; submitted_by: unknown; cancelled_by: unknown }[]>(
        "SELECT id, submitted_by, cancelled_by FROM workflow_interventions ORDER BY id"
      )
      expect([...rows]).toEqual([
        {
          id: "cancelled",
          submitted_by: null,
          cancelled_by: { type: "system", id: "workflow-timeout" },
        },
        {
          id: "current",
          submitted_by: { type: "serviceAccount", id: "sa_1" },
          cancelled_by: null,
        },
        { id: "pending", submitted_by: null, cancelled_by: null },
        { id: "submitted", submitted_by: { type: "user", id: "usr_1" }, cancelled_by: null },
      ])
    })
  })

  // Each migration links existing rows to a durable execution, which a legacy row cannot honestly
  // have: it must fail, and leave every table it touches as it was.
  test.each([
    [
      "workflow run",
      "005-workflow-executions",
      `INSERT INTO workflow_runs (project_id, id, workflow_id, status, input, started_at)
       VALUES ('project-a', 'legacy-run', 'legacy-workflow', 'queued', '{}',
         '2026-01-01T00:00:00.000Z')`,
      ["workflow_runs"],
    ],
    [
      "Action run",
      "008-action-executions",
      `INSERT INTO action_runs (
         project_id, id, action_id, subject_kind, status, phase, queued_at, params, idempotency_key
       ) VALUES (
         'project-a', 'legacy-action-run', 'legacy-action', 'none', 'queued', 'request',
         '2026-01-01T00:00:00.000Z', '{}', 'action:project-a:legacy-action-run'
       )`,
      ["action_runs"],
    ],
    [
      "Agent run",
      "009-agent-executions",
      `INSERT INTO agent_runs (
         project_id, id, thread_id, agent_id, trigger_message_id, status, created_at
       ) VALUES (
         'project-a', 'legacy-agent-run', 'legacy-thread', 'legacy-agent',
         'legacy-message', 'queued', '2026-01-01T00:00:00.000Z'
       )`,
      ["agent_runs"],
    ],
    [
      "Sync run",
      "021-sync-pipeline-executions",
      `INSERT INTO sync_runs (project_id, id, sync_id, dataset_id, mode, status, started_at)
       VALUES ('project-a', 'legacy-sync-run', 'sync-orders', 'raw.orders', 'snapshot',
         'running', '2026-01-01T00:00:00.000Z')`,
      ["sync_runs", "pipeline_runs"],
    ],
    [
      "Pipeline run",
      "021-sync-pipeline-executions",
      `INSERT INTO pipeline_runs (project_id, id, pipeline_id, status, started_at)
       VALUES ('project-a', 'legacy-pipeline-run', 'pipeline-orders', 'running',
         '2026-01-01T00:00:00.000Z')`,
      ["sync_runs", "pipeline_runs"],
    ],
    [
      "Projection run",
      "022-projection-executions",
      `INSERT INTO projection_runs (
         project_id, id, projection_id, projection_kind, materialization_protocol,
         dataset_id, dataset_version_id, dataset_version_created_at, ontology_revision,
         projection_revision, ownership_hash, object_type_id, status, started_at, attempt,
         execution_token
       ) VALUES (
         'project-a', 'legacy-projection-run', 'project-devices', 'object', 'replacement',
         'raw.devices', 'version-1', '2026-01-01T00:00:00.000Z', 'ontology-1',
         'projection-1', 'ownership-1', 'Device', 'running',
         '2026-01-01T00:00:00.000Z', 1, 'legacy-token'
       )`,
      ["projection_runs"],
    ],
    [
      "Webhook run",
      "023-webhook-executions",
      `INSERT INTO webhook_runs (
         project_id, id, connector_id, webhook_id, status, method, route, started_at
       ) VALUES (
         'project-a', 'legacy-webhook-run', 'github', 'events', 'running', 'POST',
         '/api/webhooks/github/events', '2026-01-01T00:00:00.000Z'
       )`,
      ["webhook_runs", "webhook_deliveries"],
    ],
    [
      "Webhook delivery",
      "023-webhook-executions",
      `INSERT INTO webhook_deliveries (
         project_id, connector_id, webhook_id, idempotency_key, status, received_at
       ) VALUES (
         'project-a', 'github', 'events', 'delivery-1', 'in_progress', '2026-01-01T00:00:00.000Z'
       )`,
      ["webhook_runs", "webhook_deliveries"],
    ],
    [
      "ontology commit",
      "024-ontology-commit-executions",
      `INSERT INTO ontology_commits (
         project_id, id, idempotency_key, request_hash, origin_kind, origin,
         ontology_revision, intent, result, committed_at
       ) VALUES (
         'project-a', 'legacy-commit', 'runtime:legacy-commit', 'legacy-hash', 'runtime',
         '{"kind":"runtime","requestId":"legacy-request"}', 'ontology-1',
         '{"kind":"edit","mode":"atomic","operationCount":0}',
         '{"kind":"edit","commitId":"legacy-commit","created":true,"eventCount":0,"committedAt":"2026-01-01T00:00:00.000Z","outcomes":[],"changes":{"objects":[],"links":[]}}',
         '2026-01-01T00:00:00.000Z'
       )`,
      ["ontology_commits"],
    ],
  ] as const)(
    "rejects a legacy %s instead of inventing its execution authority (%s)",
    async (_record, migration, legacy, unchanged) => {
      const index = indexOf(migration)
      await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
        await sql.unsafe(legacy)

        await expect(steps[index]!.up(context)).rejects.toThrow()
        for (const table of unchanged) {
          const columns = await readTableColumns(sql, table)
          expect(columns.length).toBeGreaterThan(0)
          expect(columns).not.toContain("execution_id")
        }
      })
    }
  )

  test("untracked existing schema collides and rolls back without conversion", async () => {
    await withDatabase({}, async ({ storage, sql }) => {
      await seedExistingStoreRows(storage)
      await sql.unsafe("DROP TABLE sixb_migrations")

      await expect(migrateStorage(storage)).rejects.toThrow("already exists")
      expect(
        await storage.objects.getByPrimaryId({
          projectId: "project-a",
          objectTypeId: "Room",
          primaryId: "room:101",
        })
      ).toMatchObject({ properties: { name: "Legacy Room" } })
      expect(await readMigrationRows(sql)).toEqual([])
    })
  })

  test("stores a headless connector attempt as the run's single protocol child", async () => {
    await withDatabase({}, async ({ sql }) => {
      expect(await readTableColumns(sql, "connector_connection_runs")).not.toContain(
        "authorization_attempt_id"
      )
      for (const table of [
        "connector_connection_runs",
        "connector_authorization_attempts",
        "connector_connections",
      ]) {
        expect(await readTableColumns(sql, table)).toEqual(
          expect.arrayContaining(["owner_type", "owner_id"])
        )
      }
      expect(await readUniqueConstraints(sql, "connector_authorization_attempts")).toContainEqual([
        "project_id",
        "connector_id",
        "connection_run_id",
      ])
      expect(await readTableForeignKeys(sql, "connector_authorization_attempts")).toContainEqual({
        column_name: "connection_run_id",
        delete_action: "r",
        foreign_column_name: "id",
        foreign_table_name: "connector_connection_runs",
      })
      expect(await readUniqueConstraints(sql, "connector_connections")).toContainEqual([
        "project_id",
        "connector_id",
        "owner_type",
        "owner_id",
        "slot",
      ])
    })
  })

  test("leaves every existing conversation to index, its turns going with their messages", async () => {
    // Removal proofs: drop ON DELETE CASCADE from either foreign key, and the rewound turn's
    // vector or the deleted thread's index state outlives it; drop `0::real <> ANY(embedding)`
    // and a zero vector, which no cosine can score, is kept.
    const index = indexOf("116-agent-turn-vectors")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      const at = "2026-01-01T00:00:00.000Z"
      await sql.unsafe(
        `INSERT INTO agent_threads (
          project_id, id, owner_principal_type, owner_principal_id, status, created_at, updated_at
        ) VALUES ('p', 'thr_1', 'user', 'usr_alice', 'active', $1, $1)`,
        [at]
      )
      await sql.unsafe(
        `INSERT INTO agent_messages (
          project_id, id, thread_id, role, seq, parts, content_version, created_at
        ) VALUES ('p', 'msg_1', 'thr_1', 'user', 1, '[]'::jsonb, 1, $1)`,
        [at]
      )

      await migrateThrough(index + 1)

      // Never indexed, so behind its revision: the repair pass asks for it.
      const revisions = await sql.unsafe<
        { message_revision: string; indexed_revision: string | null }[]
      >("SELECT message_revision, indexed_revision FROM agent_threads")
      expect([...revisions]).toEqual([{ message_revision: "0", indexed_revision: null }])

      const vector = (embedding: string) =>
        sql.unsafe(
          `INSERT INTO agent_turn_vectors (
            project_id, thread_id, message_id, chunk, first_seq, last_seq, turn_at, text,
            configuration, embedding, indexed_at
          ) VALUES ('p', 'thr_1', 'msg_1', 0, 1, 1, $1, 'Question', 'cfg', $2::real[], $1)`,
          [at, embedding]
        )
      const zero = await vector("{0,0}").catch((error: unknown) => error)
      expect(zero).toBeInstanceOf(Error)
      await vector("{0.5,0.25}")
      await sql.unsafe(
        `INSERT INTO agent_thread_index_state (
          project_id, thread_id, configuration, indexed_at
        ) VALUES ('p', 'thr_1', 'cfg', $1)`,
        [at]
      )

      const count = async (table: string) => {
        const [row] = await sql.unsafe<{ count: number }[]>(
          `SELECT COUNT(*)::int AS count FROM ${table}`
        )
        return row?.count
      }

      await sql.unsafe("DELETE FROM agent_messages WHERE id = 'msg_1'")
      expect(await count("agent_turn_vectors")).toBe(0)

      await sql.unsafe("DELETE FROM agent_threads WHERE id = 'thr_1'")
      expect(await count("agent_thread_index_state")).toBe(0)
    })
  })

  test("starts every person in an existing conversation at its newest message", async () => {
    // Removal proofs: drop `owner_principal_type = 'user'` and the system thread's owner breaks
    // the reads' CHECK, which ON CONFLICT does not absorb: the migration fails. Drop the
    // participants' insert and Bob starts with everything unread; take the place from `COUNT(*)`
    // and the gap an edit left lands Alice at 3, before the newest message.
    const index = indexOf("108-agent-thread-reads")
    await withDatabase({ migrateThrough: index }, async ({ sql, migrateThrough }) => {
      const at = "2026-01-01T00:00:00.000Z"
      const thread = (id: string, ownerType: string, ownerId: string) =>
        sql.unsafe(
          `INSERT INTO agent_threads (
            project_id, id, owner_principal_type, owner_principal_id, status, created_at,
            updated_at
          ) VALUES ('p', $1, $2, $3, 'active', $4, $4)`,
          [id, ownerType, ownerId, at]
        )
      await thread("thr_alice", "user", "usr_alice")
      await thread("thr_empty", "user", "usr_alice")
      // Without sign-in, every conversation belongs to system code.
      await thread("thr_system", "system", "system")
      await thread("thr_service", "serviceAccount", "sa_reports")

      for (const [threadId, seq] of [
        ["thr_alice", 1],
        ["thr_alice", 2],
        ["thr_alice", 5],
        ["thr_system", 1],
      ] as const) {
        await sql.unsafe(
          `INSERT INTO agent_messages (
            project_id, id, thread_id, role, seq, parts, content_version, created_at
          ) VALUES ('p', $1, $2, 'user', $3, '[]'::jsonb, 1, $4)`,
          [`msg_${threadId}_${seq}`, threadId, seq, at]
        )
      }
      await sql.unsafe(
        `INSERT INTO agent_thread_participants (
          project_id, thread_id, principal_type, principal_id, added_at, added_by_type,
          added_by_id
        ) VALUES ('p', 'thr_alice', 'user', 'usr_bob', $1, 'user', 'usr_alice')`,
        [at]
      )

      await migrateThrough(index + 1)

      const reads = await sql.unsafe<
        {
          thread_id: string
          principal_type: string
          principal_id: string
          through_seq: number
        }[]
      >(
        `SELECT thread_id, principal_type, principal_id, through_seq FROM agent_thread_reads
           ORDER BY thread_id, principal_id`
      )

      expect([...reads]).toEqual([
        {
          thread_id: "thr_alice",
          principal_type: "user",
          principal_id: "usr_alice",
          through_seq: 5,
        },
        { thread_id: "thr_alice", principal_type: "user", principal_id: "usr_bob", through_seq: 5 },
        {
          thread_id: "thr_empty",
          principal_type: "user",
          principal_id: "usr_alice",
          through_seq: 0,
        },
      ])
    })
  })

  test("AI cost accounting migration preserves existing Phase 1 usage rows", async () => {
    const index = indexOf("026-ai-cost-accounting")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      await sql.unsafe(`
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
          authority_kind, authority_primitive_kind, authority_primitive_id, created_at
        ) VALUES (
          'project-a', 'execution-1', 'workflow', 'workflow-1', 'event', 'event-1',
          'correlation-1', 'trustedPrimitive', 'workflow', 'workflow-1',
          '2026-08-01T11:59:00.000Z'
        );

        INSERT INTO ai_model_call_usage (
          project_id, id, execution_id, attempt, call_id, provider_id, requested_model_id,
          response_id, input_tokens, output_tokens, total_tokens, reporting_status, raw_usage,
          occurred_at, recorded_at
        ) VALUES (
          'project-a', 'usage-1', 'execution-1', 1, 'call-1', 'gateway', 'openai/gpt-5',
          'response-1', 12, 8, 20, 'complete', '{"inputTokens":12,"outputTokens":8}',
          '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:01.000Z'
        );
      `)
      const before = [
        ...(await sql.unsafe<Record<string, unknown>[]>("SELECT * FROM ai_model_call_usage")),
      ]

      await steps[index]!.up(context)

      expect([
        ...(await sql.unsafe<Record<string, unknown>[]>("SELECT * FROM ai_model_call_usage")),
      ]).toEqual(before)
      expect(await readTableColumns(sql, "ai_model_call_valuations")).toEqual(
        expect.arrayContaining(["usage_record_id", "status", "details", "amount_nanos", "rated_at"])
      )
      expect(await readTableColumns(sql, "ai_price_schedules")).toEqual([])
      await sql.unsafe(`
        INSERT INTO ai_model_call_valuations (
          project_id, usage_record_id, status, provider_id, model_id, currency, amount_nanos,
          reason, details, rated_at
        ) VALUES (
          'project-a', 'usage-1', 'rated', 'vercel', 'openai/gpt-5', 'USD', 20,
          NULL, '{"pricingContext":{},"historical":"preserve"}', '2026-08-01T12:00:01.000Z'
        )
      `)
      const oldCost = [...(await sql.unsafe("SELECT * FROM ai_model_call_valuations"))]
      await expect(
        context.exec("UPDATE ai_model_call_valuations SET status = 'reported'")
      ).rejects.toThrow()
      for (const migration of steps.slice(index + 1)) {
        await migration.up(context)
      }
      // Later agent migrations must preserve the native accounting rows and constraints.
      expect([...(await sql.unsafe("SELECT * FROM ai_model_call_valuations"))]).toEqual(oldCost)
      expect([
        ...(await sql.unsafe<Record<string, unknown>[]>("SELECT * FROM ai_model_call_usage")),
      ]).toEqual(
        before.map((row) => ({
          ...row,
          requested_reasoning: null,
          provider_ids: null,
          audio_duration_ms: null,
          model_kind: null,
          image_output_tokens: null,
          audio_output_tokens: null,
          output_images: null,
          input_characters: null,
          output_video_ms: null,
        }))
      )
      await expect(
        context.exec("UPDATE ai_model_call_valuations SET status = 'reported'")
      ).rejects.toThrow()
      await expect(
        context.exec("UPDATE ai_model_call_valuations SET amount_nanos = NULL")
      ).rejects.toThrow()
    })
  })

  test("drops only obsolete run usage projections from an existing schema", async () => {
    // Regression guard: remove migration 020 (or any one DROP COLUMN) and this leaves the old
    // projection column behind; deleting the run rows instead breaks the preservation assertions.
    const index = indexOf("020-drop-run-usage-projections")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      await sql.unsafe(`
        INSERT INTO auth_service_accounts (
          project_id, id, name, status, created_by_system_id, created_at, updated_at
        ) VALUES (
          'project-a', 'agent:sales', 'Sales Agent', 'active', 'test',
          '2026-07-01T11:55:00.000Z', '2026-07-01T11:55:00.000Z'
        );

        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id,
          correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
          created_at
        ) VALUES
          (
            'project-a', 'request-execution-1', 'request', 'request-1', 'http', 'request-1',
            'correlation-1', 'disabled', NULL, NULL, '2026-07-01T11:56:00.000Z'
          ),
          (
            'project-a', 'workflow-execution-1', 'workflow', 'workflow-run-1', 'event',
            'event-1', 'correlation-2', 'trustedPrimitive', 'workflow', 'resolve-transaction',
            '2026-07-01T11:56:00.000Z'
          );

        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id,
          correlation_id, parent_execution_id, authority_kind,
          authority_service_account_id, created_at
        ) VALUES
          (
            'project-a', 'agent-execution-1', 'agent', 'run-1', 'execution',
            'request-execution-1', 'correlation-1', 'request-execution-1', 'principal',
            'agent:sales', '2026-07-01T11:57:00.000Z'
          ),
          (
            'project-a', 'node-execution-1', 'agent', 'node-1', 'execution',
            'workflow-execution-1', 'correlation-2', 'workflow-execution-1', 'principal',
            'agent:sales', '2026-07-01T11:57:00.000Z'
          );

        INSERT INTO agent_runs (
          project_id, id, execution_id, thread_id, agent_id, trigger_message_id, status,
          usage_input_tokens, usage_output_tokens, usage_total_tokens, created_at
        ) VALUES (
          'project-a', 'run-1', 'agent-execution-1', 'thread-1', 'sales', 'message-1',
          'succeeded', 12, 8, 20, '2026-07-01T12:00:00.000Z'
        );

        INSERT INTO workflow_runs (
          project_id, id, execution_id, workflow_id, status, input, started_at
        ) VALUES (
          'project-a', 'workflow-run-1', 'workflow-execution-1', 'resolve-transaction',
          'succeeded', '{}', '2026-07-01T12:00:00.000Z'
        );
        INSERT INTO workflow_node_runs (
          project_id, id, workflow_run_id, workflow_id, node_index, node_type, node_id,
          node_key, status, input, started_at
        ) VALUES (
          'project-a', 'node-1', 'workflow-run-1', 'resolve-transaction', 0, 'agent',
          'resolve-agent', 'resolveAgent', 'succeeded', '{}', '2026-07-01T12:00:00.000Z'
        );
        INSERT INTO workflow_agent_node_runs (
          project_id, node_run_id, execution_id, agent_id, status, prompt, usage, created_at
        ) VALUES (
          'project-a', 'node-1', 'node-execution-1', 'sales', 'succeeded', 'Resolve it',
          '{"inputTokens":12,"outputTokens":8}', '2026-07-01T12:00:00.000Z'
        );
      `)

      await steps[index]!.up(context)

      const agentColumns = await readTableColumns(sql, "agent_runs")
      const workflowColumns = await readTableColumns(sql, "workflow_agent_node_runs")
      expect(agentColumns.some((column) => column.startsWith("usage_"))).toBe(false)
      expect(workflowColumns).not.toContain("usage")
      expect([
        ...(await sql`SELECT id, execution_id, status FROM agent_runs WHERE id = 'run-1'`),
      ]).toEqual([{ id: "run-1", execution_id: "agent-execution-1", status: "succeeded" }])
      expect([
        ...(await sql`
          SELECT node_run_id, execution_id, status FROM workflow_agent_node_runs
          WHERE node_run_id = 'node-1'
        `),
      ]).toEqual([{ node_run_id: "node-1", execution_id: "node-execution-1", status: "succeeded" }])
    })
  })

  test("asks for a check of each video generation still pending at the upgrade", async () => {
    // Removal proof: drop the INSERT from 140; a pending generation waits on a queue job that no
    // longer runs, and its budget stays reserved.
    const index = indexOf("140-jobs")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      await sql.unsafe(`
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id,
          correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
          created_at
        ) VALUES
          ('project-a', 'execution-1', 'workflow', 'videos', 'event', 'event-1', 'videos', 'trustedPrimitive', 'workflow', 'videos', '2026-11-01T12:00:00.000Z');

        INSERT INTO ai_model_call_operations (
          project_id, call_id, execution_id, attempt, model_kind, provider_id, model_id,
          request, reserved, status, error, result, created_at, settled_at
        ) VALUES
          ('project-a', 'call-pending', 'execution-1', 1, 'video', 'test', 'director', '{}', true, 'pending', NULL, NULL, '2026-11-01T12:00:00.000Z', NULL),
          ('project-a', 'call-failed', 'execution-1', 1, 'video', 'test', 'director', '{}', true, 'failed', 'gone', '{}', '2026-11-01T12:00:00.000Z', '2026-11-01T12:05:00.000Z');
      `)

      await steps[index]!.up(context)

      const rows = await sql`
        SELECT project_id, kind, key, payload, state, attempt FROM jobs ORDER BY key
      `
      expect([...rows]).toEqual([
        {
          project_id: "project-a",
          kind: "agent.model-call.check",
          key: "call-pending",
          payload: { callId: "call-pending" },
          state: "waiting",
          attempt: 0,
        },
      ])
    })
  })

  test("queues again each projection run that never reached its queue and could be retried", async () => {
    // Removal proof: drop the UPDATE from 139; the retryable run stays failed, and dispatching its
    // dataset version again finds it by its id and starts nothing.
    const index = indexOf("139-run-claims")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      const enqueueFailure = (retryable: boolean) =>
        JSON.stringify({
          code: "queue.enqueue_failed",
          message: "The queue was unavailable.",
          retryable,
          at: "2026-11-01T12:00:00.000Z",
        })
      const insertRun = async (id: string, error: string) => {
        await sql.unsafe(
          `
            INSERT INTO executions (
              project_id, id, executor_kind, executor_id, source_kind, source_id,
              correlation_id, authority_kind, authority_primitive_kind, authority_primitive_id,
              created_at
            ) VALUES (
              'project-a', $1, 'projection', 'rooms', 'datasetVersion', $2, $1,
              'trustedPrimitive', 'projection', 'rooms', '2026-11-01T12:00:00.000Z'
            )
          `,
          [`execution-${id}`, id]
        )
        await sql.unsafe(
          `
            INSERT INTO projection_runs (
              project_id, id, execution_id, projection_id, projection_kind,
              materialization_protocol, dataset_id, dataset_version_id,
              dataset_version_created_at, ontology_revision, projection_revision,
              ownership_hash, object_type_id, status, queued_at, started_at, finished_at,
              attempt, error
            ) VALUES (
              'project-a', $2, $1, 'rooms', 'object', 'replacement', 'rooms', $2,
              '2026-11-01T12:00:00.000Z', 'ontology', 'projection', 'ownership', 'Room', 'failed',
              '2026-11-01T12:00:00.000Z', NULL, '2026-11-01T12:00:01.000Z', 0, $3::text::jsonb
            )
          `,
          [`execution-${id}`, id, error]
        )
      }
      await insertRun("retryable-run", enqueueFailure(true))
      await insertRun("final-run", enqueueFailure(false))

      await steps[index]!.up(context)

      const rows = await sql.unsafe<
        { id: string; status: string; finished: boolean; error_code: string | null }[]
      >(
        `SELECT id, status, finished_at IS NOT NULL AS finished, error->>'code' AS error_code
         FROM projection_runs ORDER BY id`
      )
      expect([...rows]).toEqual([
        { id: "final-run", status: "failed", finished: true, error_code: "queue.enqueue_failed" },
        { id: "retryable-run", status: "queued", finished: false, error_code: null },
      ])
    })
  })

  test("leaves the first orchestrator that reads the log what the last one may not have read", async () => {
    // Removal proof: drop either half of the INSERT from 155, and the orchestrator of "quiet" or
    // "embedded" starts where the log ends. Drop the DELETE, and every event the outbox still keeps
    // is read again.
    const index = indexOf("155-event-log-upgrade")
    await withDatabase({ migrateThrough: index }, async ({ sql, context }) => {
      await sql.unsafe(`
        INSERT INTO maintenance_heartbeats (project_id, owner, beat_at, every_ms, passes) VALUES
          ('stopped', 'orchestrator', now() - interval '1 hour', 1000, '[]'),
          ('quiet', 'orchestrator', now(), 1000, '[]'),
          ('embedded', 'embedded', now(), 1000, '[]');
        INSERT INTO executions (
          project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
          authority_kind, created_at
        )
        SELECT project, 'x', 'request', 'r', 'http', 'r', 'c', 'disabled', now()
        FROM unnest(ARRAY['stopped', 'embedded']) AS project;
        INSERT INTO ontology_commits (
          project_id, id, idempotency_key, request_hash, execution_id, origin_kind, origin,
          ontology_revision, intent, result, committed_at
        )
        SELECT project, 'commit', 'k', 'hash', 'x', 'runtime',
          '{"kind":"runtime","requestId":"r"}', 'revision', '{}', '{}', now()
        FROM unnest(ARRAY['stopped', 'embedded']) AS project;
        INSERT INTO ontology_outbox (
          project_id, id, commit_id, commit_ordinal, event, available_at, created_at, published_at
        )
        SELECT project, id, 'commit', ordinal, '{"type":"object.created","payload":{}}', now(), now(),
          now() - published_ago
        FROM (VALUES
          ('stopped', 'pending', 0, NULL::interval),
          ('stopped', 'after-it-stopped', 1, interval '30 minutes'),
          ('stopped', 'as-it-stopped', 2, interval '62 minutes'),
          ('stopped', 'read', 3, interval '70 minutes'),
          ('embedded', 'recent', 0, interval '1 minute'),
          ('embedded', 'old', 1, interval '10 minutes')
        ) AS event (project, id, ordinal, published_ago);
      `)

      await steps[index]!.up(context)

      const left = await sql<{ id: string }[]>`SELECT id FROM ontology_outbox ORDER BY id`
      expect(left.map((row) => row.id)).toEqual([
        "after-it-stopped",
        "as-it-stopped",
        "pending",
        "recent",
      ])
      const readers = await sql`
        SELECT project_id, reader, lane, position FROM event_log_readers ORDER BY project_id
      `
      expect([...readers]).toEqual([
        { project_id: "embedded", reader: "orchestrator", lane: "*", position: "0" },
        { project_id: "quiet", reader: "orchestrator", lane: "*", position: "0" },
        { project_id: "stopped", reader: "orchestrator", lane: "*", position: "0" },
      ])
    })
  })

  // A process of the previous version that was not stopped. Reproduce: take the `catch` out of
  // `migrate`; what comes out names a lock, and not what to do about it.
  test("a migration that can't have its lock says another process uses the database", async () => {
    await withDatabase({}, async ({ connectionString, schemaName, sql }) => {
      const other = createPgClient({ connectionString, schemaName, max: 1 })
      const migrate = (statement: string) =>
        createPostgresMigrator({
          sql,
          schemaName,
          migrations: defineStorageMigrations({
            adapterId: "lock-test",
            steps: [
              {
                version: 1,
                id: "001-lock",
                name: "lock",
                up: (context: PostgresMigrationContext) => context.exec(statement),
              },
            ],
          }),
        })
          .migrate()
          .catch((error: unknown) => error)

      try {
        await other.begin(async (held) => {
          await held`LOCK TABLE ontology_sources IN ROW EXCLUSIVE MODE`

          const refused = await migrate(
            "SET LOCAL lock_timeout = '50ms'; LOCK TABLE ontology_sources IN ACCESS EXCLUSIVE MODE"
          )
          expect(String(refused)).toContain("Another process is using the database: canceling")
          expect(String(refused)).toContain("Stop every process of the previous version")
        })
      } finally {
        await other.end()
      }

      const deadlocked = await migrate(
        "DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$"
      )
      expect(String(deadlocked)).toContain(
        "Another process is using the database: deadlock detected."
      )
      expect(await migrate("SELECT 1")).toMatchObject({ status: "migrated" })
    })
  })

  test("rebuilds the link indexes without holding every query behind a long one", async () => {
    // Removal proof: run 153's statements outside its `DO` block. Its lock then waits for the long
    // query, every read of the table queues behind it, and the read below reaches its timeout.
    const index = indexOf("153-link-source-row-indexes")
    await withDatabase({ migrateThrough: index }, async (fixture) => {
      const { connectionString, schemaName, context } = fixture
      const long = createPgClient({ connectionString, schemaName, max: 1 })
      const reader = createPgClient({ connectionString, schemaName, max: 1 })
      try {
        const { promise: begun, resolve: begin } = Promise.withResolvers<void>()
        const { promise: released, resolve: release } = Promise.withResolvers<void>()
        const longQuery = long.begin(async (tx) => {
          await tx`SELECT count(*) FROM ontology_source_rows`
          begin()
          await released
        })
        await begun

        const migrating = steps[index]!.up(context)
        while (!(await waitsForTheTable(reader))) await Bun.sleep(20)

        const read = await reader
          .begin(async (tx) => {
            await tx`SET LOCAL statement_timeout = '10s'`
            return [...(await tx`SELECT count(*)::int AS count FROM ontology_source_rows`)]
          })
          .catch((error: unknown) => error)
        release()
        await longQuery
        await migrating

        expect(read).toEqual([{ count: 0 }])
      } finally {
        await long.end()
        await reader.end()
      }
    })
  }, 30_000)

  test("dirty migration history blocks storage migrations", async () => {
    // A started row above the applied ones: a dirty history has to block a schema that is
    // otherwise current, which is the case an operator actually meets after a migration was
    // interrupted.
    await withDatabase({}, async ({ storage, sql }) => {
      await sql.unsafe(
        `
          INSERT INTO sixb_migrations (
            adapter_id, version, id, checksum, status, started_at, finished_at
          ) VALUES ($1, 9999, '9999-interrupted', NULL, 'started', $2, NULL)
        `,
        [POSTGRES_STORAGE_ADAPTER_ID, "2026-04-19T00:00:00.000Z"]
      )

      await expect(migrateStorage(storage)).rejects.toThrow("started and never finished")
    })
  })

  // The teeth of C1.6. `plan()` calls ensure() first, so probing the schema with it runs
  // CREATE SCHEMA / CREATE TABLE. An unauthenticated GET /ready and every `sixb serve web`
  // boot reach this path, and a least-privilege role has no DDL grant to spend on a
  // health check. (status() also skips the advisory lock plan() takes, which is why N
  // replicas no longer serialize on their first probe — not asserted here because the
  // lock key is private, and a test that guesses it could not fail.)
  test("status() reports an unmigrated schema without creating it", async () => {
    await withDatabase({ migrate: false }, async ({ storage, schemaName, sql }) => {
      const [migrator] = storage.migrators
      const status = await migrator?.status()

      expect(status).toMatchObject({
        adapterId: POSTGRES_STORAGE_ADAPTER_ID,
        state: "uninitialized",
        appliedVersion: 0,
      })
      expect(status?.reason).toBeTruthy()
      // No DDL ran: the schema itself never came into existence.
      const [schema] = await sql<
        { oid: string | null }[]
      >`SELECT to_regnamespace(${schemaName}) AS oid`
      expect(schema?.oid).toBeNull()
    })
  })

  test("status() reports current after a migration", async () => {
    await withDatabase({}, async ({ storage }) => {
      const [migrator] = storage.migrators
      const expectedVersion = postgresStorageMigrations.latestVersion

      expect(await migrator?.status()).toMatchObject({
        adapterId: POSTGRES_STORAGE_ADAPTER_ID,
        state: "current",
        latestVersion: expectedVersion,
        appliedVersion: expectedVersion,
      })
    })
  })

  test("serializes concurrent migrations, records each shipped migration once, then is current", async () => {
    await withDatabase(
      { migrate: false },
      async ({ storage, schemaName, sql, connectionString }) => {
        const peers = Array.from(
          { length: 3 },
          () => new PostgresStorage({ connectionString, schemaName, max: 2 })
        )
        try {
          const results = await Promise.all(
            [storage, ...peers].map((candidate) => migrateStorage(candidate))
          )

          expect(results.map((result) => result.status).sort()).toEqual([
            "current",
            "current",
            "current",
            "migrated",
          ])
          const [report] = results.find((result) => result.status === "migrated")?.reports ?? []
          expect(report).toMatchObject({
            adapterId: POSTGRES_STORAGE_ADAPTER_ID,
            status: "migrated",
          })
          expect(report?.applied).toEqual(SHIPPED_MIGRATIONS)
          expect(await readMigrationRows(sql)).toEqual(
            SHIPPED_MIGRATIONS.map((id) => ({
              adapter_id: POSTGRES_STORAGE_ADAPTER_ID,
              checksum_length: 64,
              id,
              status: "applied",
              version: Number.parseInt(id, 10),
            }))
          )
          await expect(migrateStorage(storage)).resolves.toMatchObject({ status: "current" })
        } finally {
          await Promise.all(peers.map((peer) => peer.close()))
        }
      }
    )
  })
})

interface MigrationFixture {
  readonly storage: PostgresStorage
  readonly schemaName: string
  readonly connectionString: string
  /** A client on the fixture's schema. */
  readonly sql: SQL
  /** Runs one migration's SQL directly, outside the runner and its history. */
  readonly context: PostgresMigrationContext
  /** Runs the shipped migrations through the first `count`, as an upgrade would. */
  migrateThrough(count: number): Promise<MigrationReport>
}

/** A database of its own, migrated as `options` asks (see `createTestStorage`). */
async function withDatabase(
  options: TestStorageOptions,
  run: (fixture: MigrationFixture) => Promise<void>
): Promise<void> {
  const { storage, schemaName, connectionString } = await createTestStorage(options)
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    await run({
      storage,
      schemaName,
      connectionString,
      sql,
      context: { exec: (text) => sql.unsafe(text).then(() => undefined) },
      migrateThrough: (count) =>
        createPostgresMigrator({
          sql,
          schemaName,
          migrations: defineStorageMigrations({
            adapterId: POSTGRES_STORAGE_ADAPTER_ID,
            steps: steps.slice(0, count),
          }),
        }).migrate(),
    })
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}

/** Whether a lock on `ontology_source_rows` was asked for and not granted yet. */
async function waitsForTheTable(sql: SQL): Promise<boolean> {
  const [row] = await sql<{ waits: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_locks
      WHERE relation = 'ontology_source_rows'::regclass AND NOT granted
    ) AS waits
  `
  return row?.waits === true
}

function indexOf(id: string): number {
  const index = steps.findIndex((step) => step.id === id)
  if (index < 0) throw new Error(`[SixbPg] Migration ${id} is missing.`)
  return index
}

/**
 * A thread whose second turn compacted the first, both finished. Written as rows: it seeds a
 * schema older than the code reading it.
 */
async function seedCompactedThread(storage: PostgresStorage, sql: SQL): Promise<void> {
  const projectId = "project-a"
  await sql`
    INSERT INTO agent_threads (
      project_id, id, owner_principal_type, owner_principal_id, status, message_count, created_at,
      updated_at
    ) VALUES (
      ${projectId}, 'thread-1', 'user', 'usr-1', 'active', 4, '2026-07-01T12:00:00.000Z',
      '2026-07-01T12:00:00.000Z'
    )
  `
  for (const runId of ["run-1", "run-2"]) {
    const executionId = await createTestAgentExecution(storage, { projectId, runId })
    await sql`
      INSERT INTO agent_runs (
        project_id, id, execution_id, kind, thread_id, trigger_message_id, spec, status, created_at
      ) VALUES (
        ${projectId}, ${runId}, ${executionId}, 'conversation', 'thread-1',
        ${runId === "run-1" ? "question-1" : "question-2"},
        '{"model":{"provider":"test","modelId":"test-model"}}'::jsonb, 'succeeded',
        '2026-07-01T12:00:00.000Z'
      )
    `
  }
  for (const [seq, id, runId, role] of [
    [1, "question-1", null, "user"],
    [2, "answer-1", "run-1", "assistant"],
    [3, "question-2", null, "user"],
    [4, "answer-2", "run-2", "assistant"],
  ] as const) {
    await sql`
      INSERT INTO agent_messages (
        project_id, id, thread_id, run_id, role, seq, parts, content_version, created_at
      ) VALUES (
        ${projectId}, ${id}, 'thread-1', ${runId}, ${role}, ${seq},
        ${JSON.stringify([{ type: "text", text: id }])}::text::jsonb, 2, '2026-07-01T12:00:00.000Z'
      )
    `
  }
  await sql`
    INSERT INTO agent_context_checkpoints (
      project_id, id, thread_id, created_by_run_id, reason, summary, summary_format_version,
      summarized_through_seq, observed_head_seq, estimated_input_tokens_before,
      estimated_input_tokens_after, summary_model_id, created_at
    ) VALUES (
      ${projectId}, 'checkpoint-1', 'thread-1', 'run-2', 'threshold',
      'The first question was answered.', 1, 2, 3, 1000, 300, 'test-model',
      '2026-07-01T12:00:00.000Z'
    )
  `
}

async function seedExistingStoreRows(storage: PostgresStorage): Promise<void> {
  await createMaterializerTestFixture({ projectId: "project-a", ontology, storage }).seed({
    objects: [
      {
        ref: { objectTypeId: "Room", primaryId: "room:101" },
        properties: { id: "room:101", name: "Legacy Room" },
      },
    ],
    telemetry: [
      {
        series: {
          object: { objectTypeId: "Room", primaryId: "room:101" },
          propertyId: "temperature",
        },
        value: 21.5,
        at: "2026-04-19T12:00:01.000Z",
      },
    ],
  })
  await startTestSyncRun(storage, {
    id: "run-1",
    projectId: "project-a",
    syncId: "sync-orders",
    datasetId: "raw.orders",
    mode: "snapshot",
  })
  await storage.syncRuns.finish({
    id: "run-1",
    projectId: "project-a",
    status: "succeeded",
    rowsRead: 10,
    output: {
      datasetId: "raw.orders",
      versionId: "ver_1",
    },
    checkpoint: { cursor: "legacy" },
  })
  const projectionRun = await startTestProjectionRun(storage, {
    id: "proj-run-1",
    projectId: "project-a",
    identity: {
      projectionId: "room-proj",
      projectionKind: "object",
      protocol: "replacement",
      datasetVersion: {
        datasetId: "raw.orders",
        versionId: "ver_1",
        createdAt: "2026-04-19T12:00:00.000Z",
      },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
    target: { objectTypeId: "Room" },
  })
  await storage.projectionRuns.finish({
    id: "proj-run-1",
    projectId: "project-a",
    identity: projectionRun.run.identity,
    executionToken: projectionRun.execution.executionToken,
    protocol: "replacement",
    status: "succeeded",
    progress: { sourceRowsRead: 4 },
  })
  const workflowExecutionId = await createTestWorkflowExecution(storage.executions, {
    projectId: "project-a",
    workflowId: "reconcile-transaction",
    runId: "workflow-run-1",
  })
  await storage.workflowRuns.queue({
    id: "workflow-run-1",
    projectId: "project-a",
    executionId: workflowExecutionId,
    workflowId: "reconcile-transaction",
    input: {
      transactionId: "txn-1",
    },
  })
  await startTestWorkflowRun(storage.workflowRuns, {
    id: "workflow-run-1",
    projectId: "project-a",
  })
  await storage.workflowRuns.finish({
    id: "workflow-run-1",
    projectId: "project-a",
    status: "succeeded",
    output: { transactionId: "txn-1" },
  })
  await startTestWebhookRun(storage, {
    id: "webhook-run-1",
    projectId: "project-a",
    connectorId: "github",
    webhookId: "events",
    method: "POST",
    route: "/api/webhooks/github/events",
    requestBodyBytes: 12,
    requestBodySha256: "0".repeat(64),
    idempotencyKey: "delivery-1",
    startedAt: new Date("2026-04-19T12:00:00.000Z"),
  })
  await storage.webhookRuns.finish({
    id: "webhook-run-1",
    projectId: "project-a",
    executionToken: "first",
    status: "succeeded",
    finishedAt: new Date("2026-04-19T12:00:02.000Z"),
    responseStatus: 202,
  })
}

async function readMigrationRows(sql: SQL): Promise<
  Array<{
    adapter_id: string
    checksum_length: number
    id: string
    status: string
    version: number
  }>
> {
  const rows = await sql<
    {
      adapter_id: string
      checksum_length: number | string
      id: string
      status: string
      version: number
    }[]
  >`
    SELECT adapter_id, version, id, status, length(checksum) AS checksum_length
    FROM sixb_migrations
    ORDER BY adapter_id, version
  `
  return rows.map((row) => ({ ...row, checksum_length: Number(row.checksum_length) }))
}

async function readTableNames(sql: SQL): Promise<readonly string[]> {
  const rows = await sql<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename
  `
  return rows.map((row) => row.tablename)
}

async function readTableColumns(sql: SQL, tableName: string): Promise<readonly string[]> {
  const rows = await sql<{ column_name: string }[]>`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${tableName}
    ORDER BY ordinal_position
  `
  return rows.map((row) => row.column_name)
}

async function readTableForeignKeys(
  sql: SQL,
  tableName: string
): Promise<
  readonly {
    readonly column_name: string
    readonly delete_action: string
    readonly foreign_column_name: string
    readonly foreign_table_name: string
  }[]
> {
  return sql<
    {
      readonly column_name: string
      readonly delete_action: string
      readonly foreign_column_name: string
      readonly foreign_table_name: string
    }[]
  >`
    SELECT
      source_column.attname AS column_name,
      target_table.relname AS foreign_table_name,
      target_column.attname AS foreign_column_name,
      c.confdeltype::text AS delete_action
    FROM pg_constraint AS c
    JOIN pg_class AS source_table ON source_table.oid = c.conrelid
    JOIN pg_namespace AS source_schema ON source_schema.oid = source_table.relnamespace
    JOIN pg_class AS target_table ON target_table.oid = c.confrelid
    JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS source_key(attnum, position)
      ON TRUE
    JOIN LATERAL unnest(c.confkey) WITH ORDINALITY AS target_key(attnum, position)
      ON target_key.position = source_key.position
    JOIN pg_attribute AS source_column
      ON source_column.attrelid = source_table.oid
      AND source_column.attnum = source_key.attnum
    JOIN pg_attribute AS target_column
      ON target_column.attrelid = target_table.oid
      AND target_column.attnum = target_key.attnum
    WHERE c.contype = 'f'
      AND source_schema.nspname = current_schema()
      AND source_table.relname = ${tableName}
    ORDER BY c.conname, source_key.position
  `
}

async function readColumnNullable(
  sql: SQL,
  tableName: string,
  columnName: string
): Promise<"YES" | "NO"> {
  const [row] = await sql<{ is_nullable: "YES" | "NO" }[]>`
    SELECT is_nullable
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = ${tableName}
      AND column_name = ${columnName}
  `
  if (!row) throw new Error(`Column ${tableName}.${columnName} was not found.`)
  return row.is_nullable
}

async function readUniqueConstraints(
  sql: SQL,
  tableName: string
): Promise<readonly (readonly string[])[]> {
  const rows = await sql<{ readonly constraint_name: string; readonly column_name: string }[]>`
    SELECT tc.constraint_name, kcu.column_name
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_schema = tc.constraint_schema
      AND kcu.constraint_name = tc.constraint_name
    WHERE tc.table_schema = current_schema()
      AND tc.table_name = ${tableName}
      AND tc.constraint_type = 'UNIQUE'
    ORDER BY tc.constraint_name, kcu.ordinal_position
  `
  const constraints = new Map<string, string[]>()
  for (const row of rows) {
    const columns = constraints.get(row.constraint_name) ?? []
    columns.push(row.column_name)
    constraints.set(row.constraint_name, columns)
  }
  return [...constraints.values()]
}

/** A run as a version before 130 queued it: this version's `queue` writes a column it lacks. */
async function queueOlderWorkflowRun(
  sql: SQL,
  run: { readonly projectId: string; readonly runId: string; readonly executionId: string }
): Promise<void> {
  await sql.unsafe(
    `INSERT INTO workflow_runs (project_id, id, execution_id, workflow_id, status, input,
       queued_at, started_at, attempt)
     VALUES ($1, $2, $3, 'resolve-invoice', 'queued', '{}', now(), now(), 0)`,
    [run.projectId, run.runId, run.executionId]
  )
}
