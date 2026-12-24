import { expect, test } from "bun:test"
import { readConnectionBudget } from "@sixb/core/internal/machine"
import { resolvePoolSize } from "../src/pool-size"

const poolSize = (env: Record<string, string>, max?: number) =>
  resolvePoolSize(max, readConnectionBudget(env))

test("the pool takes what the process's budget leaves it, after the lake's catalog", () => {
  // Red check: size the pool `max ?? 10` again; a web server's then opens 10 of its 6 connections.
  expect(poolSize({})).toBe(10)
  expect(poolSize({ SIXB_ROLE: "web" })).toBe(4)
  expect(poolSize({ SIXB_ROLE: "orchestrator" })).toBe(2)
  expect(poolSize({ SIXB_ROLE: "agents" })).toBe(2)
  expect(poolSize({ SIXB_ROLE: "worker" })).toBe(6)
  expect(poolSize({ SIXB_ROLE: "web", SIXB_DB_CONNECTIONS: "30" })).toBe(20)
})

test("the project's max wins over a role's budget, but must fit the one an operator states", () => {
  expect(poolSize({ SIXB_ROLE: "web" }, 10)).toBe(10)
  expect(poolSize({ SIXB_DB_CONNECTIONS: "10" }, 4)).toBe(4)

  expect(() => poolSize({ SIXB_DB_CONNECTIONS: "10" }, 8)).toThrow(
    "[SixbPg] PostgresStorage({ max: 8 }) does not fit SIXB_DB_CONNECTIONS=10. Of those 10 connections, 1 listens for queued work, 1 renews leases and 4 are the lake's, for 2 operation(s) on a PostgreSQL catalog: the pool gets 4. Raise SIXB_DB_CONNECTIONS to 16, or leave max out."
  )
  for (const max of [0, 2.5]) {
    expect(() => poolSize({}, max)).toThrow("PostgresStorage max must be a positive integer")
  }
})
