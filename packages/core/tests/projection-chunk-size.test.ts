import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { InMemoryStorage } from "../src"
import { migrateStorage } from "../src/storage/migrations"
import { createMaterializerFixture, replacement, sourceEntry } from "./materializer-fixture"

const START = Date.UTC(2026, 0, 1)

describe("the size of a projection's chunks", () => {
  afterEach(() => {
    mock.restore()
  })

  // Removal proof: return at the top of `sizeChunks` in source-run.ts, and every chunk takes 80.
  test("follows how long its commits take, between the fewest and the most it may take", async () => {
    // Each transaction takes what `took` says: the clock moves on as it ends.
    let now = START
    let took = 0
    const storage = new InMemoryStorage()
    const transaction = storage.transaction.bind(storage)
    spyOn(storage, "transaction").mockImplementation(async (run, options) => {
      const result = await transaction(run, options)
      now += took
      return result
    })

    const { materializer, ontology } = createMaterializerFixture({
      storage,
      dependencies: {
        clock: () => new Date(now),
        batching: { projectionChunkRows: 80, projectionChunkMillis: 1_000 },
      },
    })
    await migrateStorage(storage, { projectId: "project", ontology })

    const sizes: number[] = []
    const devices = Array.from({ length: 600 }, (_, index) => sourceEntry(`d${index}`, `n${index}`))
    await materializer.projections.replace({
      ...replacement("v1", "2026-01-01T00:00:00Z", devices),
      onCommit: (commit) => {
        sizes.push(commit.eventCount)
        // The second commit takes 4 s, the third 2 s, the others no time.
        took = sizes.length === 1 ? 4_000 : sizes.length === 2 ? 2_000 : 0
      },
    })

    // The second commit took 4 s for 80: 20 take 1 s, a quarter, the fewest. Each chunk fills while
    // the one before commits, so the third has 80 too. Once commits are in time, chunks double back
    // to 80, one step behind the commit that let them.
    expect(sizes.slice(0, 9)).toEqual([80, 80, 80, 20, 20, 40, 40, 80, 80])
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(600)
  })
})
