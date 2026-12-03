import { applyBranchChanges } from "./record"
import type {
  HostedBranchChanges,
  HostedBranchRecord,
  HostedBranchRef,
  HostedBranchStorage,
} from "./types"

export class InMemoryHostedBranchStorage implements HostedBranchStorage {
  private rows = new Map<string, HostedBranchRecord>()

  async get(input: HostedBranchRef): Promise<HostedBranchRecord | null> {
    const row = this.rows.get(key(input))
    return row ? structuredClone(row) : null
  }

  async getByNamespace(input: {
    readonly projectId: string
    readonly namespace: string
  }): Promise<HostedBranchRecord | null> {
    const row = [...this.rows.values()].find(
      (candidate) =>
        candidate.projectId === input.projectId && candidate.namespace === input.namespace
    )
    return row ? structuredClone(row) : null
  }

  async list(input: { readonly projectId: string }): Promise<readonly HostedBranchRecord[]> {
    return structuredClone(
      [...this.rows.values()]
        .filter((row) => row.projectId === input.projectId)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    )
  }

  async create(
    record: Omit<HostedBranchRecord, "updatedAt" | "revision">
  ): Promise<{ readonly branch: HostedBranchRecord; readonly created: boolean }> {
    const existing = this.rows.get(key(record))
    if (existing) return { branch: structuredClone(existing), created: false }

    const branch: HostedBranchRecord = { ...record, updatedAt: record.createdAt, revision: 1 }
    this.rows.set(key(record), structuredClone(branch))
    return { branch: structuredClone(branch), created: true }
  }

  async update(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchChanges
  ): Promise<HostedBranchRecord | null> {
    const existing = this.rows.get(key(input))
    if (!existing) return null
    if (input.revision !== undefined && existing.revision !== input.revision) return null

    const branch = applyBranchChanges(existing, changes, input.at)
    this.rows.set(key(input), structuredClone(branch))
    return structuredClone(branch)
  }

  async delete(input: HostedBranchRef): Promise<boolean> {
    return this.rows.delete(key(input))
  }

  snapshot(): ReadonlyMap<string, HostedBranchRecord> {
    return structuredClone(this.rows)
  }

  restore(snapshot: ReadonlyMap<string, HostedBranchRecord>): void {
    this.rows = structuredClone(new Map(snapshot))
  }
}

function key(input: HostedBranchRef): string {
  return `${input.projectId}\u0000${input.name}`
}
