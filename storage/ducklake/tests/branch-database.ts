import { randomBytes } from "node:crypto"
import { readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import { S3Client, SQL } from "bun"

/** The PostgreSQL database `tests/setup.ts` starts, which branches keep their catalogs in. */
export function branchDatabaseUrl(): string {
  const env = process.env
  const user = env.SIXB_DUCKLAKE_POSTGRES_USER ?? "postgres"
  const password = env.SIXB_DUCKLAKE_POSTGRES_PASSWORD ?? "test"
  const host = env.SIXB_DUCKLAKE_POSTGRES_HOST ?? "127.0.0.1"
  const port = env.SIXB_DUCKLAKE_POSTGRES_PORT ?? "54331"
  const database = env.SIXB_DUCKLAKE_POSTGRES_DATABASE ?? "postgres"
  return `postgres://${user}:${password}@${host}:${port}/${database}`
}

/**
 * Branch catalogs for one test: each branch name its own schema, unique to the test, dropped with
 * the schemas an import staged.
 */
export class BranchSchemas {
  private readonly id = randomBytes(5).toString("hex")
  private readonly names = new Set<string>()

  database(branch: string): { readonly url: string; readonly schema: string } {
    const schema = `branch_${this.id}_${branch.replaceAll(/[^a-z0-9]/g, "_")}`.slice(0, 40)
    this.names.add(schema)
    return { url: branchDatabaseUrl(), schema }
  }

  async drop(): Promise<void> {
    const sql = new SQL({ url: branchDatabaseUrl(), max: 1 })
    try {
      for (const schema of this.names) {
        const staged =
          await sql`SELECT nspname FROM pg_namespace WHERE nspname LIKE ${`${schema}_import_%`}`
        for (const { nspname } of staged)
          await sql.unsafe(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`)
        await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      }
    } finally {
      await sql.close()
    }
  }
}

/** Every file under a local directory, by path relative to `root`. */
export async function listLocalFiles(root: string, directory = root): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
}

/** Every object under a prefix of the test bucket. */
export async function listBucket(prefix: string): Promise<string[]> {
  const s3 = new S3Client({
    bucket: process.env.SIXB_DUCKLAKE_S3_BUCKET ?? "sixb-ducklake",
    accessKeyId: process.env.SIXB_DUCKLAKE_S3_KEY_ID ?? "sixb",
    secretAccessKey: process.env.SIXB_DUCKLAKE_S3_SECRET ?? "sixb-secret",
    endpoint: `http://${process.env.SIXB_DUCKLAKE_S3_ENDPOINT ?? "127.0.0.1:19000"}`,
    region: "us-east-1",
  })
  const keys: string[] = []
  let startAfter: string | undefined
  for (;;) {
    const page = await s3.list({ prefix, ...(startAfter ? { startAfter } : {}) })
    keys.push(...(page.contents ?? []).map((object) => object.key))
    if (!page.isTruncated || !page.contents?.length) return keys.sort()
    startAfter = page.contents[page.contents.length - 1]?.key
  }
}
