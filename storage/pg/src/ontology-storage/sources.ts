import type { OntologyObjectRef } from "@sixb/core/internal/materialization"
import {
  activeSourceVersions,
  assertSourceProject as assertProjectAndSource,
} from "@sixb/core/internal/ontology-storage-provider"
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
  PurgeRetiredSourceRootsInput,
  ReadLiveSourceRootsInput,
  ReadSourceRootsInput,
  SourceScopeLink,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "@sixb/core/storage"
import {
  assertNonblank,
  assertPositiveInteger,
  assertTimestamp,
  type PgOntologySourceRow,
  type PgRootOperation,
  sourceRecord,
} from "./shared"
import {
  createdObjectRows,
  listLinksPending,
  listScopeLinks,
  liveRootPage,
  liveRootPages,
  readStoredRoots,
  writeSourceChunk,
} from "./source-chunk"
import { purgeRetiredSourceRoots } from "./source-cleanup"
import type { PgTableChanges } from "./statistics"

export class PgOntologySourceStorage implements OntologySourceStorage {
  constructor(
    private readonly runRootOperation: PgRootOperation,
    private readonly changes: PgTableChanges | undefined
  ) {}

  async getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null> {
    return this.runRootOperation(async (sql) => {
      assertProjectAndSource(input)
      const [row] = await sql<PgOntologySourceRow[]>`
        SELECT * FROM ontology_sources
        WHERE project_id = ${input.projectId}
          AND source_id = ${input.source.projectionId}
          AND status = 'active'
      `
      return row ? sourceRecord(row) : null
    }, "short")
  }

  async listActive(
    input: ListActiveOntologySourcesInput
  ): Promise<readonly ActiveOntologySource[]> {
    return this.runRootOperation(async (sql) => {
      assertNonblank(input.projectId, "Source project id")

      // Served by the partial index on active sources.
      const rows = await sql<PgOntologySourceRow[]>`
        SELECT * FROM ontology_sources
        WHERE project_id = ${input.projectId} AND status = 'active'
      `
      return rows.flatMap((row) => activeSourceVersions(sourceRecord(row)))
    }, "short")
  }

  async *readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.pageRows, "Live source root page rows")

    yield* liveRootPages(
      (after) => this.runRootOperation((sql) => liveRootPage(sql, input, after), "scan"),
      input.pageRows
    )
  }

  async readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]> {
    assertProjectAndSource(input)
    return this.runRootOperation((sql) => readStoredRoots(sql, input), "short")
  }

  async listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly SourceScopeLink[]> {
    assertNonblank(input.projectId, "Source scope links project id")
    return this.runRootOperation((sql) => listScopeLinks(sql, input), "short")
  }

  async listLinksPending(input: ListLinksPendingInput): Promise<readonly OntologyObjectRef[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.limit, "Links pending limit")
    return this.runRootOperation((sql) => listLinksPending(sql, input), "short")
  }

  async listCreatedObjects(input: ListCreatedObjectsInput): Promise<readonly OntologyObjectRef[]> {
    assertNonblank(input.projectId, "Created objects project id")
    assertTimestamp(input.editedBefore, "Created objects editedBefore", true)
    assertPositiveInteger(input.limit, "Created objects limit")

    const rows = await this.runRootOperation((sql) => createdObjectRows(sql, input), "scan")
    return rows.map((row) => ({ objectTypeId: input.objectTypeId, primaryId: row.primary_id }))
  }

  async writeChunk(input: WriteSourceChunkInput): Promise<void> {
    await this.runRootOperation((sql) => writeSourceChunk(sql, input))

    const { writes, deletes } = input
    const asserted = writes.reduce((count, { assertions }) => count + assertions.length, 0)
    this.changes?.add("ontology_source_roots", writes.length + deletes.length)
    this.changes?.add("ontology_source_rows", asserted + deletes.length)
  }

  async purgeRetired(input: PurgeRetiredSourceRootsInput): Promise<number> {
    assertNonblank(input.projectId, "Retired source roots project id")
    assertPositiveInteger(input.limit, "Retired source roots limit")
    return this.runRootOperation((sql) => purgeRetiredSourceRoots(sql, input))
  }
}
