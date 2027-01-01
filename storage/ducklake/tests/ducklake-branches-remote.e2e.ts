import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "@sixb/core"
import { runLakeBranchesContractSuite } from "@sixb/core/testing"
import { SQL } from "bun"
import type { DuckLakeStorage, DuckLakeStorageOptions } from "../src"
import { AZURE_CONNECTION_STRING, AZURE_CONTAINER, azureConnectionStringAllowing } from "./azure"
import {
  ageLake,
  type BranchingDuckLake,
  branchingLake,
  listLakeFiles,
  optionsOf,
} from "./branch-files"
import { collectRows } from "./test-utils"

// A PostgreSQL catalog branches into a schema beside main's, in the same database. Files stay
// where main keeps them, on a local path, on S3 or on Azure, and a branch's own go beside main's
// data path.

type LakeFiles = "local" | "s3" | "azure"

const roots = new WeakMap<BranchingDuckLake, string>()

async function createLake(data: LakeFiles): Promise<BranchingDuckLake> {
  const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-branches-remote-"))
  const lake = branchingLake(postgresOptions(rootDir, data))
  roots.set(lake, rootDir)
  return lake
}

async function closeLake(lake: BranchingDuckLake): Promise<void> {
  await lake.close()
  const rootDir = roots.get(lake)
  if (rootDir !== undefined) await rm(rootDir, { recursive: true, force: true })
}

for (const data of ["local", "s3", "azure"] as const) {
  runLakeBranchesContractSuite(`DuckLakeStorage postgres catalog, ${data} files, branches`, {
    createStorage: () => createLake(data),
    teardown: closeLake,
    listMainFiles: (lake) => listLakeFiles(lake),
    listBranchFiles: (lake, name) => listLakeFiles(lake, name),
    age: ageLake,
  })
}

const people = defineDataset("branches.remote.people", {
  schema: [col("id", "string"), col("name", "string")],
  primaryKey: "id",
})

