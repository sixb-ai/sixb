import type { AuthorizablePrincipal } from "../../execution/types"
import type { BranchLogin } from "../../provider-branches"
import type {
  HostedBranchChanges,
  HostedBranchCopyAttempt,
  HostedBranchCopyChanges,
  HostedBranchCopyHolder,
  HostedBranchCopyRecord,
  HostedBranchCopyRuntime,
  HostedBranchCopyWanted,
  HostedBranchDeployment,
  HostedBranchRecord,
} from "./types"

/** The branch with `changes` written over it, one revision on. */
export function applyBranchChanges(
  branch: HostedBranchRecord,
  changes: HostedBranchChanges,
  at: Date
): HostedBranchRecord {
  return { ...branch, ...changes, updatedAt: at, revision: branch.revision + 1 }
}

/**
 * The stored form of everything but the identity and the revision, which providers keep as
 * columns: what `parseBranchRow` reads back.
 */
export function serializeBranch(branch: HostedBranchRecord): string {
  const { projectId: _projectId, name: _name, revision: _revision, ...stored } = branch
  return JSON.stringify(stored)
}

/** Rebuilds a branch from a provider row. */
export function parseBranchRow(row: {
  readonly project_id: unknown
  readonly name: unknown
  readonly revision: unknown
  readonly record: unknown
}): HostedBranchRecord {
  const name = String(row.name)
  const value = storedRecord(row.record, (reason) => corrupt("branch", name, reason))

  return {
    projectId: String(row.project_id),
    name,
    namespace: String(value.namespace),
    createdBy: parsePrincipal(value.createdBy),
    key: String(value.key),
    remoteCommit: nullableString(value.remoteCommit),
    remoteUrl: nullableString(value.remoteUrl),
    deployment: parseDeployment(value.deployment),
    createdAt: new Date(String(value.createdAt)),
    updatedAt: new Date(String(value.updatedAt)),
    revision: Number(row.revision),
  }
}

/** The copy with `changes` written over it, one revision on. */
export function applyBranchCopyChanges(
  copy: HostedBranchCopyRecord,
  changes: HostedBranchCopyChanges,
  at: Date
): HostedBranchCopyRecord {
  return { ...copy, ...changes, updatedAt: at, revision: copy.revision + 1 }
}

/** What tells a branch's copies apart, as providers keep it in a column: one copy per holder. */
export function branchCopyHolderKey(holder: HostedBranchCopyHolder): string {
  switch (holder.kind) {
    case "preview":
      return "preview"
    case "person":
      return `person:${holder.userId}`
    case "agent":
      return `agent:${holder.threadId}`
  }
}

/** The stored form of everything but what providers keep as columns: `parseBranchCopyRow` reads it. */
export function serializeBranchCopy(copy: HostedBranchCopyRecord): string {
  const {
    projectId: _projectId,
    name: _name,
    branch: _branch,
    holder: _holder,
    revision: _revision,
    ...stored
  } = copy
  return JSON.stringify(stored)
}

/** Rebuilds a copy from a provider row, as `parseBranchRow` does a branch. */
export function parseBranchCopyRow(row: {
  readonly project_id: unknown
  readonly name: unknown
  readonly branch: unknown
  readonly holder: unknown
  readonly revision: unknown
  readonly record: unknown
}): HostedBranchCopyRecord {
  const name = String(row.name)
  const refuse = (reason: string) => corrupt("branch copy", name, reason)
  const value = storedRecord(row.record, refuse)

  const holder = parseHolder(String(row.holder))
  if (!holder) throw refuse("holder is unknown")
  const wanted = value.wanted as HostedBranchCopyWanted
  if (wanted !== "kept" && wanted !== "deleted") throw refuse("wanted is unknown")

  return {
    projectId: String(row.project_id),
    name,
    branch: String(row.branch),
    holder,
    requestedBy: parsePrincipal(value.requestedBy),
    wanted,
    takenAt: nullableDate(value.takenAt),
    login: parseLogin(value.login),
    attempt: parseAttempt(value.attempt),
    error: nullableString(value.error),
    runtime: parseRuntime(value.runtime),
    createdAt: new Date(String(value.createdAt)),
    updatedAt: new Date(String(value.updatedAt)),
    lastUsedAt: new Date(String(value.lastUsedAt)),
    revision: Number(row.revision),
  }
}

function parseHolder(key: string): HostedBranchCopyHolder | null {
  if (key === "preview") return { kind: "preview" }

  const [, kind, id] = /^(person|agent):(.+)$/s.exec(key) ?? []
  if (!id) return null
  return kind === "person" ? { kind, userId: id } : { kind: "agent", threadId: id }
}

/** Stored as an id alone while only people asked for branches. */
function parsePrincipal(value: unknown): AuthorizablePrincipal {
  if (typeof value !== "object" || value === null) return { type: "user", id: String(value) }

  const { type, id } = value as Record<string, unknown>
  return { type: type === "serviceAccount" ? type : "user", id: String(id) }
}

function parseDeployment(value: unknown): HostedBranchDeployment | null {
  if (typeof value !== "object" || value === null) return null

  const deployment = value as Record<string, unknown>
  return {
    commit: String(deployment.commit),
    deployedAt: new Date(String(deployment.deployedAt)),
    deployedBy: parsePrincipal(deployment.deployedBy),
  }
}

function parseLogin(value: unknown): BranchLogin | null {
  if (typeof value !== "object" || value === null) return null

  const login = value as Record<string, unknown>
  return { user: String(login.user), password: String(login.password) }
}

function parseAttempt(value: unknown): HostedBranchCopyAttempt | null {
  if (typeof value !== "object" || value === null) return null

  const attempt = value as Record<string, unknown>
  return { id: String(attempt.id), startedAt: new Date(String(attempt.startedAt)) }
}

function parseRuntime(value: unknown): HostedBranchCopyRuntime | null {
  if (typeof value !== "object" || value === null) return null

  const runtime = value as Record<string, unknown>
  return {
    id: String(runtime.id),
    userId: String(runtime.userId),
    machine: String(runtime.machine),
    openedAt: new Date(String(runtime.openedAt)),
    lastSeenAt: new Date(String(runtime.lastSeenAt)),
    endedAt: nullableDate(runtime.endedAt),
  }
}

/** A row's record, as text (SQLite) or parsed (jsonb). */
function storedRecord(record: unknown, refuse: (reason: string) => Error): Record<string, unknown> {
  const stored: unknown = typeof record === "string" ? JSON.parse(record) : record
  if (typeof stored !== "object" || stored === null) throw refuse("record is no object")
  return stored as Record<string, unknown>
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function nullableDate(value: unknown): Date | null {
  return typeof value === "string" ? new Date(value) : null
}

function corrupt(what: "branch" | "branch copy", name: string, reason: string): Error {
  return new Error(`[Sixb] Stored ${what} '${name}' is invalid: ${reason}.`)
}
