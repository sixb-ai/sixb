import { compareStrings, stableJsonStringify } from "../../../json"
import { MaterializationValidationError } from "../../../materialization/errors"
import type {
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionExecution,
} from "../../../materialization/model"
import {
  linkScopeSortKey,
  projectionEntityKey,
  projectionEntityKeyRange,
} from "../../../materialization/refs"
import {
  activeSourceVersions,
  assertSourceBeginInput as assertBeginInput,
  assertTimestamp as assertCanonicalTimestamp,
  assertSourceProject as assertProjectAndSource,
  assertSourceCandidateOwner,
  assertSourceExecutionIdentity,
  assertSourceStagedRow,
  assertSourceWriteIdentity as assertWriteIdentity,
  isExactStagingManifest,
  sourceConflict,
  sourceMaterializationIdentity,
  sourceStageRoots,
} from "../provider"
import { assertPositiveInteger } from "../provider-validation"
import type {
  AbandonRunSourceMaterializationInput,
  AbandonSourceMaterializationCandidateInput,
  AbandonSourceMaterializationInput,
  ActiveOntologySource,
  AdoptedSourceMaterialization,
  AdoptSourceMaterializationInput,
  AssertSourceMaterializationExecution,
  BeginSourceMaterializationInput,
  CleanupTerminalSourceMaterializationsInput,
  CleanupTerminalSourceMaterializationsResult,
  GetActiveOntologySourceInput,
  ListActiveOntologySourcesInput,
  ListCreatedObjectsInput,
  ListLiveSourceRootsInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  MarkSourceMaterializationReadyInput,
  OntologySourceRecord,
  OntologySourceStorage,
  PurgeAbandonedSourceMaterializationsInput,
  ReadLiveSourceRootsInput,
  ReadSourceRootsInput,
  StageSourceAssertion,
  StageSourceRowsInput,
  StageSourceRowsResult,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "../sources"
import { findActiveSourceMaterialization } from "./materializations-state"
import {
  assertNonblank,
  type InMemoryOntologyState,
  type InMemorySourceMaterialization,
  type InMemorySourceRoot,
  insertBounded,
  projectEntityKey,
  sourceMaterializationKey,
  sourceMaterializationRecord,
} from "./shared-state"
import { liveSourceRootRows, requireLiveSourceRoot, writeSourceChunk } from "./source-chunk"

export class InMemoryOntologySourceStorage implements OntologySourceStorage {
  constructor(
    private readonly state: InMemoryOntologyState,
    private readonly runRootOperation: <T>(run: () => Promise<T> | T) => Promise<T>,
    private readonly assertExecution: AssertSourceMaterializationExecution
  ) {}

  async beginMaterialization(
    input: BeginSourceMaterializationInput
  ): Promise<OntologySourceRecord> {
    return this.runRootOperation(async () => {
      assertBeginInput(input)
      await this.assertCurrentExecution(input)
      const key = sourceMaterializationKey(
        input.projectId,
        input.source.projectionId,
        input.materializationId
      )
      const existing = this.state.sourceMaterializations.get(key)
      if (existing) {
        if (isExactStagingManifest(sourceMaterializationRecord(existing), input)) {
          return sourceMaterializationRecord(existing)
        }
        throw sourceConflict(
          `Source materialization '${input.materializationId}' already exists with different identity or state.`
        )
      }

      const nonterminal = this.findRunCandidates(
        input.projectId,
        input.source.projectionId,
        input.execution.projectionRunId
      )
      if (nonterminal.length > 0) {
        throw sourceConflict(
          `Projection run '${input.execution.projectionRunId}' already has a nonterminal source materialization; adopt it before beginning another.`
        )
      }

      const materialization: InMemorySourceMaterialization = {
        projectId: input.projectId,
        source: structuredClone(input.source),
        materializationId: input.materializationId,
        projectionRunId: input.execution.projectionRunId,
        projectionKind: input.projectionKind,
        protocol: input.protocol,
        status: "staging",
        executionToken: input.execution.executionToken,
        datasetVersion: structuredClone(input.datasetVersion),
        projectionRevision: input.projectionRevision,
        ownershipHash: input.ownershipHash,
        ontologyRevision: input.ontologyRevision,
        assertionRevision: input.assertionRevision,
        applying: null,
        ...(input.base ? { base: structuredClone(input.base) } : {}),
        wholeVersion: input.wholeVersion ?? false,
        rootCount: null,
        assertionCount: null,
        createdAt: input.createdAt,
        readyAt: null,
        activatedAt: null,
        terminalAt: null,
        lastCommitId: null,
        updatedAt: input.createdAt,
        rowsByEntity: new Map(),
        roots: new Map(),
        rootOrdinals: new Map(),
        ordinalRoots: new Map(),
      }
      this.state.sourceMaterializations.set(key, materialization)
      return sourceMaterializationRecord(materialization)
    })
  }

  async stageRows(input: StageSourceRowsInput): Promise<StageSourceRowsResult> {
    return this.runRootOperation(async () => {
      assertWriteIdentity(input)
      await this.assertCurrentExecution(input)
      const materialization = this.requireMaterialization(input)
      assertSourceCandidateOwner(sourceMaterializationRecord(materialization), input.execution)
      if (materialization.status !== "staging") {
        throw sourceConflict(
          `Source materialization '${input.materializationId}' is '${materialization.status}' and cannot accept rows.`
        )
      }
      return stageRowsAtomically(materialization, input)
    })
  }

  async markReady(input: MarkSourceMaterializationReadyInput): Promise<OntologySourceRecord> {
    return this.runRootOperation(async () => {
      assertWriteIdentity(input)
      assertCanonicalTimestamp(input.readyAt, "Source readyAt")
      assertCount(input.rootCount, "Source root count")
      assertCount(input.assertionCount, "Source assertion count")
      await this.assertCurrentExecution(input)
      const materialization = this.requireMaterialization(input)
      assertSourceCandidateOwner(sourceMaterializationRecord(materialization), input.execution)

      if (materialization.status === "ready") {
        if (
          materialization.rootCount === input.rootCount &&
          materialization.assertionCount === input.assertionCount &&
          materialization.readyAt === input.readyAt
        ) {
          return sourceMaterializationRecord(materialization)
        }
        throw sourceConflict(
          `Source materialization '${input.materializationId}' was marked ready with different counts or time.`
        )
      }
      if (materialization.status !== "staging") {
        throw sourceConflict(
          `Source materialization '${input.materializationId}' cannot transition from '${materialization.status}' to 'ready'.`
        )
      }
      assertNotBefore(input.readyAt, materialization.createdAt, "Source readyAt", "createdAt")
      assertReadyCounts(materialization, input.rootCount, input.assertionCount)

      const ready: InMemorySourceMaterialization = {
        ...materialization,
        status: "ready",
        rootCount: input.rootCount,
        assertionCount: input.assertionCount,
        readyAt: input.readyAt,
        updatedAt: input.readyAt,
      }
      this.state.sourceMaterializations.set(
        sourceMaterializationKey(
          input.projectId,
          input.source.projectionId,
          input.materializationId
        ),
        ready
      )
      return sourceMaterializationRecord(ready)
    })
  }

  async getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const active = findActiveSourceMaterialization(
        this.state,
        input.projectId,
        input.source.projectionId
      )
      return active ? sourceMaterializationRecord(active) : null
    })
  }

  async listLiveRoots(input: ListLiveSourceRootsInput): Promise<readonly LiveSourceRoot[]> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      assertPositiveInteger(input.limit, "Live source root limit")
      const live = this.state.activeSourceRoots.get(
        projectEntityKey(input.projectId, input.source.projectionId)
      )
      if (!live) return []
      const range = projectionEntityKeyRange(input.roots.kind, input.roots.objectTypeId)
      const listed = (rootKey: string) =>
        (input.after === undefined
          ? compareStrings(rootKey, range.from) >= 0
          : compareStrings(rootKey, input.after) > 0) && compareStrings(rootKey, range.to) < 0
      return [...live.keys()]
        .filter(listed)
        .sort(compareStrings)
        .slice(0, input.limit)
        .map((rootKey) => {
          const materialization = this.state.sourceMaterializations.get(
            sourceMaterializationKey(input.projectId, input.source.projectionId, live.get(rootKey)!)
          )!
          return { rootKey, assertionsHash: materialization.roots.get(rootKey)!.assertionsHash }
        })
    })
  }

  async listActive(
    input: ListActiveOntologySourcesInput
  ): Promise<readonly ActiveOntologySource[]> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Source project id")

      return [...this.state.sourceMaterializations.values()]
        .filter(({ projectId, status }) => projectId === input.projectId && status === "active")
        .flatMap(activeSourceVersions)
    })
  }

  async *readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.pageRows, "Live source root page rows")
    const roots = await this.runRootOperation(() =>
      this.liveRootKeys(input).map((rootKey) => this.liveRoot(input, rootKey))
    )
    for (let offset = 0; offset < roots.length; offset += input.pageRows) {
      yield roots.slice(offset, offset + input.pageRows)
    }
  }

  async readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const live = new Set(this.liveRootKeys(input))
      return [...new Set(input.roots.map(projectionEntityKey))]
        .filter((rootKey) => live.has(rootKey))
        .map((rootKey) => ({
          ...this.liveRoot(input, rootKey),
          links: liveSourceRootRows(this.state, input, rootKey).flatMap(({ assertion }) =>
            assertion.kind === "link" ? [structuredClone(assertion.ref)] : []
          ),
        }))
    })
  }

  async listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly OntologyLinkRef[]> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const keys = new Set(
        input.scopes.map(({ source, linkId }) =>
          projectEntityKey(input.projectId, linkScopeSortKey(source, linkId))
        )
      )
      return [...keys].flatMap((key) =>
        [...(this.state.activeSourceLinkScopes.get(key)?.values() ?? [])]
          .filter(({ source }) => source.projectionId === input.source.projectionId)
          .map(({ assertion }) => structuredClone(assertion.ref))
      )
    })
  }

  async listCreatedObjects(input: ListCreatedObjectsInput): Promise<readonly OntologyObjectRef[]> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Created objects project id")
      assertCanonicalTimestamp(input.editedBefore, "Created objects editedBefore")
      assertPositiveInteger(input.limit, "Created objects limit")

      const { after } = input
      return [...this.state.objectOverrides.values()]
        .filter(
          ({ projectId, ref, value, updatedAt }) =>
            projectId === input.projectId &&
            ref.objectTypeId === input.objectTypeId &&
            value.kind === "create" &&
            updatedAt < input.editedBefore &&
            (after === undefined || compareStrings(ref.primaryId, after) > 0) &&
            !this.state.activeSourceRows.has(
              projectEntityKey(projectId, projectionEntityKey({ kind: "object", ref }))
            )
        )
        .map(({ ref }) => structuredClone(ref))
        .sort((left, right) => compareStrings(left.primaryId, right.primaryId))
        .slice(0, input.limit)
    })
  }

  async writeChunk(input: WriteSourceChunkInput): Promise<void> {
    return this.runRootOperation(() => writeSourceChunk(this.state, input))
  }

  async adopt(
    input: AdoptSourceMaterializationInput
  ): Promise<AdoptedSourceMaterialization | null> {
    return this.runRootOperation(async () => {
      assertProjectAndSource(input)
      assertSourceExecutionIdentity(input.execution.projectionRunId, input.execution.executionToken)
      assertCanonicalTimestamp(input.adoptedAt, "Source adoptedAt")
      await this.assertCurrentExecution(input)
      const [candidate, ...others] = this.findRunCandidates(
        input.projectId,
        input.source.projectionId,
        input.execution.projectionRunId
      )
      if (!candidate) return null
      if (others.length > 0) throw multipleRunCandidates(input.execution.projectionRunId)
      const [key, materialization] = candidate
      const adopted: InMemorySourceMaterialization = {
        ...materialization,
        executionToken: input.execution.executionToken,
        // Workers' clocks differ; adoption never moves the record back in time.
        updatedAt:
          input.adoptedAt > materialization.updatedAt ? input.adoptedAt : materialization.updatedAt,
      }
      this.state.sourceMaterializations.set(key, adopted)
      return {
        record: sourceMaterializationRecord(adopted),
        resumeStagingOrdinal:
          adopted.status === "ready"
            ? (adopted.rootCount ?? 0)
            : Math.max(0, ...adopted.ordinalRoots.keys()),
      }
    })
  }

  async abandon(input: AbandonSourceMaterializationCandidateInput): Promise<OntologySourceRecord>
  async abandon(input: AbandonRunSourceMaterializationInput): Promise<OntologySourceRecord | null>
  async abandon(input: AbandonSourceMaterializationInput): Promise<OntologySourceRecord | null> {
    return this.runRootOperation(async () => {
      assertProjectAndSource(input)
      assertSourceExecutionIdentity(input.execution.projectionRunId, input.execution.executionToken)
      assertCanonicalTimestamp(input.abandonedAt, "Source abandonedAt")
      await this.assertCurrentExecution(input)
      return input.kind === "candidate"
        ? this.abandonCandidate(input)
        : this.abandonRunCandidate(input)
    })
  }

  async cleanupTerminal(
    input: CleanupTerminalSourceMaterializationsInput
  ): Promise<CleanupTerminalSourceMaterializationsResult> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Terminal source cleanup project id")
      assertCanonicalTimestamp(input.terminalBefore, "Terminal source cleanup cutoff")
      assertCleanupLimit(input.limit)

      const candidates: [string, InMemorySourceMaterialization][] = []
      for (const entry of this.state.sourceMaterializations.entries()) {
        const materialization = entry[1]
        if (
          materialization.projectId !== input.projectId ||
          materialization.status !== "superseded" ||
          materialization.terminalAt === null ||
          materialization.terminalAt >= input.terminalBefore
        ) {
          continue
        }
        if (
          materialization.roots.size > 0 &&
          ![...materialization.roots.values()].some(
            (root) =>
              !root.active && root.retiredAt !== null && root.retiredAt < input.terminalBefore
          )
        )
          continue
        insertBounded(candidates, entry, input.limit, compareTerminalMaterializations)
      }

      return this.deleteRetiredRoots(
        candidates,
        input.limit,
        (root) => !root.active && root.retiredAt !== null && root.retiredAt < input.terminalBefore
      )
    })
  }

  async purgeAbandoned(
    input: PurgeAbandonedSourceMaterializationsInput
  ): Promise<CleanupTerminalSourceMaterializationsResult> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Abandoned source purge project id")
      assertCleanupLimit(input.limit)
      const abandoned = [...this.state.sourceMaterializations.entries()]
        .filter(
          ([, materialization]) =>
            materialization.projectId === input.projectId && materialization.status === "abandoned"
        )
        .sort(compareTerminalMaterializations)
      return this.deleteRetiredRoots(abandoned, input.limit, () => true)
    })
  }

  private liveRootKeys(input: GetActiveOntologySourceInput): string[] {
    const live = this.state.activeSourceRoots.get(
      projectEntityKey(input.projectId, input.source.projectionId)
    )
    return [...(live?.keys() ?? [])].sort(compareStrings)
  }

  private liveRoot(input: GetActiveOntologySourceInput, rootKey: string): LiveSourceRoot {
    const { assertionsHash } = requireLiveSourceRoot(this.state, input, rootKey)
    return { rootKey, assertionsHash }
  }

  private deleteRetiredRoots(
    candidates: readonly [string, InMemorySourceMaterialization][],
    limit: number,
    retired: (root: InMemorySourceRoot) => boolean
  ): CleanupTerminalSourceMaterializationsResult {
    let remaining = limit
    let rowsDeleted = 0
    let materializationsDeleted = 0
    for (const [key, candidate] of candidates) {
      if (remaining === 0) break
      const current = this.state.sourceMaterializations.get(key)
      if (current !== candidate) continue
      current.rootOrdinals.clear()
      current.ordinalRoots.clear()
      for (const [rootKey, root] of current.roots) {
        if (remaining === 0) break
        if (!retired(root)) continue
        for (const entityKey of root.entityKeys) {
          if (remaining === 0) break
          current.rowsByEntity.delete(entityKey)
          root.entityKeys.delete(entityKey)
          rowsDeleted += 1
          remaining -= 1
        }
        if (root.entityKeys.size === 0 && remaining > 0) {
          current.roots.delete(rootKey)
          current.rootOrdinals.delete(rootKey)
          current.ordinalRoots.delete(root.stagingOrdinal)
          rowsDeleted += 1
          remaining -= 1
        }
      }
      if (current.roots.size === 0 && current.rowsByEntity.size === 0 && remaining > 0) {
        this.state.sourceMaterializations.delete(key)
        materializationsDeleted += 1
        remaining -= 1
      }
    }
    return { rowsDeleted, materializationsDeleted }
  }

  private async assertCurrentExecution(
    input:
      | BeginSourceMaterializationInput
      | {
          readonly projectId: string
          readonly source: BeginSourceMaterializationInput["source"]
          readonly execution: ProjectionExecution
        }
  ): Promise<void> {
    await this.assertExecution({
      projectId: input.projectId,
      source: input.source,
      execution: input.execution,
      ...("projectionKind" in input ? { identity: sourceMaterializationIdentity(input) } : {}),
    })
  }

  private requireMaterialization(input: {
    readonly projectId: string
    readonly source: BeginSourceMaterializationInput["source"]
    readonly materializationId: string
  }): InMemorySourceMaterialization {
    const materialization = this.state.sourceMaterializations.get(
      sourceMaterializationKey(input.projectId, input.source.projectionId, input.materializationId)
    )
    if (!materialization) {
      throw sourceConflict(`Source materialization '${input.materializationId}' does not exist.`)
    }
    return materialization
  }

  private abandonCandidate(
    input: AbandonSourceMaterializationCandidateInput
  ): OntologySourceRecord {
    const materialization = this.requireMaterialization(input)
    if (materialization.status === "abandoned") {
      if (
        materialization.projectionRunId === input.execution.projectionRunId &&
        materialization.terminalAt === input.abandonedAt
      ) {
        return sourceMaterializationRecord(materialization)
      }
      throw sourceConflict(
        `Source materialization '${input.materializationId}' was abandoned by another execution or at another time.`
      )
    }
    assertSourceCandidateOwner(sourceMaterializationRecord(materialization), input.execution)
    if (materialization.status !== "staging" && materialization.status !== "ready") {
      throw sourceConflict(
        `Source materialization '${input.materializationId}' cannot transition from '${materialization.status}' to 'abandoned'.`
      )
    }
    return this.transitionToAbandoned(materialization, input.abandonedAt)
  }

  private abandonRunCandidate(
    input: AbandonRunSourceMaterializationInput
  ): OntologySourceRecord | null {
    const candidates = this.findRunCandidates(
      input.projectId,
      input.source.projectionId,
      input.execution.projectionRunId
    )
    if (candidates.length > 1) throw multipleRunCandidates(input.execution.projectionRunId)
    const candidate = candidates[0]?.[1]
    return candidate ? this.transitionToAbandoned(candidate, input.abandonedAt) : null
  }

  private transitionToAbandoned(
    materialization: InMemorySourceMaterialization,
    abandonedAt: string
  ): OntologySourceRecord {
    assertNotBefore(abandonedAt, materialization.createdAt, "Source abandonedAt", "createdAt")
    if (materialization.readyAt !== null) {
      assertNotBefore(abandonedAt, materialization.readyAt, "Source abandonedAt", "readyAt")
    }
    for (const root of materialization.roots.values()) root.retiredAt = abandonedAt
    const abandoned: InMemorySourceMaterialization = {
      ...materialization,
      status: "abandoned",
      executionToken: null,
      terminalAt: abandonedAt,
      updatedAt: abandonedAt,
    }
    const key = sourceMaterializationKey(
      materialization.projectId,
      materialization.source.projectionId,
      materialization.materializationId
    )
    this.state.sourceMaterializations.set(key, abandoned)
    // Nothing applies an abandoned candidate's plan.
    this.state.replacementPlans.delete(key)
    return sourceMaterializationRecord(abandoned)
  }

  private findRunCandidates(
    projectId: string,
    sourceId: string,
    projectionRunId: string
  ): [string, InMemorySourceMaterialization][] {
    return [...this.state.sourceMaterializations.entries()].filter(
      ([, materialization]) =>
        materialization.projectId === projectId &&
        materialization.source.projectionId === sourceId &&
        materialization.projectionRunId === projectionRunId &&
        (materialization.status === "staging" || materialization.status === "ready")
    )
  }
}

