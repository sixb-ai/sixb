import type { OntologyLinkRef } from "../../../materialization/model"
import { linkScopeSortKey, objectRefKey, projectionEntityKey } from "../../../materialization/refs"
import { assertSourceApplying, assertSourceChunk } from "../provider"
import type {
  OntologySourceRecord,
  SourceRootWrite,
  StoredSourceAssertion,
  StoredSourceLinkAssertion,
  WriteSourceChunkInput,
} from "../sources"
import { findSource } from "./materializations-state"
import { type InMemoryOntologyState, type InMemorySource, projectEntityKey } from "./shared-state"

/** Writes the roots of one projection chunk, and moves the source's record as its step says. */
export function writeSourceChunk(state: InMemoryOntologyState, input: WriteSourceChunkInput): void {
  assertSourceChunk(input)
  const current = findSource(state, input.projectId, input.source.projectionId)
  if (input.step.kind === "continues") assertSourceApplying(current, input)

  const source = input.step.kind === "continues" ? current! : moveSource(state, input, current)
  for (const root of input.deletes) dropRoot(state, source, projectionEntityKey(root))
  for (const write of input.writes) {
    dropRoot(state, source, projectionEntityKey(write.root))
    addRoot(state, source, write)
  }

  for (const ref of input.linksPending?.added ?? []) {
    source.linksPending.set(objectRefKey(ref), structuredClone(ref))
  }
  for (const ref of input.linksPending?.settled ?? []) {
    source.linksPending.delete(objectRefKey(ref))
  }
  // The run has reviewed them all, whichever run left them.
  if (input.step.kind === "closes") source.linksPending.clear()
}

function moveSource(
  state: InMemoryOntologyState,
  input: WriteSourceChunkInput,
  current: InMemorySource | undefined
): InMemorySource {
  const { step } = input
  const applying = step.kind === "opens" ? structuredClone(step.applying) : null
  // Until a run closes it, a source that was whole keeps saying what it was.
  const keepsIdentity = current !== undefined && applying !== null && !applying.first

  const moved: InMemorySource = {
    ...(keepsIdentity ? current : sourceIdentity(input)),
    applying,
    createdAt: current?.createdAt ?? input.committedAt,
    lastCommitId: input.commitId,
    updatedAt: input.committedAt,
    roots: current?.roots ?? new Map(),
    linksPending: current?.linksPending ?? new Map(),
  }
  state.sources.set(projectEntityKey(input.projectId, input.source.projectionId), moved)
  return moved
}

function sourceIdentity(
  input: WriteSourceChunkInput
): Omit<OntologySourceRecord, "applying" | "createdAt" | "lastCommitId" | "updatedAt"> {
  return {
    projectId: input.projectId,
    source: structuredClone(input.source),
    projectionRunId: input.projectionRunId,
    projectionKind: input.projectionKind,
    datasetVersion: structuredClone(input.datasetVersion),
    projectionRevision: input.projectionRevision,
    ownershipHash: input.ownershipHash,
    ontologyRevision: input.ontologyRevision,
    assertionRevision: input.assertionRevision,
  }
}

/** Removes a live root and everything it asserts; one the source does not hold is no conflict. */
function dropRoot(state: InMemoryOntologyState, source: InMemorySource, rootKey: string): void {
  const root = source.roots.get(rootKey)
  if (!root) return

  const { projectId } = source
  const { projectionId } = source.source
  for (const [entityKey, assertion] of root.assertions) {
    removeFrom(state.activeSourceRows, projectEntityKey(projectId, entityKey), projectionId)
    if (assertion.kind === "link") {
      removeFrom(
        state.activeSourceLinkScopes,
        linkScopeStateKey(projectId, assertion.ref),
        JSON.stringify([projectionId, entityKey])
      )
    }
  }
  source.roots.delete(rootKey)
}

function addRoot(
  state: InMemoryOntologyState,
  source: InMemorySource,
  write: SourceRootWrite
): void {
  const { projectId } = source
  const { projectionId } = source.source
  const root = structuredClone(write.root)
  const assertions = new Map(
    structuredClone(write.assertions).map((assertion) => [
      projectionEntityKey(assertion),
      assertion,
    ])
  )

  for (const [entityKey, assertion] of assertions) {
    const stored = { source: source.source, root, assertion } as StoredSourceAssertion
    addTo(state.activeSourceRows, projectEntityKey(projectId, entityKey), projectionId, stored)
    if (assertion.kind === "link") {
      addTo(
        state.activeSourceLinkScopes,
        linkScopeStateKey(projectId, assertion.ref),
        JSON.stringify([projectionId, entityKey]),
        stored as StoredSourceLinkAssertion
      )
    }
  }

  source.roots.set(projectionEntityKey(root), {
    root,
    assertions,
    assertionsHash: write.assertionsHash,
  })
}

function linkScopeStateKey(projectId: string, ref: OntologyLinkRef): string {
  return projectEntityKey(projectId, linkScopeSortKey(ref.source, ref.linkId))
}

function addTo<T>(index: Map<string, Map<string, T>>, key: string, member: string, value: T): void {
  const members = index.get(key) ?? new Map<string, T>()
  members.set(member, value)
  index.set(key, members)
}

function removeFrom<T>(index: Map<string, Map<string, T>>, key: string, member: string): void {
  const members = index.get(key)
  members?.delete(member)
  if (members?.size === 0) index.delete(key)
}
