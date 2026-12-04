/**
 * Pulls the images one E2E suite's Docker Compose files name, before the suite runs.
 *
 * Each suite starts its containers in a `beforeAll` whose bound is sized for starting them, and a
 * cold pull counted against it: DuckLake's 90s hook once ran out before any test ran, and one 503
 * from Docker Hub's token service failed a suite outright. Pulled here, with retries, a registry's
 * bad minute costs a retry rather than the suite, and the hooks only start containers.
 *
 * Usage:
 *   bun scripts/pull-test-images.ts <package name>
 */

import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Glob } from "bun"

const LOG_PREFIX = "[PullTestImages]"

/** Waits before each retry. A registry outage is usually seconds long. */
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000]

if (import.meta.main) {
  const name = process.argv[2]
  if (!name) {
    console.error(`${LOG_PREFIX} Usage: bun scripts/pull-test-images.ts <package name>`)
    process.exit(2)
  }

  try {
    const files = await composeFilesOf(process.cwd(), name)
    for (const file of files) await pull(file)
    if (files.length === 0) console.log(`${LOG_PREFIX} ${name} starts no Compose services.`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

/** The Compose files under a workspace's directory, repo-relative. */
export async function composeFilesOf(root: string, name: string): Promise<string[]> {
  const { workspaces } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    workspaces: string[]
  }

  for (const pattern of workspaces) {
    for await (const file of new Glob(`${pattern}/package.json`).scan({ cwd: root })) {
      const manifest = JSON.parse(await readFile(join(root, file), "utf8")) as { name?: string }
      if (manifest.name !== name) continue

      const directory = dirname(file)
      const files: string[] = []
      const compose = new Glob("**/docker-compose*.{yml,yaml}")
      for await (const found of compose.scan({ cwd: join(root, directory) })) {
        if (!found.split("/").includes("node_modules")) files.push(join(directory, found))
      }
      return files.sort()
    }
  }

  throw new Error(`${LOG_PREFIX} No workspace is named ${name}.`)
}

async function pull(file: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const started = performance.now()
    const proc = Bun.spawn(["docker", "compose", "-f", file, "pull", "--quiet"], {
      stdout: "inherit",
      stderr: "pipe",
    })
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
    if (code === 0) {
      const seconds = ((performance.now() - started) / 1000).toFixed(1)
      console.log(`${LOG_PREFIX} Pulled the images of ${file} in ${seconds}s.`)
      return
    }

    const delay = RETRY_DELAYS_MS[attempt]
    if (delay === undefined) {
      throw new Error(`${LOG_PREFIX} Could not pull the images of ${file}:\n${stderr.trim()}`)
    }
    console.warn(`${LOG_PREFIX} Pulling ${file} failed; retrying in ${delay / 1000}s.\n${stderr}`)
    await Bun.sleep(delay)
  }
}
