import { afterAll, beforeAll } from "bun:test"
import { azureContainer } from "./azure"

const composeFile = `${import.meta.dir}/../docker-compose.yml`
const composeProject = `sixb-ducklake-${process.pid}`

beforeAll(async () => {
  // Compose gives up before this hook does, and names the service that never became healthy.
  await Bun.$`docker compose -p ${composeProject} -f ${composeFile} up -d --wait --wait-timeout 80 postgres s3 azure`.quiet()

  process.env.SIXB_DUCKLAKE_POSTGRES_HOST = "127.0.0.1"
  process.env.SIXB_DUCKLAKE_POSTGRES_PORT = "25331"
  process.env.SIXB_DUCKLAKE_POSTGRES_DATABASE = "postgres"
  process.env.SIXB_DUCKLAKE_POSTGRES_USER = "postgres"
  process.env.SIXB_DUCKLAKE_POSTGRES_PASSWORD = "test"
  process.env.SIXB_DUCKLAKE_S3_ENDPOINT = "127.0.0.1:19000"
  process.env.SIXB_DUCKLAKE_S3_BUCKET = "sixb-ducklake"
  process.env.SIXB_DUCKLAKE_S3_KEY_ID = "sixb"
  process.env.SIXB_DUCKLAKE_S3_SECRET = "sixb-secret"

  await azureContainer().createIfNotExists()
}, 90_000)

afterAll(async () => {
  // Also reclaim this run's containers if startup only partially succeeded.
  await Bun.$`docker compose -p ${composeProject} -f ${composeFile} down -v --remove-orphans`.quiet()
}, 30_000)
