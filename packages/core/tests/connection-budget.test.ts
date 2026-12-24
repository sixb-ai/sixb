import { describe, expect, test } from "bun:test"
import {
  connectionsFor,
  readApplicationName,
  readConnectionBudget,
  splitConnections,
} from "../src/machine/connections"

describe("a process's database connections", () => {
  test("divide between the lake's catalog and a pool at least as large", () => {
    // Red check: give the lake an operation per two connections in splitConnections; a budget of
    // 10 then gives it 4, whose 8 catalog connections leave the pool nothing.
    const split = (connections: number) => {
      const { pool, lakeOperations } = splitConnections(connections)
      return [pool, lakeOperations]
    }

    expect(split(6)).toEqual([2, 1])
    expect(split(8)).toEqual([4, 1])
    expect(split(9)).toEqual([5, 1])
    expect(split(10)).toEqual([4, 2])
    expect(split(14)).toEqual([6, 3])
    expect(split(20)).toEqual([10, 4])
    expect(split(47)).toEqual([37, 4])

    for (let connections = 6; connections <= 100; connections++) {
      const { pool, lakeOperations } = splitConnections(connections)
      expect(2 + pool + 2 * lakeOperations).toBe(connections)
      expect(2 * lakeOperations).toBeLessThanOrEqual(pool)
    }
  })

  test("follow the role sixb serve starts the process in, and SIXB_DB_CONNECTIONS over it", () => {
    const budget = (env: Record<string, string>) => {
      const { connections, stated, source } = readConnectionBudget(env)
      return { connections, stated, source }
    }

    expect(budget({})).toEqual({ connections: 20, stated: false, source: "the default" })
    expect(budget({ SIXB_ROLE: "web" }).connections).toBe(8)
    expect(budget({ SIXB_ROLE: "orchestrator" }).connections).toBe(6)
    expect(budget({ SIXB_ROLE: "agents" }).connections).toBe(6)
    expect(budget({ SIXB_ROLE: "worker" })).toEqual({
      connections: 12,
      stated: false,
      source: "the worker role's default",
    })
    expect(budget({ SIXB_ROLE: "web", SIXB_DB_CONNECTIONS: " 30 " })).toEqual({
      connections: 30,
      stated: true,
      source: "SIXB_DB_CONNECTIONS=30",
    })
  })

  // A managed PostgreSQL of 2 GB takes 47. A deploy runs both web servers and both sets of agents,
  // while the orchestrator and the worker move: the old one stops before the new one starts.
  test("fit a small managed PostgreSQL, through a deploy too", () => {
    const of = (role: string) => readConnectionBudget({ SIXB_ROLE: role }).connections
    const running = of("web") + of("orchestrator") + of("agents") + of("worker")

    expect(running).toBe(32)
    expect(running + of("web") + of("agents")).toBeLessThanOrEqual(47)
  })

  test("are a branch's on a branch, whatever the role, unless SIXB_DB_CONNECTIONS says", () => {
    // Red check: drop the branch's default from readConnectionBudget; a branch's `sixb dev` then
    // takes the 20 of a process no role names, on production's database.
    const budget = (env: Record<string, string>) => {
      const { connections, stated, source, onBranch } = readConnectionBudget(env)
      return { connections, stated, source, onBranch }
    }
    const branch = { SIXB_BRANCH: "feature/invoices" }

    expect(budget(branch)).toEqual({
      connections: 6,
      stated: false,
      source: "a branch's default",
      onBranch: true,
    })
    expect(budget({ ...branch, SIXB_ROLE: "worker" }).connections).toBe(6)
    expect(budget({ ...branch, SIXB_DB_CONNECTIONS: "10" })).toEqual({
      connections: 10,
      stated: true,
      source: "SIXB_DB_CONNECTIONS=10",
      onBranch: true,
    })
    expect(budget({}).onBranch).toBe(false)
  })

  test("refuse a number they cannot divide, and a role sixb serve never sets", () => {
    for (const value of ["0", "7.5", "ten"]) {
      expect(() => readConnectionBudget({ SIXB_DB_CONNECTIONS: value })).toThrow(
        `SIXB_DB_CONNECTIONS must be a positive integer, got '${value}'`
      )
    }
    expect(() => readConnectionBudget({ SIXB_DB_CONNECTIONS: "5" })).toThrow(
      "SIXB_DB_CONNECTIONS=5 is too few: a process needs at least 6"
    )
    expect(() => readConnectionBudget({ SIXB_ROLE: "toString" })).toThrow(
      "[Sixb] SIXB_ROLE is 'toString', which is no role of `sixb serve` (web, orchestrator, agents, worker). Unset it: `sixb serve` sets it for the process it starts."
    )
  })

  test("name the fewest connections that give the pool or the lake what an option asks", () => {
    expect(connectionsFor({ pool: 2 })).toBe(6)
    expect(connectionsFor({ pool: 5 })).toBe(9)
    expect(connectionsFor({ pool: 20 })).toBe(30)
    expect(connectionsFor({ lakeOperations: 2 })).toBe(10)
    expect(connectionsFor({ lakeOperations: 4 })).toBe(18)
    expect(connectionsFor({ lakeOperations: 5 })).toBeUndefined()

    for (const pool of [3, 8, 12, 40]) {
      const connections = connectionsFor({ pool }) ?? 0
      expect(splitConnections(connections).pool).toBeGreaterThanOrEqual(pool)
      expect(splitConnections(connections - 1).pool).toBeLessThan(pool)
    }
  })

  test("carry the role's name, so pg_stat_activity tells the processes apart", () => {
    expect(readApplicationName({})).toBe("sixb")
    expect(readApplicationName({ SIXB_ROLE: "web" })).toBe("sixb web")
    expect(readApplicationName({ SIXB_ROLE: "agents" })).toBe("sixb agents")
    expect(readApplicationName({ SIXB_ROLE: "worker" })).toBe("sixb worker")
    expect(readApplicationName({ SIXB_ROLE: "web", PGAPPNAME: "shop" })).toBeUndefined()
  })
})
