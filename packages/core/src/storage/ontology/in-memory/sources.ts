import { compareStrings } from "../../../json"
import type { OntologyObjectRef } from "../../../materialization/model"
import { linkScopeSortKey, projectionEntityKey } from "../../../materialization/refs"
import {
  activeSourceVersions,
  assertTimestamp as assertCanonicalTimestamp,
  assertSourceProject as assertProjectAndSource,
} from "../provider"
import { assertPositiveInteger } from "../provider-validation"
import type {
  ActiveOntologySource,
  GetActiveOntologySourceInput,
  ListActiveOntologySourcesInput,
  ListCreatedObjectsInput,
  ListLinksPendingInput,
  ListSourceScopeLinksInput,
  LiveSourceRoot,
  OntologySourceRecord,
  OntologySourceStorage,
  ReadLiveSourceRootsInput,
  ReadSourceRootsInput,
  SourceScopeLink,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "../sources"
import { findSource } from "./materializations-state"
import {
  assertNonblank,
  type InMemoryOntologyState,
  type InMemorySourceRoot,
  projectEntityKey,
  sourceRecord,
} from "./shared-state"
import { writeSourceChunk } from "./source-chunk"

export class InMemoryOntologySourceStorage implements OntologySourceStorage {
  constructor(
    private readonly state: InMemoryOntologyState,
    private readonly runRootOperation: <T>(run: () => Promise<T> | T) => Promise<T>
  ) {}

  async getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const source = findSource(this.state, input.projectId, input.source.projectionId)
      return source ? sourceRecord(source) : null
    })
  }

  async listActive(
    input: ListActiveOntologySourcesInput
  ): Promise<readonly ActiveOntologySource[]> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Source project id")

      return [...this.state.sources.values()]
        .filter(({ projectId }) => projectId === input.projectId)
        .flatMap(activeSourceVersions)
    })
  }

  async *readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.pageRows, "Live source root page rows")
    const roots = await this.runRootOperation(() =>
      [...this.liveRoots(input)].map(([rootKey, { assertionsHash }]) => ({
        rootKey,
        assertionsHash,
      }))
    )
    for (let offset = 0; offset < roots.length; offset += input.pageRows) {
      yield roots.slice(offset, offset + input.pageRows)
    }
  }

  async readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const live = this.liveRoots(input)
      return [...new Set(input.roots.map(projectionEntityKey))].flatMap((rootKey) => {
        const root = live.get(rootKey)
        return root ? [storedRoot(rootKey, root)] : []
      })
    })
  }

  async listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly SourceScopeLink[]> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Source scope links project id")
      const keys = new Set(
        input.scopes.map(({ source, linkId }) =>
          projectEntityKey(input.projectId, linkScopeSortKey(source, linkId))
        )
      )
      return [...keys].flatMap((key) =>
        [...(this.state.activeSourceLinkScopes.get(key)?.values() ?? [])].map(
          ({ source, assertion }) => structuredClone({ source, ref: assertion.ref })
        )
      )
    })
  }

  async listLinksPending(input: ListLinksPendingInput): Promise<readonly OntologyObjectRef[]> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      assertPositiveInteger(input.limit, "Links pending limit")

      const { after } = input
      const pending = findSource(this.state, input.projectId, input.source.projectionId)
      return [...(pending?.linksPending.values() ?? [])]
        .sort(compareObjects)
        .filter((ref) => !after || compareObjects(ref, after) > 0)
        .slice(0, input.limit)
        .map((ref) => structuredClone(ref))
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

  private liveRoots(input: GetActiveOntologySourceInput): ReadonlyMap<string, InMemorySourceRoot> {
    return findSource(this.state, input.projectId, input.source.projectionId)?.roots ?? new Map()
  }
}

function compareObjects(left: OntologyObjectRef, right: OntologyObjectRef): number {
  return (
    compareStrings(left.objectTypeId, right.objectTypeId) ||
    compareStrings(left.primaryId, right.primaryId)
  )
}

function storedRoot(rootKey: string, root: InMemorySourceRoot): StoredSourceRoot {
  const links = [...root.assertions.values()].flatMap((assertion) =>
    assertion.kind === "link" ? [structuredClone(assertion.ref)] : []
  )
  return { rootKey, assertionsHash: root.assertionsHash, links }
}
