import type { AuthorizablePrincipal } from "../execution/types"

/** Who has a copy made now, per project, in this process. */
const copiesRunning = new Map<string, Set<string>>()

/**
 * A place for one requester's copy, freed once; null while another of theirs is made. A copy has
 * production's providers copy all of their data: one person's, their agents' included, never take
 * every place of a worker.
 */
export function takeBranchCopySlot(
  projectId: string,
  requester: AuthorizablePrincipal
): { readonly release: () => void } | null {
  const running = copiesRunning.get(projectId) ?? new Set<string>()
  const key = `${requester.type}:${requester.id}`
  if (running.has(key)) return null

  running.add(key)
  copiesRunning.set(projectId, running)
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      running.delete(key)
      if (running.size === 0 && copiesRunning.get(projectId) === running) {
        copiesRunning.delete(projectId)
      }
    },
  }
}
