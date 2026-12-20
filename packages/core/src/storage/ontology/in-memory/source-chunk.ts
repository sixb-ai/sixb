import { linkScopeSortKey, projectionEntityKey } from "../../../materialization/refs"
import { assertSourceApplying, assertSourceChunk, sourceConflict } from "../provider"
import type {
  GetActiveOntologySourceInput,
  SourceRootWrite,
  StageSourceAssertion,
  StoredSourceAssertion,
  StoredSourceLinkAssertion,
  WriteSourceChunkInput,
} from "../sources"
import { findActiveSourceMaterialization } from "./materializations-state"
import {
  type InMemoryOntologyState,
  type InMemorySourceMaterialization,
  type InMemorySourceRoot,
  projectEntityKey,
  sourceMaterializationKey,
} from "./shared-state"

/** Writes the roots of one projection chunk, and moves the source's record as its step says. */
export function writeSourceChunk(state: InMemoryOntologyState, input: WriteSourceChunkInput): void {
  assertSourceChunk(input)
  const active = findActiveSourceMaterialization(state, input.projectId, input.source.projectionId)
  if (input.step.kind === "continues") assertSourceApplying(active, input)

  const source = input.step.kind === "continues" ? active! : moveSource(state, input, active)
  for (const root of input.deletes) dropRoot(state, input, projectionEntityKey(root))
  for (const write of input.writes) {
    dropRoot(state, input, projectionEntityKey(write.root))
    addRoot(state, source, write)
  }
}

export function requireLiveSourceRoot(
  state: InMemoryOntologyState,
  input: GetActiveOntologySourceInput,
  rootKey: string
): InMemorySourceRoot {
  const root = holdingVersion(state, input, rootKey)?.roots.get(rootKey)
  if (!root) throw sourceConflict(`Source root ${rootKey} is not live.`)
  return root
}

export function liveSourceRootRows(
  state: InMemoryOntologyState,
  input: GetActiveOntologySourceInput,
  rootKey: string
): StageSourceAssertion[] {
  const version = holdingVersion(state, input, rootKey)
  const root = version?.roots.get(rootKey)
  return [...(root?.entityKeys ?? [])].map((entityKey) => version!.rowsByEntity.get(entityKey)!)
}

function moveSource(
  state: InMemoryOntologyState,
  input: WriteSourceChunkInput,
  active: InMemorySourceMaterialization | undefined
): InMemorySourceMaterialization {
  const { step } = input
  const applying = step.kind === "opens" ? structuredClone(step.applying) : null
  // Until a run closes it, a source that was whole keeps saying what it was.
  const keepsIdentity = active !== undefined && applying !== null && !applying.first
  const identity = keepsIdentity
    ? active
    : {
        projectionRunId: input.projectionRunId,
        projectionKind: input.projectionKind,
        datasetVersion: structuredClone(input.datasetVersion),
        projectionRevision: input.projectionRevision,
        ownershipHash: input.ownershipHash,
        ontologyRevision: input.ontologyRevision,
        assertionRevision: input.assertionRevision,
      }

  const materializationId = active?.materializationId ?? input.commitId
  const moved: InMemorySourceMaterialization = {
    ...(active ?? emptySource(input, materializationId)),
    projectionRunId: identity.projectionRunId,
    projectionKind: identity.projectionKind,
    datasetVersion: identity.datasetVersion,
    projectionRevision: identity.projectionRevision,
    ownershipHash: identity.ownershipHash,
    ontologyRevision: identity.ontologyRevision,
    assertionRevision: identity.assertionRevision,
    applying,
    lastCommitId: input.commitId,
    updatedAt: input.committedAt,
  }
  state.sourceMaterializations.set(
    sourceMaterializationKey(input.projectId, input.source.projectionId, materializationId),
    moved
  )
  state.activeSourceHeads.set(sourceKey(input), materializationId)
  return moved
}

