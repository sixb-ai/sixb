import { expect, test } from "bun:test"
import { searchesPgVectorIndexes } from "../src/objects/vector-indexes"

test("profiles are indexed only on a pgvector that filters along the index", () => {
  // pgvector 0.7 builds the index but rejects `hnsw.iterative_scan`, so every search past the
  // exact limit would fail. Regression proof: return true here; 0.7.4 is accepted.
  for (const version of ["0.5.1", "0.7.4", "0.7.99"]) {
    expect(searchesPgVectorIndexes(version)).toBe(false)
  }
  for (const version of ["0.8.0", "0.8.1", "0.10.0", "1.0"]) {
    expect(searchesPgVectorIndexes(version)).toBe(true)
  }
})
