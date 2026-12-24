import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { loadSixbFromEntry } from "../src/lib/loadSixb"

const CORE = resolve(import.meta.dir, "../../core/src/index.ts")

const directories: string[] = []

afterEach(async () => {
  delete process.env.SIXB_BRANCH
  delete process.env.SIXB_BRANCH_COPY

  while (directories.length > 0) {
    await rm(directories.pop()!, { recursive: true, force: true })
  }
})

interface Branch {
  readonly name: string
  readonly copy: string
}

/** A project whose config builds a host off any branch, or hands back one that says `branch`. */
async function projectEntry(branch: Branch | null = null): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sixb-load-branch-"))
  directories.push(directory)

  const entry = join(directory, "sixb.config.ts")
  await writeFile(
    entry,
    `import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from ${JSON.stringify(CORE)}

export const sixb = new SixbHost({
  id: "load-branch",
  ontology: [],
  broker: new InMemoryBroker(),
  storage: new InMemoryStorage(),
  lakeStorage: new InMemoryLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
})
${branch ? `Object.defineProperty(sixb, "branch", { value: ${JSON.stringify(branch)} })` : ""}
`
  )
  return entry
}

describe("loading a project", () => {
  test("starts a host that runs where the command was started", async () => {
    const host = await loadSixbFromEntry(await projectEntry())

    expect(host.branch).toBeNull()
  })

  // Guard check: return the imported host without `assertHostBranch` in `loadSixbFromEntry`
  // (`lib/loadSixb.ts`). This process loaded core before the variable was set, so its host runs
  // off the branch, as one a project built around the variables would.
  test("refuses a host that does not run as the branch the command was started for", async () => {
    const entry = await projectEntry()
    process.env.SIXB_BRANCH = "feature/invoices"
    process.env.SIXB_BRANCH_COPY = "feature/invoices@1a2b3c4d"

    const error = await loadSixbFromEntry(entry).catch((caught: unknown) => caught)

    expect(String(error)).toContain(
      `This command was started on branch "feature/invoices" (copy "feature/invoices@1a2b3c4d"), but the project's host runs off any branch.`
    )
  })

  // Guard check: drop the refusal in `loadSixbFromEntry` (`lib/loadSixb.ts`): the project starts
  // on production's data, where someone meant a branch's.
  test("refuses a copy of a branch it is not told", async () => {
    const entry = await projectEntry()
    process.env.SIXB_BRANCH_COPY = "feature/invoices@1a2b3c4d"

    const error = await loadSixbFromEntry(entry).catch((caught: unknown) => caught)

    expect(String(error)).toContain("SIXB_BRANCH names none")
  })

  // Two runtimes of one branch hold two copies: on the wrong one, a person's run writes into the
  // preview, or into someone else's. Guard check: compare the names alone in `assertHostBranch`
  // (`lib/loadSixb.ts`): the host starts.
  test("refuses a host on another copy of the same branch", async () => {
    const mine = { name: "feature/invoices", copy: "feature/invoices@1a2b3c4d" }
    const previews = { name: "feature/invoices", copy: "feature/invoices@5e6f7a8b" }
    process.env.SIXB_BRANCH = mine.name
    process.env.SIXB_BRANCH_COPY = mine.copy

    const host = await loadSixbFromEntry(await projectEntry(mine))
    const error = await loadSixbFromEntry(await projectEntry(previews)).catch(
      (caught: unknown) => caught
    )

    expect(host.branch).toEqual(mine)
    expect(String(error)).toContain(
      `This command was started on branch "feature/invoices" (copy "feature/invoices@1a2b3c4d"), but the project's host runs on branch "feature/invoices" (copy "feature/invoices@5e6f7a8b").`
    )
  })
})
