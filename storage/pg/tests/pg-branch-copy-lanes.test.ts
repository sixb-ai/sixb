import { expect, test } from "bun:test"
import { readConnectionBudget } from "@sixb/core/internal/machine"
import { copyLanesFor } from "../src/branches"

test("a branch copy's lanes come from the pool, so two copies open no more than it holds", () => {
  // Red check: give every copy 4 lanes again; the branches worker's two copies then open 16
  // connections beside its 12.
  const lanes = (env: Record<string, string>) => copyLanesFor(readConnectionBudget(env).pool)

  expect(lanes({ SIXB_ROLE: "worker" })).toBe(1)
  expect(lanes({ SIXB_ROLE: "web" })).toBe(1)
  expect(lanes({})).toBe(2)
  expect(lanes({ SIXB_DB_CONNECTIONS: "30" })).toBe(4)
  expect(copyLanesFor(1)).toBe(1)
  expect(copyLanesFor(100)).toBe(4)
})
