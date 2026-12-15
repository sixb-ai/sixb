import assert from "node:assert/strict"
import {
  defineObjectType,
  type EmbeddingModel,
  link,
  type ObjectQuery,
  OntologyRegistry,
  prop,
  type RerankingModel,
  SixbHost,
} from "../../src"
import { executeObjectQuery } from "../../src/objects/query"
import {
  compileConditionalObjectReadScope,
  compileSelectedObjectReadScope,
  type Storage,
} from "../../src/storage"
import {
  isQueryPreparationCapableStorage,
  prepareObjectQueries,
} from "../../src/storage/objects/query-preparation"
import { createTestSixb } from "../../src/testing"
import { createTestRuntimeDeps } from "../test-runtime-deps"

/**
 * Shared semantic checks for actual SQL engines; no engine or distance mocks.
 *
 * `fill` copies object `c` 10,001 times, each with a vector short of North, past the most an exact
 * search scores.
 */
export async function verifyVectorSearch(
  storage: Storage,
  fill?: () => Promise<void>
): Promise<void> {
  const model: EmbeddingModel = {
    providerId: "test",
    modelId: "vectors",
    definition: { kind: "embedding", providerId: "test", modelId: "vectors", dimensions: 3 },
    async embed({ texts }) {
      return {
        vectors: texts.map((text) =>
          text === "tiny query"
            ? [1e-30, 0, 0]
            : text.includes("North")
              ? [1e20, 0, 0]
              : text.includes("South")
                ? [-1e-30, 0, 0]
                : [0, 1, 0]
        ),
      }
    },
  }
  const Category = defineObjectType({
    id: "SearchCategory",
    name: "Category",
    properties: [prop("id", "string", { primary: true, required: true })],
  })
  const Product = defineObjectType({
    id: "SearchProduct",
    name: "Product",
    properties: [
      prop("id", "string", { primary: true, required: true }),
      prop("title", "string"),
      prop("status", "string", { query: { searchable: true, filterable: true, facet: true } }),
    ],
    search: { vectors: { content: { source: ["title"], model } } },
    links: [link("category", Category, { cardinality: "one" })],
  })
  const relevance: RerankingModel = {
    providerId: "test",
    modelId: "relevance",
    definition: { kind: "reranking", providerId: "test", modelId: "relevance" },
    async rerank({ documents }) {
      assert.deepEqual(documents, ['[["title","East"]]', '[["title","South"]]'])
      return {
        results: [
          { index: 1, score: 0.9 },
          { index: 0, score: 0.1 },
        ],
      }
    },
  }
  const host = new SixbHost({
    ...createTestRuntimeDeps(),
    id: "vector-search",
    ontology: [Product, Category],
    models: { embedding: [model], reranking: [relevance] },
    storage,
  })
  await host.closeBroker()
  const objects = createTestSixb(host).objects(Product)
  for (const [id, title, status] of [
    ["a", "North", "hidden"],
    ["b", "East", "visible"],
    ["c", "South", "visible"],
    ["d", "North", "visible"],
  ]) {
    await objects.upsert({ properties: { id: id!, title: title!, status: status! } })
    await objects.byId(id!).vector("content").index()
  }
  const result = await objects.query().vector("content", "tiny query", { k: 4 }).list()
  assert.deepEqual(
    result.objects.map((o) => o.primaryId),
    ["a", "d", "b", "c"]
  )
  for (const [i, score] of [1, 1, 0, -1].entries())
    assert.ok(Math.abs(result.objects[i]!.score! - score) < 1e-5)
  assert.equal(result.total, 4)
  assert.equal(result.hasMore, false)
  // Regression proof: restore the start-only vector composition check; this query is rejected.
  // The globally best North vectors must not crowd out the linked East/South candidates.
  const categories = createTestSixb(host).objects(Category)
  await categories.upsert({ properties: { id: "linked" } })
  for (const id of ["b", "c"]) {
    await objects.byId(id).link(Product.l.category, {
      objectTypeId: Category.id,
      primaryId: "linked",
    })
  }
  const linked = await categories
    .query()
    .where((category) => category.p.id.eq("linked"))
    .traverse(Product.l.category, { direction: "incoming" })
    .vector("content", "North", { k: 1 })
    .list()
  assert.deepEqual(
    linked.objects.map((object) => object.primaryId),
    ["b"]
  )
  // Removal proof: push the outer limit into candidate SQL; the reranker receives only East.
  const reranked = await categories
    .query()
    .where((category) => category.p.id.eq("linked"))
    .traverse(Product.l.category, { direction: "incoming" })
    .vector("content", "North", { k: 2 })
    .rerank({ model: relevance })
    .limit(1)
    .list()
  assert.deepEqual(
    reranked.objects.map((object) => object.primaryId),
    ["c"]
  )
  assert.equal(reranked.objects[0]?.score, 0.9)
  assert.equal(reranked.total, 2)
  const filtered = await objects
    .query()
    .where((p) => p.p.status.eq("visible"))
    .vector("content", "North", { k: 2 })
    .list()
  assert.deepEqual(
    filtered.objects.map((o) => o.primaryId),
    ["d", "b"]
  )
  assert.equal(await objects.query().vector("content", "North", { k: 2 }).count(), 2)
  assert.equal(await objects.query().vector("content", "North", { k: 2 }).exists(), true)
  const limited = await objects.query().vector("content", "North", { k: 3 }).limit(1).list()
  assert.deepEqual(
    limited.objects.map((o) => o.primaryId),
    ["a"]
  )
  assert.equal(limited.total, 3)
  const state = (
    await storage.ontology.vectors!.list({
      projectId: "vector-search",
      ref: { objectTypeId: Product.id, primaryId: "a" },
    })
  )[0]!
  const query = {
    kind: "vector" as const,
    input: { kind: "start" as const, objectTypeId: Product.id },
    profile: "content",
    configuration: state.configuration,
    vector: [1, 0, 0],
    k: 1,
  }
  const refs = (ids: string[]): ObjectQuery => ({
    kind: "refs",
    refs: ids.map((primaryId) => ({ objectTypeId: Product.id, primaryId })),
  })
  // Each candidate source must narrow before ranking, including duplicate identities in a set.
  const candidates: ObjectQuery[] = [
    refs(["b", "c"]),
    { kind: "set", op: "union", inputs: [refs(["b"]), refs(["b", "c"])] },
    { kind: "set", op: "intersect", inputs: [refs(["a", "b", "c"]), refs(["b", "c"])] },
    { kind: "set", op: "subtract", inputs: [refs(["a", "b", "c"]), refs(["a"])] },
  ]
  const ontology = new OntologyRegistry({ sources: [Product] })
  for (const input of candidates) {
    const selected = await executeObjectQuery(
      { projectId: "vector-search", query: { ...query, input, k: 2 } },
      { storage: storage.objects, ontology }
    )
    assert.deepEqual(
      selected.objects.map((object) => object.primaryId),
      ["b", "c"]
    )
    assert.equal(selected.total, 2)
  }
  const projected = await executeObjectQuery(
    { projectId: "vector-search", query: { kind: "project", input: query, properties: ["id"] } },
    { storage: storage.objects, ontology }
  )
  assert.deepEqual(projected.objects[0]!.properties, { id: "a" })
  assert.equal(projected.objects[0]!.score, 1)
  const scope = compileSelectedObjectReadScope({
    kind: "selected",
    roots: [
      {
        anchor: { objectTypeId: Product.id, primaryId: "b" },
        node: {
          objects: [{ objectTypeId: Product.id, propertyIds: ["id", "title", "status"] }],
          links: [],
        },
      },
      {
        anchor: { objectTypeId: Product.id, primaryId: "d" },
        node: { objects: [{ objectTypeId: Product.id, propertyIds: ["id", "status"] }], links: [] },
      },
    ],
  })
  const reader = storage.objects.createSelectedReadScope({
    projectId: "vector-search",
    scope,
    limits: { maxTraversalFacts: 100, maxOutputJsonBytes: 100000 },
  })
  // Regression proof: remove the source-permission clause from the SQL vector compiler.
  const authorized = await reader.queryObjects!({ projectId: "vector-search", query })
  assert.deepEqual(
    authorized.objects.map((o) => o.primaryId),
    ["b"]
  )
  assert.equal(authorized.objects[0]!.score, 0)
  assert.equal(authorized.total, 1)
  assert.equal((await reader.countObjects!({ projectId: "vector-search", query })).count, 1)
  const conditional = storage.objects.createConditionalReadScope({
    projectId: "vector-search",
    scope: compileConditionalObjectReadScope({
      kind: "conditional",
      conditions: [
        {
          objectTypeId: Product.id,
          predicate: { op: "neq", propertyId: "status", value: "hidden", scalarKind: "string" },
        },
      ],
    }),
  })
  // Removal proof: read the vector candidates of a conditioned type without its condition.
  const conditioned = await conditional.queryObjects!({
    projectId: "vector-search",
    query: { ...query, k: 4 },
  })
  assert.deepEqual(
    conditioned.objects.map((o) => o.primaryId),
    ["d", "b", "c"]
  )
  assert.equal(conditioned.total, 3)
  assert.deepEqual(
    (await storage.objects.queryObjects!({ projectId: "another-project", query })).objects,
    []
  )
  assert.deepEqual(
    (
      await storage.objects.queryObjects!({
        projectId: "vector-search",
        query: { ...query, configuration: "old" },
      })
    ).objects,
    []
  )
  await objects.upsert({ properties: { id: "a", title: "Changed" } })
  assert.deepEqual(
    (await objects.query().vector("content", "North", { k: 1 }).list()).objects.map(
      (o) => o.primaryId
    ),
    ["d"]
  )
  const facets = await objects
    .query()
    .vector("content", "North", { k: 2 })
    .facets([{ property: Product.p.status, limit: 10 }])
  assert.equal(
    facets.facets[0]!.buckets.reduce((sum, bucket) => sum + bucket.count, 0),
    2
  )
  await assert.rejects(() =>
    objects
      .query()
      .vector("content", "North", { k: 1 })
      .where((p) => p.p.status.eq("visible"))
      .list()
  )
  for (const id of ["𐀀", "\uE000", "A", "a-2"]) {
    await objects.upsert({ properties: { id, title: "North", status: "tie" } })
    await objects.byId(id).vector("content").index()
  }
  assert.deepEqual(
    (
      await objects
        .query()
        .where((p) => p.p.status.eq("tie"))
        .vector("content", "North", { k: 4 })
        .list()
    ).objects.map((o) => o.primaryId),
    ["A", "a-2", "\uE000", "𐀀"]
  )
  if (fill) {
    await fill()
    // As a deploy does after the data grew: PostgreSQL indexes the profile here.
    if (isQueryPreparationCapableStorage(storage)) {
      await prepareObjectQueries({
        projectId: host.id,
        ontology: host.definitions.ontology,
        storage,
      })
    }

    // Regression proof: refuse past `vectorSearchCandidateLimit()` again; this search fails.
    // The five North objects are the nearest; which three of them come first is up to the index.
    const broad = await objects.query().vector("content", "North", { k: 3 }).list()
    assert.equal(broad.objects.length, 3)
    assert.equal(broad.total, 3)
    for (const object of broad.objects) {
      assert.equal(object.properties.title, "North")
      assert.ok(Math.abs(object.score! - 1) < 1e-3)
    }
    assert.equal(await objects.query().vector("content", "North", { k: 3 }).count(), 3)

    // A reader's condition holds past the cutoff too: `d` is the one North object it shows.
    // Regression proof: drop the condition from the index search; the `tie` objects come first.
    const untied = storage.objects.createConditionalReadScope({
      projectId: "vector-search",
      scope: compileConditionalObjectReadScope({
        kind: "conditional",
        conditions: [
          {
            objectTypeId: Product.id,
            predicate: { op: "neq", propertyId: "status", value: "tie", scalarKind: "string" },
          },
        ],
      }),
    })
    const seen = await untied.queryObjects!({
      projectId: "vector-search",
      query: { ...query, k: 3 },
    })
    assert.equal(seen.objects.length, 3)
    assert.equal(seen.objects[0]!.primaryId, "d")
    for (const object of seen.objects) assert.notEqual(object.properties.status, "tie")

    // A filter that leaves 4 of the 10,008 is searched exactly: all four, in exact order.
    const narrow = await objects
      .query()
      .where((p) => p.p.status.eq("tie"))
      .vector("content", "North", { k: 10 })
      .list()
    assert.deepEqual(
      narrow.objects.map((o) => o.primaryId),
      ["A", "a-2", "\uE000", "𐀀"]
    )
    assert.equal(narrow.total, 4)
  }
  console.log(
    "Vector search: ranking, normalization, filters, limits, terminals, authorization, configuration and invalidation passed"
  )
}
