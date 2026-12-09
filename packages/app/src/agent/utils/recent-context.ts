import { type AgentContextInput, agentContextIdentity } from "@sixb/core/agents/context"

/** An object the reader picked with `@`, offered again before they type. */
export interface RecentContext {
  readonly context: Extract<AgentContextInput, { kind: "object" }>
  readonly title: string
  readonly detail?: string
}

const STORAGE_KEY = "sixb.agent.recent-context.v1"
const MAX_RECENT = 6

/** The objects picked lately, the latest first. A browser that keeps nothing has none. */
export function readRecentContext(): readonly RecentContext[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "[]")
    return Array.isArray(stored) ? stored.filter(isRecentContext).slice(0, MAX_RECENT) : []
  } catch {
    return []
  }
}

export function rememberContext(entry: RecentContext): void {
  const identity = agentContextIdentity(entry.context)
  const next = [
    entry,
    ...readRecentContext().filter((recent) => agentContextIdentity(recent.context) !== identity),
  ].slice(0, MAX_RECENT)
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: the next `@` simply offers fewer.
  }
}

/** Forget them: whoever signs in next on this browser starts with none. */
export function forgetRecentContext(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY)
  } catch {
    // Storage blocked: nothing was kept either.
  }
}

function isRecentContext(value: unknown): value is RecentContext {
  if (typeof value !== "object" || value === null) return false
  const { context, title, detail } = value as Record<string, unknown>
  if (typeof title !== "string" || (detail !== undefined && typeof detail !== "string")) {
    return false
  }
  if (typeof context !== "object" || context === null) return false
  const { kind, ref, label } = context as Record<string, unknown>
  if (kind !== "object" || typeof ref !== "object" || ref === null) return false
  if (label !== undefined && typeof label !== "string") return false
  const { objectTypeId, primaryId } = ref as Record<string, unknown>
  return typeof objectTypeId === "string" && typeof primaryId === "string"
}
