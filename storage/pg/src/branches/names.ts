import { createHash } from "node:crypto"
import { assertBranchName as assertCoreBranchName } from "@sixb/core/internal/branches"

/** PostgreSQL cuts an identifier at 63 bytes. */
const MAX_IDENTIFIER_BYTES = 63
const HASH_LENGTH = 10

/** Every branch schema of production's schema starts with this. */
export function branchSchemaPrefix(productionSchema: string): string {
  return `${productionSchema}_branch_`
}

/**
 * `<schema>_branch_<slug>_<hash>`: the slug keeps it readable, the hash of the branch's name keeps
 * two names apart, such as `feature/churn` and `feature-churn`. The slug is cut to fit 63 bytes.
 */
export function branchSchemaName(productionSchema: string, name: string): string {
  const prefix = branchSchemaPrefix(productionSchema)
  const hash = createHash("sha256").update(name).digest("hex").slice(0, HASH_LENGTH)
  const room = MAX_IDENTIFIER_BYTES - prefix.length - hash.length - 1
  if (room < 1) {
    throw new Error(
      `[SixbPg] Schema name '${productionSchema}' is too long to name branches after: use one of ${MAX_IDENTIFIER_BYTES - 20} characters or fewer.`
    )
  }

  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, room) || "branch"
  return `${prefix}${slug}_${hash}`
}

/**
 * The branch's role. Roles belong to the whole cluster, so the name comes from the database and the
 * schema together: two databases of one cluster with the same schema never share a role.
 */
export function branchRoleName(database: string, schema: string): string {
  const hash = createHash("sha256").update(`${database}\u0000${schema}`).digest("hex")
  return `sixb_branch_${hash.slice(0, 32)}`
}

/** What a branch schema's comment holds: its branch's name, and whether its copy finished. */
export interface BranchSchemaComment {
  readonly branch: string
  readonly state: "loading" | "ready"
}

export function branchSchemaComment(comment: BranchSchemaComment): string {
  return JSON.stringify(comment)
}

/** Null for a schema that is not a branch's, such as another tool's under the same prefix. */
export function parseBranchSchemaComment(comment: string | null): BranchSchemaComment | null {
  if (!comment) return null
  try {
    const parsed = JSON.parse(comment) as Partial<BranchSchemaComment>
    if (
      typeof parsed.branch === "string" &&
      (parsed.state === "loading" || parsed.state === "ready")
    ) {
      return { branch: parsed.branch, state: parsed.state }
    }
  } catch {
    return null
  }
  return null
}

/** A branch name, as `Branches` defines it. */
export function assertBranchName(name: string): void {
  assertCoreBranchName(name, (message) => new Error(`[SixbPg] ${message}`))
}
