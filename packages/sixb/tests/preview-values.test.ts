import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { errorRemediation } from "../src/lib/errors"
import { readPreviewValues } from "../src/lib/preview-values"

const projects: string[] = []

afterEach(async () => {
  await Promise.all(projects.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sixb-preview-values-"))
  projects.push(dir)
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
  return dir
}

/** A project whose source answers `read` with this expression, and has `prod` values to leak. */
const withSource = (read: string, vars = "{}") => ({
  "sixb.env.ts": `
    const source = {
      names: async () => [],
      write: async () => {},
      read: async (env) => (env === "preview" ? ${read} : { A: "production's" }),
    }
    export default { source, vars: ${vars} }
  `,
})

describe("a branch's values", () => {
  // Red check: read `prod` instead: the branch runs with production's secrets.
  test("are the source's preview environment", async () => {
    const dir = await project({
      ...withSource(`{ A: "preview's" }`),
      ".env.preview": "A=left behind\n",
    })

    expect(await readPreviewValues(dir)).toEqual({ values: { A: "preview's" }, absent: [] })
  })

  test("are .env.preview's in a project without a source, whatever .env holds", async () => {
    const files = { ".env.preview": "A=preview's\n", ".env": "A=dev's\n" }
    const expected = { values: { A: "preview's" }, absent: [] }

    expect(await readPreviewValues(await project(files))).toEqual(expected)
    expect(
      await readPreviewValues(
        await project({ ...files, "sixb.env.ts": "export default { vars: {} }" })
      )
    ).toEqual(expected)
  })

  // Unset, not blank: `process.env.AGENT_MODEL ?? "a default"` reads what a deployed preview reads.
  // Red check: drop `unset` from what it returns. The branch's process inherits this one's
  // environment, and runs on `sixb dev`'s key without a word.
  test("leave out a declared variable they lack, and name the ones a branch needs", async () => {
    const vars = `{ A: "required", STRIPE_KEY: "required", MAPS_KEY: "optional", MAIL_KEY: "prod" }`
    const dir = await project(withSource(`{ A: "1" }`, vars))

    expect(await readPreviewValues(dir)).toStrictEqual({
      values: { A: "1", STRIPE_KEY: undefined, MAPS_KEY: undefined, MAIL_KEY: undefined },
      absent: ["STRIPE_KEY", "MAIL_KEY"],
    })
  })

  // Red check: leave `...local` out of `unset`, or a file out of `LOCAL_ENV_FILES`.
  test("leave out, and name, what only this computer's .env files set", async () => {
    const dir = await project({
      ".env.preview": "A=1\n",
      ".env": "A=dev's\nSTRIPE_KEY=dev's\nSIXB_LOG=debug\nNODE_ENV=development\n",
      ".env.local": "MAPS_KEY=dev's\n",
      ".env.production": "MAIL_KEY=production's\n",
    })

    const { values, absent } = await readPreviewValues(dir)
    expect(values).toStrictEqual({
      A: "1",
      STRIPE_KEY: undefined,
      MAPS_KEY: undefined,
      MAIL_KEY: undefined,
    })
    expect([...absent].sort()).toEqual(["MAIL_KEY", "MAPS_KEY", "STRIPE_KEY"])
  })

  test.each([
    ["no source and no file", { ".env": "A=dev's\n" }, "none yet"],
    ["an empty environment", withSource("{}"), "none yet"],
    [
      "a source that refuses",
      withSource(`Promise.reject(new Error("no config named preview"))`),
      "no config named preview",
    ],
  ])("say what to create with %s", async (_case, files, message) => {
    const error = await readPreviewValues(await project(files)).catch((failure) => failure)

    expect(String(error)).toContain(message)
    expect(errorRemediation(error)).toContain(".env.preview")
  })
})
