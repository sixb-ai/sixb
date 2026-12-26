import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readBranchValues } from "../src/lib/branch-values"
import { errorRemediation } from "../src/lib/errors"

const projects: string[] = []

afterEach(async () => {
  await Promise.all(projects.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sixb-branch-values-"))
  projects.push(dir)
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text)
  return dir
}

/** A project whose source answers `read("prod")` with this expression. */
const withSource = (read: string, vars = "{}") => ({
  "sixb.env.ts": `
    const source = {
      names: async () => [],
      write: async () => {},
      read: async (env) => (env === "prod" ? ${read} : { A: "dev's" }),
    }
    export default { source, vars: ${vars} }
  `,
})

describe("a branch's values", () => {
  // Unset, not blank: `process.env.AGENT_MODEL ?? "a default"` reads what a deployed preview reads.
  // Red check: drop the declared names from `unset`. The branch's process inherits this one's
  // environment, and runs on `sixb dev`'s key without a word.
  test("are production's, without those its code declares and production lacks, which it names", async () => {
    const vars = `{ A: "required", STRIPE_KEY: "required", MAPS_KEY: "optional", MAIL_KEY: "prod" }`
    const dir = await project(withSource(`{ A: "1", B: "2" }`, vars))

    expect(await readBranchValues(dir)).toStrictEqual({
      values: {
        A: "1",
        B: "2",
        STRIPE_KEY: undefined,
        MAPS_KEY: undefined,
        MAIL_KEY: undefined,
      },
      absent: ["STRIPE_KEY", "MAIL_KEY"],
    })
  })

  // Red check: leave `localNames` out of `unset`, or a file out of `LOCAL_ENV_FILES`.
  test("leave out what only this computer's .env files set, but for Sixb's own settings", async () => {
    const dir = await project({
      ...withSource(`{ A: "production's" }`),
      ".env": "A=dev's\nSTRIPE_KEY=dev's\nSIXB_LOG=debug\nNODE_ENV=development\n",
      ".env.local": "MAPS_KEY=dev's\n",
      ".env.production": "MAIL_KEY=mine\n",
    })

    expect(await readBranchValues(dir)).toStrictEqual({
      values: {
        A: "production's",
        STRIPE_KEY: undefined,
        MAPS_KEY: undefined,
        MAIL_KEY: undefined,
      },
      absent: [],
    })
  })

  test.each([
    ["no sixb.env.ts", {}, "names none", "source: doppler("],
    [
      "no source",
      { "sixb.env.ts": "export default { vars: {} }" },
      "names none",
      "source: doppler(",
    ],
    [
      "a source that refuses the developer",
      withSource(`Promise.reject(new Error("Ada may not read prod."))`),
      "Could not read production's values: Ada may not read prod.",
      "access to `prod`",
    ],
  ])("say what to do with %s", async (_case, files, message, remediation) => {
    const error = await readBranchValues(await project(files)).catch((failure) => failure)

    expect(String(error)).toContain(message)
    expect(errorRemediation(error)).toContain(remediation)
  })
})
