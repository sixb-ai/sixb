import { afterAll, beforeAll } from "bun:test"
import { closeTestDatabases, prepareTestDatabases } from "./helpers"

const composeFile = `${import.meta.dir}/../docker-compose.yml`

/** This worker's server, of those `run-e2e.ts` started: `bun test` numbers its workers from 1.
 * Unset, as in a direct `bun test`, this process starts its own. */
const servers = process.env.SIXB_TEST_DATABASE_URLS?.split(",")
const shared = servers?.[Number(process.env.BUN_TEST_WORKER_ID) - 1]
if (servers && !shared) {
  throw new Error(
    `[SixbPg] No test server for bun test worker ${process.env.BUN_TEST_WORKER_ID ?? "(none)"}.`
  )
}

// 60s budget for docker compose up + healthcheck. `bun run --workspaces test:e2e`
// runs workspaces in parallel, so on 2-vCPU CI runners several Docker images are
// pulled/started concurrently — a tighter timeout races postgres:17's cold start.
// The migrations run here too, once per process, rather than inside the first test's timeout.
beforeAll(async () => {
  if (!shared) {
    // Compose gives up before this hook does, and names the service that never became healthy.
    await Bun.$`docker compose -f ${composeFile} up -d --wait --wait-timeout 50`.quiet()
  }
  process.env.DATABASE_URL = shared ?? "postgresql://postgres:test@127.0.0.1:25329/postgres"
  await prepareTestDatabases()
}, 60_000)

afterAll(async () => {
  await closeTestDatabases()
  if (!shared) {
    await Bun.$`docker compose -f ${composeFile} down -v --remove-orphans`.quiet()
  }
}, 15_000)