function emptySource(
  input: WriteSourceChunkInput,
  materializationId: string
): InMemorySourceMaterialization {
  return {
    projectId: input.projectId,
    source: structuredClone(input.source),
    materializationId,
    projectionRunId: input.projectionRunId,
    projectionKind: input.projectionKind,
    protocol: "replacement",
    status: "active",
    executionToken: null,
    datasetVersion: structuredClone(input.datasetVersion),
    projectionRevision: input.projectionRevision,
    ownershipHash: input.ownershipHash,
    ontologyRevision: input.ontologyRevision,
    assertionRevision: input.assertionRevision,
    applying: null,
    wholeVersion: false,
    rootCount: 0,
    assertionCount: 0,
    createdAt: input.committedAt,
    readyAt: input.committedAt,
    activatedAt: input.committedAt,
    terminalAt: null,
    lastCommitId: input.commitId,
    updatedAt: input.committedAt,
    roots: new Map(),
    rowsByEntity: new Map(),
    rootOrdinals: new Map(),
    ordinalRoots: new Map(),
  }
}

/** Removes a live root and everything it asserts; one the source does not hold is no conflict. */
function dropRoot(
  state: InMemoryOntologyState,
  input: GetActiveOntologySourceInput,
  rootKey: string
): void {
  const version = holdingVersion(state, input, rootKey)
  if (!version) return

  for (const { assertion } of liveSourceRootRows(state, input, rootKey)) {
    const entityKey = projectionEntityKey(assertion)
    version.rowsByEntity.delete(entityKey)
    removeFrom(
      state.activeSourceRows,
      projectEntityKey(input.projectId, entityKey),
      input.source.projectionId
    )
    if (assertion.kind === "link") {
      removeFrom(
        state.activeSourceLinkScopes,
        linkScopeStateKey(input.projectId, assertion.ref),
        JSON.stringify([input.source.projectionId, entityKey])
      )
    }
  }
  version.roots.delete(rootKey)
  state.activeSourceRoots.get(sourceKey(input))!.delete(rootKey)
}

function addRoot(
  state: InMemoryOntologyState,
  source: InMemorySourceMaterialization,
  write: SourceRootWrite
): void {
  const rootKey = projectionEntityKey(write.root)
  const entityKeys = new Set<string>()
  for (const assertion of structuredClone(write.assertions)) {
    const entityKey = projectionEntityKey(assertion)
    const row = { root: structuredClone(write.root), assertion, stagingOrdinal: 0 }
    const stored = {
      source: source.source,
      materializationId: source.materializationId,
      ...row,
    } as StoredSourceAssertion

    entityKeys.add(entityKey)
    source.rowsByEntity.set(entityKey, row)
    addTo(
      state.activeSourceRows,
      projectEntityKey(source.projectId, entityKey),
      source.source.projectionId,
      stored
    )
    if (assertion.kind === "link") {
      addTo(
        state.activeSourceLinkScopes,
        linkScopeStateKey(source.projectId, assertion.ref),
        JSON.stringify([source.source.projectionId, entityKey]),
        stored as StoredSourceLinkAssertion
      )
    }
  }

  source.roots.set(rootKey, {
    root: structuredClone(write.root),
    stagingOrdinal: 0,
    deleted: false,
    entityKeys,
    assertionsHash: write.assertionsHash,
    active: true,
    retiredAt: null,
  })
  addTo(state.activeSourceRoots, sourceKey(source), rootKey, source.materializationId)
}

/** The version whose row holds a live root: the active one, or one before it. */
function holdingVersion(
  state: InMemoryOntologyState,
  input: GetActiveOntologySourceInput,
  rootKey: string
): InMemorySourceMaterialization | undefined {
  const materializationId = state.activeSourceRoots.get(sourceKey(input))?.get(rootKey)
  if (materializationId === undefined) return undefined
  return state.sourceMaterializations.get(
    sourceMaterializationKey(input.projectId, input.source.projectionId, materializationId)
  )
}

function sourceKey(input: GetActiveOntologySourceInput): string {
  return projectEntityKey(input.projectId, input.source.projectionId)
}

function linkScopeStateKey(
  projectId: string,
  ref: StoredSourceLinkAssertion["assertion"]["ref"]
): string {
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
