import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { runTypegen } from "../src/commands/typegen"
import { configSetsUsers } from "../src/lib/typegen"
import { runInProcess } from "./shared/in-process"

const CORE = JSON.stringify(resolve(import.meta.dir, "../../core/src/index.ts"))
const NOTE = `import { defineObjectType, prop } from ${CORE}
export const Note = defineObjectType({
  id: "Note",
  name: "Note",
  properties: [prop("id", "string", { required: true, primary: true })],
})`

/** A config that needs a variable its environment does not have, as one that reads its secrets. */
const config = (options: string) => `import * as sixbCore from ${CORE}
if (!process.env.TYPEGEN_TEST_URL) throw new Error("TYPEGEN_TEST_URL is not set")
export const sixb = sixbCore.createSixb({
  id: "typegen",
  projectRoot: import.meta.dir,
  storage: new sixbCore.InMemoryStorage(),
  lakeStorage: new sixbCore.InMemoryLakeStorage(),
  blobStorage: new sixbCore.InMemoryBlobStorage(),
  ${options}
})`

const projects: string[] = []

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sixb-typegen-"))
  projects.push(root)
  for (const [path, content] of Object.entries({ "ontology/note.ts": NOTE, ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

const typegen = (root: string, env: Record<string, string> = {}) =>
  runInProcess(() => {
    Object.assign(process.env, env)
    return runTypegen({ entry: join(root, "sixb.config.ts") })
  })

afterEach(async () => {
  for (const root of projects.splice(0)) await rm(root, { recursive: true, force: true })
})

describe("sixb typegen", () => {
  test("types the user attributes the config declares", async () => {
    const root = await project({
      "sixb.config.ts": config(`users: { attributes: { manager: sixbCore.ref.user() } },`),
    })

    const result = await typegen(root, { TYPEGEN_TEST_URL: "postgres://" })

    expect(result).toMatchObject({ exitCode: 0, stderr: "" })
    expect(result.output).toContain("Types generated · 1 object type · 1 user attribute")
    expect(await Bun.file(join(root, ".sixb/types/ontology.d.ts")).text()).toContain('"Note"')
    expect(await Bun.file(join(root, ".sixb/types/users.d.ts")).text()).toContain(
      '"manager": "userRef"'
    )
  })

  // A type check in CI often has no environment. Removal proof: always load the config.
  test("does not load a config that sets no users", async () => {
    const root = await project({
      "sixb.config.ts": config("// users: { attributes: {} },"),
    })

    const result = await typegen(root)

    expect(result.error).toBeUndefined()
    expect(result.output).toContain("Types generated · 1 object type")
    expect(result.output).not.toContain("user attribute")
  })

  // Removal proof: leave the types out when the config fails to load; the type check that follows
  // then passes on attributes nothing checks.
  test("fails when it cannot load the config that declares them", async () => {
    const root = await project({
      "sixb.config.ts": config(`users: { attributes: { level: "integer" } },`),
    })

    expect(String((await typegen(root)).error)).toContain("TYPEGEN_TEST_URL is not set")
  })

  test("names the variable sixb.env.ts requires", async () => {
    const root = await project({
      "sixb.config.ts": config(`users: { attributes: { level: "integer" } },`),
      "sixb.env.ts": `export default { vars: { TYPEGEN_TEST_URL: "required" } }`,
    })

    expect(String((await typegen(root)).error)).toContain(
      "Missing TYPEGEN_TEST_URL, which sixb.env.ts requires"
    )
  })
})

describe("configSetsUsers", () => {
  test.each([
    ["an option", "createSixb({ users: { attributes } })", true],
    ["a quoted option", 'createSixb({ "users": options })', true],
    ["an imported option", "createSixb({ id, users })", true],
    ["nothing", "createSixb({ id })", false],
    ["a comment", "createSixb({ id }) // users: later", false],
    ["another name", "createSixb({ auth: oidc({ bootstrapUsers: [] }) })", false],
    ["a sentence", 'createSixb({ id: "Invite users, then wait" })', false],
    ["an import", 'import { users } from "./members"\ncreateSixb({ id: users.id })', false],
    ["an import path", 'import { id } from "./users"\ncreateSixb({ id })', false],
  ])("reads %s", async (_, source, sets) => {
    const root = await project({ "sixb.config.ts": source })

    expect(await configSetsUsers(join(root, "sixb.config.ts"))).toBe(sets)
  })

  test("a project without a config sets none", async () => {
    expect(await configSetsUsers(join(await project({}), "sixb.config.ts"))).toBe(false)
  })
})
