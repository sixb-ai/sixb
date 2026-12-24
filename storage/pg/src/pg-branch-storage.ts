import {
  branchCopyHolderKey,
  parseBranchCopyRow,
  parseBranchRow,
  serializeBranch,
  serializeBranchCopy,
} from "@sixb/core/internal/storage"
import type {
  HostedBranchChanges,
  HostedBranchCopyChanges,
  HostedBranchCopyRecord,
  HostedBranchRecord,
  HostedBranchRef,
  HostedBranchStorage,
} from "@sixb/core/storage"
import type { PgStoreClient } from "./transactions"

interface PgBranchRow {
  readonly project_id: string
  readonly name: string
  readonly revision: number
  readonly record: unknown
}

interface PgBranchCopyRow extends PgBranchRow {
  readonly branch: string
  readonly holder: string
}

export class PgHostedBranchStorage implements HostedBranchStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async get(input: HostedBranchRef): Promise<HostedBranchRecord | null> {
    const [row] = await this.sql<PgBranchRow[]>`
      SELECT * FROM hosted_branches WHERE project_id = ${input.projectId} AND name = ${input.name}
    `
    return row ? parseBranchRow(row) : null
  }

  async getByNamespace(input: {
    readonly projectId: string
    readonly namespace: string
  }): Promise<HostedBranchRecord | null> {
    const [row] = await this.sql<PgBranchRow[]>`
      SELECT * FROM hosted_branches
      WHERE project_id = ${input.projectId} AND record->>'namespace' = ${input.namespace}
    `
    return row ? parseBranchRow(row) : null
  }

  async list(input: { readonly projectId: string }): Promise<readonly HostedBranchRecord[]> {
    const rows = await this.sql<PgBranchRow[]>`
      SELECT * FROM hosted_branches WHERE project_id = ${input.projectId} ORDER BY name COLLATE "C"
    `
    return rows.map(parseBranchRow)
  }

  async create(
    record: Omit<HostedBranchRecord, "updatedAt" | "revision">
  ): Promise<{ readonly branch: HostedBranchRecord; readonly created: boolean }> {
    const branch: HostedBranchRecord = { ...record, updatedAt: record.createdAt, revision: 1 }
    const inserted = await this.sql<PgBranchRow[]>`
      INSERT INTO hosted_branches (project_id, name, revision, record)
      VALUES (${branch.projectId}, ${branch.name}, 1, ${serializeBranch(branch)}::text::jsonb)
      ON CONFLICT (project_id, name) DO NOTHING
      RETURNING *
    `
    if (inserted[0]) return { branch: parseBranchRow(inserted[0]), created: true }

    const existing = await this.get(record)
    if (!existing) throw new Error(`[SixbPg] Branch '${record.name}' vanished while it was added.`)
    return { branch: existing, created: false }
  }

  /**
   * One statement compares and writes, so two processes holding the same revision cannot both get
   * through. A change replaces a field whole, as `applyBranchChanges` does.
   */
  async update(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchChanges
  ): Promise<HostedBranchRecord | null> {
    const revision = input.revision ?? null
    const [row] = await this.sql<PgBranchRow[]>`
      UPDATE hosted_branches
      SET revision = revision + 1,
        record = record || ${JSON.stringify({ ...changes, updatedAt: input.at })}::text::jsonb
      WHERE project_id = ${input.projectId} AND name = ${input.name}
        AND (${revision}::int IS NULL OR revision = ${revision}::int)
      RETURNING *
    `
    return row ? parseBranchRow(row) : null
  }

  /** A copy added meanwhile fails the statement on its foreign key, rather than be left behind. */
  async delete(input: HostedBranchRef): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM hosted_branches AS branch
      WHERE project_id = ${input.projectId} AND name = ${input.name}
        AND NOT EXISTS (
          SELECT 1 FROM hosted_branch_copies AS copy
          WHERE copy.project_id = branch.project_id AND copy.branch = branch.name
        )
      RETURNING name
    `
    return rows.length > 0
  }

  async getCopy(input: HostedBranchRef): Promise<HostedBranchCopyRecord | null> {
    const [row] = await this.sql<PgBranchCopyRow[]>`
      SELECT * FROM hosted_branch_copies
      WHERE project_id = ${input.projectId} AND name = ${input.name}
    `
    return row ? parseBranchCopyRow(row) : null
  }

  async listCopies(input: {
    readonly projectId: string
    readonly branch?: string
  }): Promise<readonly HostedBranchCopyRecord[]> {
    const branch = input.branch ?? null
    const rows = await this.sql<PgBranchCopyRow[]>`
      SELECT * FROM hosted_branch_copies
      WHERE project_id = ${input.projectId}
        AND (${branch}::text IS NULL OR branch = ${branch}::text)
      ORDER BY name COLLATE "C"
    `
    return rows.map(parseBranchCopyRow)
  }

  async createCopy(
    record: Omit<HostedBranchCopyRecord, "updatedAt" | "revision">
  ): Promise<{ readonly copy: HostedBranchCopyRecord; readonly created: boolean }> {
    const copy: HostedBranchCopyRecord = { ...record, updatedAt: record.createdAt, revision: 1 }
    const holder = branchCopyHolderKey(copy.holder)
    const inserted = await this.sql<PgBranchCopyRow[]>`
      INSERT INTO hosted_branch_copies (project_id, name, branch, holder, revision, record)
      VALUES (
        ${copy.projectId}, ${copy.name}, ${copy.branch}, ${holder}, 1,
        ${serializeBranchCopy(copy)}::text::jsonb
      )
      ON CONFLICT (project_id, branch, holder) DO NOTHING
      RETURNING *
    `
    if (inserted[0]) return { copy: parseBranchCopyRow(inserted[0]), created: true }

    const [existing] = await this.sql<PgBranchCopyRow[]>`
      SELECT * FROM hosted_branch_copies
      WHERE project_id = ${copy.projectId} AND branch = ${copy.branch} AND holder = ${holder}
    `
    if (!existing) throw new Error(`[SixbPg] A copy of '${copy.branch}' vanished as it was added.`)
    return { copy: parseBranchCopyRow(existing), created: false }
  }

  async updateCopy(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchCopyChanges
  ): Promise<HostedBranchCopyRecord | null> {
    const revision = input.revision ?? null
    const [row] = await this.sql<PgBranchCopyRow[]>`
      UPDATE hosted_branch_copies
      SET revision = revision + 1,
        record = record || ${JSON.stringify({ ...changes, updatedAt: input.at })}::text::jsonb
      WHERE project_id = ${input.projectId} AND name = ${input.name}
        AND (${revision}::int IS NULL OR revision = ${revision}::int)
      RETURNING *
    `
    return row ? parseBranchCopyRow(row) : null
  }

  async deleteCopy(input: HostedBranchRef & { readonly revision: number }): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM hosted_branch_copies
      WHERE project_id = ${input.projectId} AND name = ${input.name}
        AND revision = ${input.revision}
      RETURNING name
    `
    return rows.length > 0
  }
}
