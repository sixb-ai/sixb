import { describe, expect, test } from "bun:test"
import { withLakeConcurrency } from "../src/lib/lake-concurrency"

describe("worker concurrency from the lake", () => {
  test("pipelines and syncs follow what the lake runs at once", () => {
    expect(withLakeConcurrency({}, { maxConcurrentOperations: 4 })).toEqual({
      pipeline: 4,
      sync: 4,
    })

    // A lake that names no limit is taken to run one operation at a time.
    expect(withLakeConcurrency({}, {})).toEqual({ pipeline: 1, sync: 1 })
  })

  test("a value the operator set wins", () => {
    // Red check: spread `configured` first in withLakeConcurrency; the pipeline gets the lake's.
    const concurrency = withLakeConcurrency(
      { pipeline: 7, projection: 2 },
      { maxConcurrentOperations: 4 }
    )

    expect(concurrency).toEqual({ pipeline: 7, projection: 2, sync: 4 })
  })
})
