import { afterAll, beforeAll } from "bun:test"

const composeFile = `${import.meta.dir}/../docker-compose.yml`

// 60s budget for docker compose up + healthcheck. `bun run --workspaces test:e2e`
// runs workspaces in parallel, so on 2-vCPU CI runners several Docker images are
// pulled/started concurrently — keep the margin generous to avoid flakes.
beforeAll(async () => {
  // Compose gives up before this hook does, and names the service that never became healthy.
  await Bun.$`docker compose -f ${composeFile} up -d --wait --wait-timeout 50`.quiet()
  process.env.SIXB_REDIS_BROKER_URL = "redis://127.0.0.1:26380"
}, 60_000)

afterAll(async () => {
  await Bun.$`docker compose -f ${composeFile} down -v --remove-orphans`.quiet()
}, 15_000)
