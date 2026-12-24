import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { SixbCliError } from "../src/lib/errors"
import {
  resolveAgentConcurrency,
  resolveDevConcurrency,
  resolveSubagentConcurrency,
  resolveWorkerConcurrency,
} from "../src/lib/worker-concurrency"

const environmentVariables = [
  "SIXB_SYNC_WORKER_CONCURRENCY",
  "SIXB_AGENT_WORKER_CONCURRENCY",
  "SIXB_WORKFLOW_WORKER_CONCURRENCY",
  "SIXB_BRANCH",
  "SIXB_SUBAGENT_CONCURRENCY",
  "SIXB_SUBAGENT_CONCURRENCY_PER_RUN",
] as const

const originalEnvironment = Object.fromEntries(
  environmentVariables.map((name) => [name, process.env[name]])
) as Record<(typeof environmentVariables)[number], string | undefined>

function refusal(run: () => unknown): SixbCliError {
  try {
    run()
  } catch (error) {
    if (error instanceof SixbCliError) return error
    throw error
  }
  throw new Error("Expected the call to throw a SixbCliError.")
}

describe("worker concurrency configuration", () => {
  beforeEach(() => {
    for (const name of environmentVariables) {
      delete process.env[name]
    }
  })

  afterEach(() => {
    for (const name of environmentVariables) {
      const original = originalEnvironment[name]
      if (original === undefined) delete process.env[name]
      else process.env[name] = original
    }
  })

  test("leaves worker defaults in authority when nothing is configured", () => {
    expect(resolveAgentConcurrency(undefined)).toBeUndefined()
    expect(resolveWorkerConcurrency()).toEqual({})
    expect(resolveDevConcurrency()).toEqual({ agents: undefined, workers: {} })
  })

  test("reads a count per worker type, the last one of a type twice named", () => {
    expect(resolveWorkerConcurrency(["sync=8", "projection=5", "sync=10"])).toEqual({
      sync: 10,
      projection: 5,
    })
    expect(resolveAgentConcurrency("8")).toBe(8)
    // `sixb dev` runs both.
    expect(resolveDevConcurrency(["agent=4", "sync=2"])).toEqual({
      agents: 4,
      workers: { sync: 2 },
    })
  })

  test("points agents given to the worker to their own command", () => {
    const failure = refusal(() => resolveWorkerConcurrency(["agent=8"]))

    expect(failure.message).toContain("`sixb serve worker` runs no agents")
    expect(failure.remediation).toContain("sixb serve agents --concurrency <count>")
  })

  // A variable that silently stopped working would leave a server at its default. Reproduce: drop
  // `refuseRemovedVariables`.
  test("refuses a removed variable, and names what replaces it", () => {
    process.env.SIXB_SYNC_WORKER_CONCURRENCY = "2"
    const sync = refusal(() => resolveWorkerConcurrency())
    expect(sync.message).toContain("SIXB_SYNC_WORKER_CONCURRENCY is no longer read")
    expect(sync.remediation).toContain("sixb serve worker --concurrency sync=<count>")
    expect(sync.remediation).toContain("services.workers.concurrency")

    delete process.env.SIXB_SYNC_WORKER_CONCURRENCY
    process.env.SIXB_AGENT_WORKER_CONCURRENCY = "2"
    expect(refusal(() => resolveAgentConcurrency("8")).remediation).toContain(
      "services.agents.concurrency"
    )
  })

  // Reproduce: read the variable whatever the branch in `fromEnvironment`. A branch runs with
  // production's values, which size production's processes.
  test("leaves production's numbers to production on a branch, but takes a flag", () => {
    process.env.SIXB_WORKFLOW_WORKER_CONCURRENCY = "16"
    process.env.SIXB_SUBAGENT_CONCURRENCY = "8"
    process.env.SIXB_BRANCH = "feature/invoices"

    expect(resolveWorkerConcurrency()).toEqual({})
    expect(resolveSubagentConcurrency({ perWorker: undefined, perRun: undefined })).toEqual({})
    expect(resolveWorkerConcurrency(["workflow=2"])).toEqual({ workflow: 2 })
  })

  test("rejects malformed, zero, fractional, and unsafe concurrency values", () => {
    for (const value of ["", "0", "-1", "1.5", "many", "9007199254740992"]) {
      expect(() => resolveAgentConcurrency(value)).toThrow("Invalid worker concurrency")
    }
  })

  test("rejects malformed mappings and unknown worker types", () => {
    for (const value of ["sync", "=2", "sync=2=3"]) {
      expect(() => resolveWorkerConcurrency([value])).toThrow("type=count")
    }
    expect(() => resolveWorkerConcurrency(["unknown=2"])).toThrow(
      "Unknown worker concurrency type 'unknown'. Available: projection,"
    )
    expect(() => resolveDevConcurrency(["unknown=2"])).toThrow("Available: agent, projection,")
  })

  test("resolves the agent worker's child agents per worker and per turn", () => {
    expect(resolveSubagentConcurrency({ perWorker: undefined, perRun: undefined })).toEqual({})

    process.env.SIXB_SUBAGENT_CONCURRENCY = "6"
    process.env.SIXB_SUBAGENT_CONCURRENCY_PER_RUN = "3"
    expect(resolveSubagentConcurrency({ perWorker: undefined, perRun: undefined })).toEqual({
      subagentConcurrency: 6,
      subagentConcurrencyPerRun: 3,
    })
    expect(resolveSubagentConcurrency({ perWorker: "8", perRun: "2" })).toEqual({
      subagentConcurrency: 8,
      subagentConcurrencyPerRun: 2,
    })
    expect(() => resolveSubagentConcurrency({ perWorker: "0", perRun: undefined })).toThrow(
      "--subagent-concurrency"
    )
    expect(() => resolveSubagentConcurrency({ perWorker: undefined, perRun: "x" })).toThrow(
      "--subagent-concurrency-per-run"
    )
  })
})