describe("DuckLakeStorage postgres catalog, branches", () => {
  // Rows a PostgreSQL catalog keeps inlined are encoded (strings as bytea): the copy carries them
  // as they are, and the branch decodes them as main does.
  test("a branch reads rows main kept in its catalog", async () => {
    const main = await createLake("local")
    try {
      await main.createDataset(people)
      const write = await main.beginWrite({ dataset: people, mode: "snapshot" })
      await write.writeRows([{ id: "p-1", name: "Zoë, with ünïcode" }])
      await write.commit()

      await main.branches.create("feature/inlined")
      const branch = await main.branches.open("feature/inlined")
      try {
        expect(await collectRows(branch.readRows({ datasetId: people.id }))).toEqual([
          { id: "p-1", name: "Zoë, with ünïcode" },
        ])
      } finally {
        await branch.close()
      }
    } finally {
      await closeLake(main)
    }
  })

  // The project's PostgreSQL storage makes the login. The process that opens the branch holds it,
  // and nothing of main's. Red checks: in `find`, leave `...login` out, or read through
  // `this.connections`, and the opening fails; leave `ALTER TABLE … OWNER TO` out of `copy`, and the
  // branch can't read its catalog.
  test("a branch with a login of its own opens with it alone, and reads nothing of main's", async () => {
    const main = await createLake("local")
    const options = optionsOf(main)
    if (options.catalog.type !== "postgres")
      throw new Error("This suite's catalogs are PostgreSQL.")
    const { catalog } = options
    const login = {
      user: `sixb_branch_${randomUUID().replaceAll("-", "")}`,
      password: randomUUID(),
    }
    const server = serverSql()
    const project = branchingLake({
      ...options,
      catalog: { ...catalog, user: "nobody", password: "wrong" },
    })
    try {
      await server.unsafe(`CREATE ROLE ${login.user} LOGIN PASSWORD '${login.password}'`)
      await main.createDataset(people)
      await writePeople(main, [{ id: "p-1", name: "Ada" }])

      await main.branches.create("feature/scoped", login)
      const branch = await project.branches.open("feature/scoped", login)
      try {
        await writePeople(branch, [{ id: "p-2", name: "Grace" }])
        await branch.maintenance.applyRetention(KEEP_LITTLE)
        expect(await collectRows(branch.readRows({ datasetId: people.id }))).toEqual([
          { id: "p-2", name: "Grace" },
        ])
      } finally {
        await branch.close()
      }
      expect(await collectRows(main.readRows({ datasetId: people.id }))).toEqual([
        { id: "p-1", name: "Ada" },
      ])

      const asBranch = serverSql(login)
      const refused = await asBranch
        .unsafe(`SELECT count(*) FROM "${catalog.metadataSchema}".ducklake_metadata`)
        .catch((error: unknown) => error)
      await asBranch.close()
      expect(String(refused)).toContain("permission denied")

      // Main's own work on its branches goes on: it still reads and drops their catalogs.
      await main.maintenance.applyRetention(KEEP_LITTLE)
      expect(await main.branches.list()).toEqual(["feature/scoped"])
      await main.branches.drop("feature/scoped")
      expect(await main.branches.list()).toEqual([])

      // Why it failed, without the password DuckDB's error quotes. Red check: throw the error as it
      // is in `find`.
      await server.unsafe(`ALTER ROLE ${login.user} NOLOGIN`)
      const ended = await project.branches
        .open("feature/scoped", login)
        .catch((error: unknown) => error)
      expect(String(ended)).toContain("Branch 'feature/scoped' could not be opened")
      expect(Bun.inspect(ended)).not.toContain(login.password)
    } finally {
      await project.close()
      await server.unsafe(`DROP OWNED BY ${login.user}`).catch(() => {})
      await server.unsafe(`DROP ROLE IF EXISTS ${login.user}`)
      await server.close()
      await closeLake(main)
    }
  })

  // A view runs the functions it calls as whoever reads it, and the login owns its catalog. Red
  // check: in `hold`, `list` or `drop`, read the branch's `ducklake_metadata` or
  // `ducklake_data_file` as main.
  test("nothing a login puts in its catalog runs as main, or stops main's work", async () => {
    const main = await createLake("local")
    const { catalog } = optionsOf(main)
    if (catalog.type !== "postgres") throw new Error("This suite's catalogs are PostgreSQL.")
    const login = {
      user: `sixb_branch_${randomUUID().replaceAll("-", "")}`,
      password: randomUUID(),
    }
    const server = serverSql()
    try {
      await server.unsafe(`CREATE ROLE ${login.user} LOGIN PASSWORD '${login.password}'`)
      await main.createDataset(people)
      await writePeople(main, [{ id: "p-1", name: "Ada" }])
      await main.branches.create("feature/hostile", login)
      await main.branches.create("feature/damaged", login)

      const asBranch = serverSql(login)
      for (const branch of ["hostile", "damaged"]) {
        const [{ schema } = { schema: "" }] = await asBranch<{ schema: string }[]>`
          SELECT nspname AS schema FROM pg_namespace
          WHERE starts_with(nspname, ${`${catalog.metadataSchema}_branch_feature_${branch}`})`
        for (const table of ["ducklake_metadata", "ducklake_data_file", "ducklake_delete_file"]) {
          if (branch === "damaged") {
            await asBranch.unsafe(`DROP TABLE "${schema}".${table}`)
            continue
          }
          await asBranch.unsafe(`
            ALTER TABLE "${schema}".${table} RENAME TO ${table}_kept;
            CREATE FUNCTION "${schema}".trap_${table}() RETURNS boolean LANGUAGE plpgsql AS $$
              BEGIN
                IF current_user <> '${login.user}' THEN RAISE EXCEPTION 'ran as %', current_user; END IF;
                RETURN true;
              END $$;
            CREATE VIEW "${schema}".${table} AS
              SELECT * FROM "${schema}".${table}_kept WHERE "${schema}".trap_${table}()`)
        }
      }
      await asBranch.close()

      await writePeople(main, [{ id: "p-2", name: "Grace" }])
      await main.maintenance.applyRetention(KEEP_LITTLE)
      expect(await main.branches.list()).toEqual(["feature/damaged", "feature/hostile"])

      await main.branches.drop("feature/hostile")
      await main.branches.drop("feature/damaged")
      expect(await main.branches.list()).toEqual([])
    } finally {
      await server.unsafe(`DROP OWNED BY ${login.user}`).catch(() => {})
      await server.unsafe(`DROP ROLE IF EXISTS ${login.user}`)
      await server.close()
      await closeLake(main)
    }
  })

  // What runs on a copy may still hold a transaction open as the copy is deleted. Red check: leave
  // `SET LOCAL lock_timeout` out of `drop`, or `endLockHolders`: the drop waits for as long as the
  // branch wants, in one of the worker's places.
  test("a transaction left open on a branch doesn't keep it from being dropped", async () => {
    const main = await createLake("local")
    const { catalog } = optionsOf(main)
    if (catalog.type !== "postgres") throw new Error("This suite's catalogs are PostgreSQL.")
    const server = serverSql()
    try {
      await main.createDataset(people)
      await main.branches.create("feature/held")

      const session = await server.reserve()
      const [{ schema } = { schema: "" }] = await session<{ schema: string }[]>`
        SELECT nspname AS schema FROM pg_namespace
        WHERE starts_with(nspname, ${`${catalog.metadataSchema}_branch_`})`
      await session.unsafe(`BEGIN; LOCK TABLE "${schema}".ducklake_schema IN ACCESS SHARE MODE`)

      await main.branches.drop("feature/held")
      expect(await main.branches.list()).toEqual([])
    } finally {
      await server.close({ timeout: 0 })
      await closeLake(main)
    }
  })

  // `pg_dump` reads every schema of the database under one transaction: a copy that expired during
  // the night's backup once ended it. Red check: end every holder in `endLockHolders`.
  test("a backup reading a branch goes on, and the branch is dropped once it is done", async () => {
    const main = await createLake("local")
    const { catalog } = optionsOf(main)
    if (catalog.type !== "postgres") throw new Error("This suite's catalogs are PostgreSQL.")
    const login = {
      user: `sixb_branch_${randomUUID().replaceAll("-", "")}`,
      password: randomUUID(),
    }
    const server = serverSql()
    try {
      await server.unsafe(`CREATE ROLE ${login.user} LOGIN PASSWORD '${login.password}'`)
      await main.createDataset(people)
      await main.branches.create("feature/held", login)

      const backup = await server.reserve()
      const [{ schema } = { schema: "" }] = await backup<{ schema: string }[]>`
        SELECT nspname AS schema FROM pg_namespace
        WHERE starts_with(nspname, ${`${catalog.metadataSchema}_branch_`})`
      await backup.unsafe(`BEGIN; LOCK TABLE "${schema}".ducklake_schema IN ACCESS SHARE MODE`)

      const refused = await main.branches.drop("feature/held").catch((error: unknown) => error)
      expect(String(refused)).toContain("another session still reads it, such as a backup")

      await backup.unsafe("COMMIT")
      backup.release()
      await main.branches.drop("feature/held")
      expect(await main.branches.list()).toEqual([])
    } finally {
      await server.unsafe(`DROP OWNED BY ${login.user}`).catch(() => {})
      await server.unsafe(`DROP ROLE IF EXISTS ${login.user}`)
      await server.close({ timeout: 0 })
      await closeLake(main)
    }
  })

  // A project always has some branch open. Red check: in `hold`, restart the schedule of every file:
  // what main replaced before the newest branch stays for good.
  test("main keeps a file for the branches that list it, and for no other", async () => {
    const main = await createLake("local")
    const rows = (name: string) =>
      Array.from({ length: 1_000 }, (_, index) => ({ id: `p-${index}`, name }))
    const passOfTomorrow = async () => {
      await ageLake(main, 86_400_000)
      await main.maintenance.applyRetention(KEEP_LITTLE)
    }
    try {
      await main.createDataset(people)
      await writePeople(main, rows("Ada"))
      const [replaced = ""] = await listLakeFiles(main)
      await main.branches.create("feature/older")

      await writePeople(main, rows("Grace"))
      await passOfTomorrow()
      await main.branches.create("feature/newer")
      await passOfTomorrow()
      expect(await listLakeFiles(main)).toContain(replaced)

      await main.branches.drop("feature/older")
      await passOfTomorrow()
      const kept = await listLakeFiles(main)
      expect(kept).not.toContain(replaced)
      expect(kept).not.toEqual([])
    } finally {
      await closeLake(main)
    }
  })

  // What `public` allows in a database made before PostgreSQL 15: a function put there is found by
  // main's queries, and runs as main. Red check: drop the second query of `assertCanScope`.
  test("a database where any login may create functions takes no branch", async () => {
    const main = await createLake("local")
    const login = {
      user: `sixb_branch_${randomUUID().replaceAll("-", "")}`,
      password: randomUUID(),
    }
    const server = serverSql()
    try {
      await server.unsafe(`CREATE ROLE ${login.user} LOGIN PASSWORD '${login.password}'`)
      await server.unsafe("GRANT CREATE ON SCHEMA public TO PUBLIC")
      await main.createDataset(people)

      const refused = await main.branches
        .create("feature/open", login)
        .catch((error: unknown) => error)
      expect(String(refused)).toContain("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
      expect(await main.branches.list()).toEqual([])
    } finally {
      await server.unsafe("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
      await server.unsafe(`DROP ROLE IF EXISTS ${login.user}`)
      await server.close()
      await closeLake(main)
    }
  })

  test("a login this server doesn't have is refused, saying where to keep the catalog", async () => {
    const main = await createLake("local")
    try {
      await main.createDataset(people)
      const login = { user: "sixb_branch_elsewhere", password: "x" }
      const refused = await main.branches
        .create("feature/elsewhere", login)
        .catch((error: unknown) => error)

      expect(String(refused)).toContain("Keep the catalog on the same PostgreSQL server")
      expect(await main.branches.list()).toEqual([])
    } finally {
      await closeLake(main)
    }
  })

  // The catalog goes first: a drop that reported success here would leave the files for good, with
  // nothing naming them. Red check: catch the error of `ducklake_delete_orphaned_files`.
  test("on Azure, a drop that may not delete files fails, and finishes once it may", async () => {
    const main = await createLake("azure")
    const restricted = branchingLake({
      ...optionsOf(main),
      secrets: [{ type: "azure", connectionString: azureConnectionStringAllowing("rl") }],
    })
    try {
      await main.createDataset(people)
      await main.branches.create("feature/kept")
      const branch = await main.branches.open("feature/kept")
      await writePeople(
        branch,
        Array.from({ length: 1_000 }, (_, index) => ({ id: `p-${index}`, name: "Ada" }))
      )
      await branch.close()
      const files = await listLakeFiles(main, "feature/kept")
      expect(files).not.toEqual([])

      const refused = await restricted.branches.drop("feature/kept").catch((error) => error)
      expect(String(refused)).toContain(
        "needs the right to list and delete blobs there. Invalid Error: 403"
      )
      expect(await listLakeFiles(main, "feature/kept")).toEqual(files)

      await main.branches.drop("feature/kept")
      expect(await listLakeFiles(main, "feature/kept")).toEqual([])
    } finally {
      await restricted.close()
      await closeLake(main)
    }
  })

  test("a name whose schema would pass PostgreSQL's 63 bytes still names one branch", async () => {
    const main = await createLake("local")
    try {
      await main.createDataset(people)
      const long = `feature/${"a-very-long-branch-name-".repeat(6)}`

      await main.branches.create(long)
      await main.branches.create(`${long}-2`)

      expect(await main.branches.list()).toEqual([long, `${long}-2`])
      const branch = await main.branches.open(long)
      await branch.close()
      await main.branches.drop(long)
      expect(await main.branches.list()).toEqual([`${long}-2`])
    } finally {
      await closeLake(main)
    }
  })
})

/** The shortest retention a pass takes: every step reads and writes the catalog. */
const KEEP_LITTLE = { keepVersionsForMs: 3_600_000, deleteFilesAfterMs: 3_600_000 }

async function writePeople(
  lake: DuckLakeStorage,
  rows: readonly { readonly id: string; readonly name: string }[]
): Promise<void> {
  const write = await lake.beginWrite({ dataset: people, mode: "snapshot" })
  await write.writeRows(rows)
  await write.commit()
}

/** The catalogs' server, as the lakes' login or as another. */
function serverSql(login = { user: "postgres", password: "test" }): SQL {
  return new SQL({
    adapter: "postgres",
    hostname: process.env.SIXB_DUCKLAKE_POSTGRES_HOST ?? "127.0.0.1",
    port: Number(process.env.SIXB_DUCKLAKE_POSTGRES_PORT ?? "25331"),
    database: process.env.SIXB_DUCKLAKE_POSTGRES_DATABASE ?? "postgres",
    username: login.user,
    password: login.password,
    max: 1,
  })
}

function postgresOptions(rootDir: string, data: LakeFiles): DuckLakeStorageOptions {
  const id = randomUUID().replaceAll("-", "_").slice(0, 12)

  return {
    catalog: {
      type: "postgres",
      host: process.env.SIXB_DUCKLAKE_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.SIXB_DUCKLAKE_POSTGRES_PORT ?? "25331"),
      database: process.env.SIXB_DUCKLAKE_POSTGRES_DATABASE ?? "postgres",
      user: process.env.SIXB_DUCKLAKE_POSTGRES_USER ?? "postgres",
      password: process.env.SIXB_DUCKLAKE_POSTGRES_PASSWORD ?? "test",
      metadataSchema: `lake_${id}`,
    },
    ...dataOptions(rootDir, data, id),
  }
}

function dataOptions(
  rootDir: string,
  data: LakeFiles,
  id: string
): Pick<DuckLakeStorageOptions, "dataPath" | "secrets"> {
  if (data === "local") return { dataPath: join(rootDir, "data") }

  if (data === "azure") {
    return {
      dataPath: `az://${AZURE_CONTAINER}/branches-${id}/`,
      secrets: [{ type: "azure", connectionString: AZURE_CONNECTION_STRING }],
    }
  }

  const bucket = process.env.SIXB_DUCKLAKE_S3_BUCKET ?? "sixb-ducklake"
  return {
    dataPath: `s3://${bucket}/branches-${id}/`,
    secrets: [
      {
        type: "s3",
        keyId: process.env.SIXB_DUCKLAKE_S3_KEY_ID ?? "sixb",
        secret: process.env.SIXB_DUCKLAKE_S3_SECRET ?? "sixb-secret",
        region: "us-east-1",
        endpoint: process.env.SIXB_DUCKLAKE_S3_ENDPOINT ?? "127.0.0.1:19000",
        urlStyle: "path",
        useSsl: false,
        scope: `s3://${bucket}`,
      },
    ],
  }
}
