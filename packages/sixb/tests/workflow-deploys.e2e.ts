import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"

// Deploys that change a workflow while its runs wait on an agent step, on the infrastructure
// production runs on: PostgreSQL storage and BullMQ on Redis. Each release is a process of its own,
// which knows only its own definitions and what it finds in those services, as two deployments of
// one project.
//
// The services are throwaway containers of this test's own Compose project.
//
// To see what a guard proves, remove it and run this file:
// - `assertStartedNodesUnchanged` in `createForAgentNodeResume`: the reordered release fails the
//   run as `workflow.node_failed`, with no word of the node that moved.
// - `definitionHashes` in `WorkflowWorker.claimRun`: the release that dropped the workflow fails the
//   run instead of putting it back.

const COMPOSE_FILE = join(import.meta.dir, "fixtures/workflow-deploys/docker-compose.yml")
const COMPOSE_PROJECT = `sixb-workflow-deploys-${process.pid}`
const PROCESS = join(import.meta.dir, "fixtures/workflow-deploys/process.ts")

const CONTAINERS_BUDGET_MS = 120_000
const PROCESS_BUDGET_MS = 60_000

const compose = ["docker", "compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE]

const services = { postgresPort: 0, redisPort: 0 }
let databases = 0

async function runBounded(command: string[], env: Record<string, string>, budgetMs: number) {
  const proc = Bun.spawn(command, {
    cwd: import.meta.dir,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = new Response(proc.stdout).text()
  const stderr = new Response(proc.stderr).text()

  const killTimer = setTimeout(() => proc.kill(), budgetMs)
  try {
    const exitCode = await proc.exited
    return { exitCode, stdout: await stdout, stderr: await stderr }
  } finally {
    clearTimeout(killTimer)
  }
}

async function dockerCompose(args: string[]) {
  const result = await runBounded([...compose, ...args], {}, CONTAINERS_BUDGET_MS)
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

async function publishedPort(service: string, port: number): Promise<number> {
  const published = await dockerCompose(["port", service, String(port)])
  return Number(published.split(":").at(-1))
}

beforeAll(async () => {
  await dockerCompose(["up", "-d", "--wait"])
  services.postgresPort = await publishedPort("postgres", 5432)
  services.redisPort = await publishedPort("redis", 6379)
}, CONTAINERS_BUDGET_MS)

afterAll(async () => {
  await dockerCompose(["down", "-v", "--remove-orphans"])
}, CONTAINERS_BUDGET_MS)

/** One project's worth of state: its own database and Redis key space. */
async function createEnvironment(): Promise<Record<string, string>> {
  databases += 1
  const database = `deploys_${databases}`

  await dockerCompose(["exec", "-T", "postgres", "createdb", "-U", "postgres", database])
  await dockerCompose(["exec", "-T", "redis", "redis-cli", "flushall"])

  return {
    E2E_POSTGRES_URL: `postgresql://postgres:test@127.0.0.1:${services.postgresPort}/${database}`,
    E2E_REDIS_URL: `redis://127.0.0.1:${services.redisPort}`,
  }
}

type Release = "v1" | "adds-a-kind" | "checks-the-sender-first" | "drops-the-workflow"

/** Runs one phase of one release, and returns what it reported. */
async function inRelease(
  env: Record<string, string>,
  release: Release,
  phase: string,
  runId = "thread-1"
) {
  const result = await runBounded(["bun", PROCESS, release, phase, runId], env, PROCESS_BUDGET_MS)
  expect(result.exitCode, result.stderr).toBe(0)

  return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}")
}

describe("a deploy while a run waits on its agent step", () => {
  test("a compatible change resumes the run on the new release", async () => {
    const env = await createEnvironment()

    const waiting = await inRelease(env, "v1", "wait-for-agent-step")
    expect(waiting.run).toMatchObject({ status: "waiting", currentNodeIndex: 1 })

    const after = await inRelease(env, "adds-a-kind", "finish-agent-step")
    expect(after.run).toMatchObject({ status: "succeeded", currentNodeIndex: 3 })
    expect(after.run.definitionHash).not.toBe(waiting.run.definitionHash)
    expect(after.nodes).toEqual([
      "classify:succeeded",
      "confirm-classification:succeeded",
      "record:succeeded",
      "archive:succeeded",
    ])

    // The shape the run last ran on is the new release's, as that release's worker registered it.
    expect(after.shapeNodes).toBe(4)
  }, 150_000)

  test("a node inserted before the agent step fails the run, and says which", async () => {
    const env = await createEnvironment()

    const waiting = await inRelease(env, "v1", "wait-for-agent-step")
    const after = await inRelease(env, "checks-the-sender-first", "finish-agent-step")

    expect(after.run).toMatchObject({
      status: "failed",
      definitionHash: waiting.run.definitionHash,
      error: {
        code: "workflow.definition_changed",
        message:
          "The workflow changed in a way this run can't resume on. Node 2, agent 'confirm-classification', is now step 'check-sender'.",
        details: { nodeId: "confirm-classification", nodeIndex: 1 },
      },
    })
    expect(after.nodes).toEqual(["classify:succeeded", "confirm-classification:succeeded"])
  }, 150_000)
})

describe("a deploy that drops a workflow", () => {
  test("puts its runs back, and a release that defines it runs them", async () => {
    const env = await createEnvironment()

    const requested = await inRelease(env, "v1", "request")
    expect(requested.run).toMatchObject({ status: "queued" })

    // A worker of the release without the workflow meets the run first.
    const met = await inRelease(env, "drops-the-workflow", "meet-the-run")
    const [putBack] = met.decisions
    expect(putBack.kind).toBe("retry")
    // Five seconds, where a delivery that failed comes back after one.
    expect(Date.parse(putBack.availableAt) - Date.parse(putBack.at)).toBeGreaterThan(4_000)
    expect(met.decisions.map((decision: { kind: string }) => decision.kind)).not.toContain("fail")
    expect(met.run).toMatchObject({ status: "queued", attempt: 0 })
    expect(met.run.error).toBeUndefined()

    // A rollback, or a newer worker that defines it, takes the run once its job comes back.
    const taken = await inRelease(env, "v1", "take-the-run")
    expect(taken.run).toMatchObject({ status: "waiting", attempt: 1 })
    expect(taken.nodes).toEqual(["classify:succeeded", "confirm-classification:waiting"])
  }, 150_000)
})
