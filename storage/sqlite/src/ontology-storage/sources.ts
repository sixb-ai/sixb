import type { Database } from "bun:sqlite"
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
  type SqliteOntologySourceRow,
  type SqliteRootOperation,
  sourceRecord,
} from "./shared"
import {
  createdObjectIds,
  findSource,
  listLinksPending,
  listScopeLinks,
  readStoredRoots,
  rootPage,
  writeSourceChunk,
} from "./source-chunk"

export class SqliteOntologySourceStorage implements OntologySourceStorage {
  constructor(
    private readonly db: Database,
    private readonly runRootOperation: SqliteRootOperation
  ) {}

  async getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null> {
    return this.runRootOperation(() => {
      assertProjectAndSource(input)
      const row = findSource(this.db, input)
      return row ? sourceRecord(row) : null
    })
  }

  async listActive(
    input: ListActiveOntologySourcesInput
  ): Promise<readonly ActiveOntologySource[]> {
    return this.runRootOperation(() => {
      assertNonblank(input.projectId, "Source project id")

      const rows = this.db
        .query(`SELECT * FROM ontology_sources WHERE project_id = ?`)
        .all(input.projectId) as SqliteOntologySourceRow[]
      return rows.flatMap((row) => activeSourceVersions(sourceRecord(row)))
    })
  }

  async *readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.pageRows, "Live source root page rows")

    let after: string | null = ""
    while (after !== null) {
      const cursor: string = after
      const roots = await this.runRootOperation(() => rootPage(this.db, input, cursor))
      if (roots.length > 0) yield roots
      after = roots.length === input.pageRows ? roots.at(-1)!.rootKey : null
    }
  }

  async readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]> {
    assertProjectAndSource(input)
    return this.runRootOperation(() => readStoredRoots(this.db, input))
  }

  async listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly SourceScopeLink[]> {
    assertNonblank(input.projectId, "Source scope links project id")
    return this.runRootOperation(() => listScopeLinks(this.db, input))
  }

  async listLinksPending(input: ListLinksPendingInput): Promise<readonly OntologyObjectRef[]> {
    assertProjectAndSource(input)
    assertPositiveInteger(input.limit, "Links pending limit")
    return this.runRootOperation(() => listLinksPending(this.db, input))
  }

  async listCreatedObjects(input: ListCreatedObjectsInput): Promise<readonly OntologyObjectRef[]> {
    assertNonblank(input.projectId, "Created objects project id")
    assertTimestamp(input.editedBefore, "Created objects editedBefore", true)
    assertPositiveInteger(input.limit, "Created objects limit")

    const ids = await this.runRootOperation(() => createdObjectIds(this.db, input))
    return ids.map((primaryId) => ({ objectTypeId: input.objectTypeId, primaryId }))
  }

  async writeChunk(input: WriteSourceChunkInput): Promise<void> {
    await this.runRootOperation(() => writeSourceChunk(this.db, input))
  }
}