function stageRowsAtomically(
  materialization: InMemorySourceMaterialization,
  input: StageSourceRowsInput
): StageSourceRowsResult {
  let inserted = 0
  let unchanged = 0
  const newRows = new Map<string, StageSourceRowsInput["rows"][number]>()
  const newRootOrdinals = new Map<string, number>()
  const newOrdinalRoots = new Map<number, string>()
  const roots = sourceStageRoots(materialization.projectionKind, input)
  if (!materialization.base && roots.some((root) => root.deleted)) {
    throw new MaterializationValidationError("Root deletions require a source delta base.")
  }
  for (const root of roots) {
    const previous = materialization.roots.get(root.rootKey)
    const otherRoot = materialization.ordinalRoots.get(root.stagingOrdinal)
    if (
      (previous &&
        (previous.deleted !== root.deleted || previous.stagingOrdinal !== root.stagingOrdinal)) ||
      (otherRoot !== undefined && otherRoot !== root.rootKey)
    ) {
      throw new MaterializationValidationError(
        "Source materialization repeats root or stream ordinal with different content."
      )
    }
    newRootOrdinals.set(root.rootKey, root.stagingOrdinal)
    newOrdinalRoots.set(root.stagingOrdinal, root.rootKey)
  }
  for (const row of input.rows) {
    assertSourceStagedRow(materialization.projectionKind, row)

    const rootKey = projectionEntityKey(row.root)
    const existingOrdinal =
      materialization.rootOrdinals.get(rootKey) ?? newRootOrdinals.get(rootKey)
    if (existingOrdinal !== undefined && existingOrdinal !== row.stagingOrdinal) {
      throw new MaterializationValidationError(
        `Source materialization repeats root ${rootKey} at a different stream ordinal.`
      )
    }
    const existingRoot =
      materialization.ordinalRoots.get(row.stagingOrdinal) ??
      newOrdinalRoots.get(row.stagingOrdinal)
    if (existingRoot !== undefined && existingRoot !== rootKey) {
      throw new MaterializationValidationError(
        `Source materialization repeats stream ordinal ${row.stagingOrdinal} for another root.`
      )
    }

    const entityKey = projectionEntityKey(row.assertion)
    const existing = materialization.rowsByEntity.get(entityKey) ?? newRows.get(entityKey)
    if (existing) {
      if (stableJsonStringify(existing) === stableJsonStringify(row)) {
        unchanged += 1
        continue
      }
      throw new MaterializationValidationError(
        `Source materialization repeats asserted entity ${entityKey}.`
      )
    }

    newRootOrdinals.set(rootKey, row.stagingOrdinal)
    newOrdinalRoots.set(row.stagingOrdinal, rootKey)
    newRows.set(entityKey, structuredClone(row))
    inserted += 1
  }

  for (const [rootKey, ordinal] of newRootOrdinals) {
    materialization.rootOrdinals.set(rootKey, ordinal)
  }
  for (const [ordinal, rootKey] of newOrdinalRoots) {
    materialization.ordinalRoots.set(ordinal, rootKey)
  }
  for (const root of roots) {
    if (!materialization.roots.has(root.rootKey))
      materialization.roots.set(root.rootKey, {
        root: structuredClone(root.root),
        stagingOrdinal: root.stagingOrdinal,
        deleted: root.deleted,
        entityKeys: new Set(),
        assertionsHash: root.assertionsHash,
        active: false,
        retiredAt: null,
      })
  }
  for (const [entityKey, row] of newRows) {
    materialization.rowsByEntity.set(entityKey, row)
    materialization.roots.get(projectionEntityKey(row.root))!.entityKeys.add(entityKey)
  }
  return { inserted, unchanged }
}

