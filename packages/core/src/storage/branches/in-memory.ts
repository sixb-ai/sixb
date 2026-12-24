import { applyBranchChanges, applyBranchCopyChanges, branchCopyHolderKey } from "./record"
import type {
  HostedBranchChanges,
  HostedBranchCopyChanges,
  HostedBranchCopyRecord,
  HostedBranchRecord,
  HostedBranchRef,
  HostedBranchStorage,
} from "./types"

export class InMemoryHostedBranchStorage implements HostedBranchStorage {
  private rows = new Map<string, HostedBranchRecord>()
  private copies = new Map<string, HostedBranchCopyRecord>()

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
      [...this.rows.values()].filter((row) => row.projectId === input.projectId).sort(byName)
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
    const copies = this.copiesOf({ projectId: input.projectId, branch: input.name })
    return copies.length === 0 && this.rows.delete(key(input))
  }

  async getCopy(input: HostedBranchRef): Promise<HostedBranchCopyRecord | null> {
    const row = this.copies.get(key(input))
    return row ? structuredClone(row) : null
  }

  async listCopies(input: {
    readonly projectId: string
    readonly branch?: string
  }): Promise<readonly HostedBranchCopyRecord[]> {
    return structuredClone(this.copiesOf(input).sort(byName))
  }

  async createCopy(
    record: Omit<HostedBranchCopyRecord, "updatedAt" | "revision">
  ): Promise<{ readonly copy: HostedBranchCopyRecord; readonly created: boolean }> {
    const { projectId, branch } = record
    if (!this.rows.has(key({ projectId, name: branch }))) {
      throw new Error(`[Sixb] There is no branch '${branch}' to copy production for.`)
    }

    const holder = branchCopyHolderKey(record.holder)
    const existing = this.copiesOf({ projectId, branch }).find(
      (candidate) => branchCopyHolderKey(candidate.holder) === holder
    )
    if (existing) return { copy: structuredClone(existing), created: false }

    const copy: HostedBranchCopyRecord = { ...record, updatedAt: record.createdAt, revision: 1 }
    this.copies.set(key(record), structuredClone(copy))
    return { copy: structuredClone(copy), created: true }
  }

  async updateCopy(
    input: HostedBranchRef & { readonly revision?: number; readonly at: Date },
    changes: HostedBranchCopyChanges
  ): Promise<HostedBranchCopyRecord | null> {
    const existing = this.copies.get(key(input))
    if (!existing) return null
    if (input.revision !== undefined && existing.revision !== input.revision) return null

    const copy = applyBranchCopyChanges(existing, changes, input.at)
    this.copies.set(key(input), structuredClone(copy))
    return structuredClone(copy)
  }

  async deleteCopy(input: HostedBranchRef & { readonly revision: number }): Promise<boolean> {
    if (this.copies.get(key(input))?.revision !== input.revision) return false
    return this.copies.delete(key(input))
  }

  private copiesOf(input: { readonly projectId: string; readonly branch?: string }) {
    return [...this.copies.values()].filter(
      (row) =>
        row.projectId === input.projectId &&
        (input.branch === undefined || row.branch === input.branch)
    )
  }

  snapshot(): InMemoryHostedBranchSnapshot {
    return structuredClone({ branches: this.rows, copies: this.copies })
  }

  restore(snapshot: InMemoryHostedBranchSnapshot): void {
    this.rows = structuredClone(new Map(snapshot.branches))
    this.copies = structuredClone(new Map(snapshot.copies))
  }
}

export interface InMemoryHostedBranchSnapshot {
  readonly branches: ReadonlyMap<string, HostedBranchRecord>
  readonly copies: ReadonlyMap<string, HostedBranchCopyRecord>
}

function byName(a: { readonly name: string }, b: { readonly name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function key(input: HostedBranchRef): string {
  return `${input.projectId}\u0000${input.name}`
}
