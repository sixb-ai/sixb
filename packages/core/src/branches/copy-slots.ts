import type { AuthorizablePrincipal } from "../execution/types"

/**
 * A copy has production's providers copy all of their data: a few at a time, one per requester.
 * Counted in this process: each process of a project keeps its own count.
 */
const MAX_COPIES_PER_PROJECT = 2

/** Who copies to a branch now, per project. */
const copiesRunning = new Map<string, Set<string>>()

/** A place for one requester's copy, freed once, or why there is none: theirs runs, or two do. */
export function takeBranchCopySlot(
  projectId: string,
  requester: AuthorizablePrincipal
):
  | { readonly release: () => void }
  | { readonly refused: "requester" | "project"; readonly running: number } {
  const running = copiesRunning.get(projectId) ?? new Set<string>()
  const key = `${requester.type}:${requester.id}`
  if (running.has(key)) return { refused: "requester", running: running.size }
  if (running.size >= MAX_COPIES_PER_PROJECT) return { refused: "project", running: running.size }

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