function assertReadyCounts(
  materialization: InMemorySourceMaterialization,
  rootCount: number,
  assertionCount: number
): void {
  if (
    materialization.rootOrdinals.size !== rootCount ||
    materialization.ordinalRoots.size !== rootCount ||
    materialization.rowsByEntity.size !== assertionCount
  ) {
    throw new MaterializationValidationError(
      "Source ready counts do not match the staged roots and assertions."
    )
  }
  for (let ordinal = 0; ordinal < rootCount; ordinal += 1) {
    if (!materialization.ordinalRoots.has(ordinal)) {
      throw new MaterializationValidationError(
        `Source staging ordinals must be contiguous from zero; missing ${ordinal}.`
      )
    }
  }
  assertReadyTopology(materialization)
}

function assertReadyTopology(materialization: InMemorySourceMaterialization): void {
  const rowsByRoot = new Map<string, StageSourceAssertion[]>()
  for (const row of materialization.rowsByEntity.values()) {
    const rootKey = projectionEntityKey(row.root)
    const rows = rowsByRoot.get(rootKey) ?? []
    rows.push(row)
    rowsByRoot.set(rootKey, rows)
  }

  for (const rootKey of materialization.rootOrdinals.keys()) {
    const rows = rowsByRoot.get(rootKey) ?? []
    if (materialization.roots.get(rootKey)?.deleted) {
      if (rows.length > 0)
        throw new MaterializationValidationError("Deleted source roots cannot contain assertions.")
      continue
    }
    const first = rows[0]
    if (!first) {
      throw new MaterializationValidationError(`Source root ${rootKey} has no staged assertions.`)
    }
    const root = first.root

    if (materialization.projectionKind === "link") {
      if (
        rows.length !== 1 ||
        root.kind !== "link" ||
        first.assertion.kind !== "link" ||
        projectionEntityKey(first.assertion) !== rootKey
      ) {
        throw new MaterializationValidationError(
          `Link projection root ${rootKey} must contain exactly its matching link assertion.`
        )
      }
      continue
    }

    if (root.kind !== "object") {
      throw new MaterializationValidationError(
        `Object projection root ${rootKey} must be an object.`
      )
    }
    const matchingObjects = rows.filter(
      (row) => row.assertion.kind === "object" && projectionEntityKey(row.assertion) === rootKey
    )
    const hasForeignAssertion = rows.some((row) => {
      if (row.assertion.kind === "object") return projectionEntityKey(row.assertion) !== rootKey
      return projectionEntityKey({ kind: "object", ref: row.assertion.ref.source }) !== rootKey
    })
    if (matchingObjects.length !== 1 || hasForeignAssertion) {
      throw new MaterializationValidationError(
        `Object projection root ${rootKey} must contain exactly its matching object assertion plus links sourced from that root.`
      )
    }
  }
}

function assertCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MaterializationValidationError(`${label} must be a nonnegative safe integer.`)
  }
}

function assertNotBefore(
  value: string,
  minimum: string,
  label: string,
  minimumLabel: string
): void {
  if (value < minimum) {
    throw new MaterializationValidationError(`${label} cannot precede source ${minimumLabel}.`)
  }
}

function assertCleanupLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new MaterializationValidationError(
      "Terminal source cleanup limit must be a positive safe integer."
    )
  }
}

function multipleRunCandidates(projectionRunId: string) {
  return sourceConflict(
    `Projection run '${projectionRunId}' has multiple nonterminal source materializations.`
  )
}

function compareTerminalMaterializations(
  [, left]: readonly [string, InMemorySourceMaterialization],
  [, right]: readonly [string, InMemorySourceMaterialization]
): number {
  return (
    (left.terminalAt ?? "").localeCompare(right.terminalAt ?? "") ||
    left.source.projectionId.localeCompare(right.source.projectionId) ||
    left.materializationId.localeCompare(right.materializationId)
  )
}
