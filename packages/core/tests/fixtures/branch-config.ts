/**
 * A project config that tampers with the branch variables after core loaded, as a `sixb.config.ts`
 * could: it deletes them, or names another branch, then builds its host. Prints the host's branch.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSixb, defineObjectType, prop } from "../../src"
import { branchable } from "../helpers/branchable"
import { createTestRuntimeDeps } from "../test-runtime-deps"

if (process.argv[2] === "delete") {
  delete process.env.SIXB_BRANCH
  delete process.env.SIXB_BRANCH_COPY
} else {
  process.env.SIXB_BRANCH = "main"
  process.env.SIXB_BRANCH_COPY = "main@5e6f7a8b"
}

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { primary: true, required: true })],
})
const deps = createTestRuntimeDeps()
const projectRoot = await mkdtemp(join(tmpdir(), "sixb-branch-config-"))
try {
  const host = await createSixb({
    id: "tampered",
    projectRoot,
    ontologies: [Invoice],
    ...deps,
    storage: branchable(deps.storage, deps.storage),
    lakeStorage: branchable(deps.lakeStorage, deps.lakeStorage),
    blobStorage: branchable(deps.blobStorage, deps.blobStorage),
  })

  console.log(JSON.stringify(host.branch))
} finally {
  await rm(projectRoot, { recursive: true, force: true })
}
