import { join } from "node:path"
import type { DatasetRow } from "@sixb/core"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import type { DuckLakeCatalogOptions } from "../src/types"

export async function collectRows(rows: AsyncIterable<DatasetRow>): Promise<DatasetRow[]> {
  const result: DatasetRow[] = []
  for await (const row of rows) {
    result.push(row)
  }
  return result
}

export function localDuckLakeOptions(
  rootDir: string,
  catalog: "duckdb" | "sqlite" = "duckdb"
): DuckLakeStorageOptions {
  return {
    catalog: {
      type: catalog,
      path: join(rootDir, "metadata.ducklake"),
    },
    dataPath: join(rootDir, "data"),
  }
}

export function createLocalDuckLakeStorage(
  rootDir: string,
  catalog: "duckdb" | "sqlite" = "duckdb"
): DuckLakeStorage {
  return new DuckLakeStorage(localDuckLakeOptions(rootDir, catalog))
}

export type QuackCatalogOptions = Extract<DuckLakeCatalogOptions, { type: "quack" }>

/** A Quack server over one catalog file, in a child process; see `fixtures/quack-server.ts`. */
export interface QuackServer {
  readonly catalog: QuackCatalogOptions
  /** Stops the server and starts it again on the same port and file. */
  restart(): Promise<void>
  stop(): Promise<void>
}

export async function startQuackServer(rootDir: string): Promise<QuackServer> {
  const path = join(rootDir, "catalog.duckdb")
  const token = "sixb-test-token"
  let child = await spawnQuackServer(path, token, 0)
  const catalog: QuackCatalogOptions = { type: "quack", host: "localhost", port: child.port, token }

  return {
    catalog,
    async restart() {
      await stopChild(child.process)
      child = await spawnQuackServer(path, token, child.port)
    },
    stop: () => stopChild(child.process),
  }
}

async function spawnQuackServer(path: string, token: string, port: number) {
  const child = Bun.spawn(
    [Bun.argv[0], join(import.meta.dir, "fixtures/quack-server.ts"), path, token, String(port)],
    { stdout: "pipe", stderr: "inherit" }
  )
  const timer = setTimeout(() => child.kill(), 30_000)
  try {
    const reader = child.stdout.getReader()
    let output = ""
    while (!output.includes("\n")) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`[Test] The Quack server exited before serving: ${output}`)
      output += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    return {
      process: child,
      port: (JSON.parse(output.split("\n")[0] ?? "") as { port: number }).port,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function stopChild(child: ReturnType<typeof Bun.spawn>): Promise<void> {
  child.kill()
  await child.exited
}
