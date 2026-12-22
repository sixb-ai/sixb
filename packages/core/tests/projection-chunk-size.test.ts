import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { InMemoryStorage } from "../src"
import { migrateStorage } from "../src/storage/migrations"
import {
  createMaterializerFixture,
  replacement,
  sourceEntry,
  sourceEntryWithParent,
} from "./materializer-fixture"

const START = Date.UTC(2026, 0, 1)

describe("the size of a projection's chunks", () => {
  afterEach(() => {
    mock.restore()
  })

  // Removal proof: return at the top of `sizeCommits` in source-run.ts, and every chunk takes 80.
  test("follows how long its commits take, between the fewest and the most it may take", async () => {
    // The second commit takes 4 s, the third 2 s, the others no time.
    const devices = Array.from({ length: 600 }, (_, index) => sourceEntry(`d${index}`, `n${index}`))
    const sizes = await project(devices, (commit) => [0, 4_000, 2_000][commit] ?? 0)

    // The second commit took 4 s for 80: 20 take 1 s, a quarter, the fewest. Each chunk fills while
    // the one before commits, so the third has 80 too. Once commits are in time, chunks double back
    // to 80, one step behind the commit that let them.
    expect(sizes.slice(0, 9)).toEqual([80, 80, 80, 20, 20, 40, 40, 80, 80])
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(600)
  })

  // Removal proof: leave the links out of `share` in `sizeCommits`, and every one of them takes 100.
  test("gives the links of an object the same bounds", async () => {
    const reports = Array.from({ length: 320 }, (_, index) =>
      sourceEntryWithParent(`d${index}`, `n${index}`, "hub")
    )
    const sizes = await project([...reports, sourceEntry("hub", "hub")], (commit) =>
      commit === 5 ? 4_000 : 0
    )

    // The hub comes fifth, with the links that fit. The commit of the next ones takes 4 s.
    expect(sizes).toEqual([80, 80, 80, 80, 1 + 100, 100, 25, 50, 45, 0])
  })
})

/**
 * Applies the devices in chunks of 80 and 100 links, each meant to take 1 s. `took` says how long
 * each commit takes, from the first one on. Returns how many events each has.
 */
async function project(
  devices: readonly ReturnType<typeof sourceEntry>[],
  took: (commit: number) => number
): Promise<number[]> {
  let now = START
  const sizes: number[] = []
  const storage = new InMemoryStorage()
  const transaction = storage.transaction.bind(storage)
  spyOn(storage, "transaction").mockImplementation(async (run, options) => {
    const result = await transaction(run, options)
    now += took(sizes.length)
    return result
  })

  const { materializer, ontology } = createMaterializerFixture({
    storage,
    dependencies: {
      clock: () => new Date(now),
      batching: {
        projectionChunkRows: 80,
        projectionChunkLinks: 100,
        projectionChunkMillis: 1_000,
      },
    },
  })
  await migrateStorage(storage, { projectId: "project", ontology })

  await materializer.projections.replace({
    ...replacement("v1", "2026-01-01T00:00:00Z", devices),
    onCommit: (commit) => {
      sizes.push(commit.eventCount)
    },
  })
  return sizes
}
