import type { ObjectQuery } from "@sixb/core"
import type {
  ObjectQueryCapabilities,
  ObjectReadExecutionLimits,
  ObjectReadStorage,
} from "@sixb/core/storage"
import {
  assertObjectReaderProject,
  assertObjectReadFacetCount,
  assertObjectReadOutputWithinLimit,
} from "@sixb/core/storage"
import type { PgWork } from "../admission"
import { assertLinkQueryLimit, type PgObjectReader, pgQueryWork } from "./reader"

/**
 * Run one terminal on a reader over the scope's source, as the work it is; a query terminal passes
 * its query.
 */
export type PgScopedRead = <T>(
  run: (reader: PgObjectReader) => Promise<T>,
  work: PgWork,
  query?: ObjectQuery
) => Promise<T>

/** Answer every terminal through one scoped source; the scope decides how each read runs. */
export function createPgScopedReader(
  params: {
    projectId: string
    read: PgScopedRead
    limits?: ObjectReadExecutionLimits
  },
  queryCapabilities: () => ObjectQueryCapabilities
): ObjectReadStorage {
  const { projectId, limits } = params
  const assertProject = (actualProjectId: string): void =>
    assertObjectReaderProject(projectId, actualProjectId)
  const read = async <T>(
    run: (reader: PgObjectReader) => Promise<T>,
    work: PgWork = "short",
    query?: ObjectQuery
  ): Promise<T> => {
    const value = await params.read(run, work, query)
    if (limits) assertObjectReadOutputWithinLimit(value, limits)
    return value
  }
  const readQuery = <T>(
    query: ObjectQuery,
    lasting: "long" | "aggregate",
    run: (reader: PgObjectReader) => Promise<T>
  ): Promise<T> => read(run, pgQueryWork(query, lasting), query)
  const readMap = async <TKey, TValue>(
    run: (reader: PgObjectReader) => Promise<Map<TKey, TValue>>
  ): Promise<Map<TKey, TValue>> => {
    const value = await params.read(run, "short")
    if (limits) assertObjectReadOutputWithinLimit([...value.entries()], limits)
    return value
  }

  return Object.freeze({
    queryCapabilities,
    queryObjects: async (input) => {
      assertProject(input.projectId)
      return readQuery(input.query, "long", (reader) => reader.queryObjects(input))
    },
    countObjects: async (input) => {
      assertProject(input.projectId)
      return readQuery(input.query, "aggregate", (reader) => reader.countObjects(input))
    },
    existsObjects: async (input) => {
      assertProject(input.projectId)
      return readQuery(input.query, "long", (reader) => reader.existsObjects(input))
    },
    facetObjects: async (input) => {
      assertProject(input.projectId)
      assertObjectReadFacetCount(input.facets.length)
      return readQuery(input.query, "aggregate", (reader) => reader.facetObjects(input))
    },
    getByPrimaryId: async (input) => {
      assertProject(input.projectId)
      return read((reader) => reader.getByPrimaryId(input))
    },
    getByUniqueValue: async (input) => {
      assertProject(input.projectId)
      return read((reader) => reader.getByUniqueValue(input))
    },
    selectsObjectProperties: async (input) => {
      assertProject(input.projectId)
      return read((reader) => reader.selectsObjectProperties(input))
    },
    listLinks: async (input) => {
      assertProject(input.projectId)
      return read((reader) => reader.listLinks(input))
    },
    getByPrimaryIdBatch: async (input) => {
      assertProject(input.projectId)
      return readMap((reader) => reader.getByPrimaryIdBatch(input))
    },
    listLinksBatch: async (input) => {
      assertProject(input.projectId)
      return readMap((reader) => reader.listLinksBatch(input))
    },
    queryLinks: async (input) => {
      assertProject(input.projectId)
      assertLinkQueryLimit(input.limit)
      return read((reader) => reader.queryLinks(input))
    },
    list: async (input) => {
      assertProject(input.projectId)
      return read((reader) => reader.list(input), "long")
    },
  } satisfies ObjectReadStorage)
}
