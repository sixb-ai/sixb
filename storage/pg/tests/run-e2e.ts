import { $ } from "bun"

/**
 * `test:e2e`: runs the files given over several `bun test` workers, each against a PostgreSQL
 * server of its own, started here once and stopped at the end.
 *
 * Most of a test's time is PostgreSQL's, not this process's: one worker left the server waiting on
 * it. A server per worker, not one for all: each test already copies a database of its own
 * (`helpers.ts`), but transaction IDs and snapshots span the server, and replacement plans read
 * them. Another worker's open transaction holds back `pg_current_snapshot()`, and a test that
 * waits for a purge to pass it fails.
 *
 * Each worker keeps one module registry across its files (`--no-isolate`), as a single `bun test`
 * does, so it migrates its templates once. `setup.ts` runs in every worker, and starts no server
 * of its own when `SIXB_TEST_DATABASE_URLS` lists them.
 *
 * Usage:
 *   bun ./tests/run-e2e.ts <test files>
 */

const WORKERS = 4
const composeFile = `${import.meta.dir}/../docker-compose.yml`

const servers = Array.from({ length: WORKERS }, (_, index) => {
  const port = 25330 + index
  const env = { ...process.env, SIXB_TEST_POSTGRES_PORT: String(port) }
  const compose = (args: string[]) =>
    $`docker compose -p sixb-pg-e2e-${index + 1} -f ${composeFile} ${args}`.env(env).quiet()
  return { url: `postgresql://postgres:test@127.0.0.1:${port}/postgres`, compose }
})

let code = 1
try {
  // Compose gives up before the CI guard does, and names the service that never became healthy.
  await Promise.all(
    servers.map((server) => server.compose(["up", "-d", "--wait", "--wait-timeout", "50"]))
  )
  const tests = Bun.spawn(
    [
      process.execPath,
      "test",
      `--parallel=${WORKERS}`,
      "--no-isolate",
      // Several tests take 3.5 to 4.8 seconds on a runner, against bun's default bound of 5. The
      // CI guard around this still fails a hang after 90 seconds of silence.
      "--timeout",
      "30000",
      "--preload",
      "./tests/setup.ts",
      ...process.argv.slice(2),
    ],
    {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, SIXB_TEST_DATABASE_URLS: servers.map(({ url }) => url).join(",") },
      stdio: ["inherit", "inherit", "inherit"],
    }
  )
  code = await tests.exited
} finally {
  await Promise.all(
    servers.map((server) => server.compose(["down", "-v", "--remove-orphans"]).nothrow())
  )
}

process.exit(code)
