/**
 * A branch's runtime as `sixb dev` starts one: `SIXB_BRANCH` set before core loads. Builds the
 * project's host twice: straight on production's providers, then with createSixb(), which opens
 * them on the branch. Prints what each attempt gave, every call production's providers took, and
 * where an object written on the branch went.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSixb, defineObjectType, prop, SixbHost } from "../../src"
import { InMemoryBlobStorage } from "../../src/blob-storage"
import { branchRuntimeOf } from "../../src/branches"
import { InMemoryLakeStorage } from "../../src/lake-storage"
import { InMemoryStorage } from "../../src/storage"
import { createTestSixb } from "../../src/testing"
import { branchable } from "../helpers/branchable"
import { createTestRuntimeDeps } from "../test-runtime-deps"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { primary: true, required: true })],
})

/** Every call `provider` takes, however deep, by its path: what production's providers answered. */
const calls: string[] = []
function recorded<T extends object>(provider: T, path: string): T {
  return new Proxy(provider, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target)
      const at = `${path}.${String(key)}`
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          calls.push(at)
          return value.apply(target, args)
        }
      }
      return value !== null && typeof value === "object" ? recorded(value, at) : value
    },
  })
}

const production = new InMemoryStorage()
const onBranch = new InMemoryStorage()
const providers = () => ({
  storage: branchable(recorded(production, "storage"), onBranch),
  lakeStorage: branchable(
    recorded(new InMemoryLakeStorage(), "lakeStorage"),
    new InMemoryLakeStorage()
  ),
  blobStorage: branchable(
    recorded(new InMemoryBlobStorage(), "blobStorage"),
    new InMemoryBlobStorage()
  ),
})
const { broker, queues } = createTestRuntimeDeps()

const outcome = async (build: () => unknown) => {
  try {
    await build()
    return "built"
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const direct = await outcome(
  () => new SixbHost({ id: "opening", ontology: [Invoice], broker, queues, ...providers() })
)

const projectRoot = await mkdtemp(join(tmpdir(), "sixb-branch-opening-"))
try {
  const project = { id: "opening", projectRoot, ontologies: [Invoice], broker, queues }
  const host = await createSixb({ ...project, ...providers() })
  await createTestSixb(host)
    .objects(Invoice)
    .upsert({ properties: { id: "inv-1" } })

  const missing = await outcome(() =>
    createSixb({
      ...project,
      ...providers(),
      storage: new Proxy(new InMemoryStorage(), {
        get: (target, key, receiver) =>
          key === "branches"
            ? {
                open: async () => {
                  throw new Error("no such schema")
                },
                list: async () => [],
              }
            : Reflect.get(target, key, receiver),
      }),
    })
  )
  const unbranchable = await outcome(() =>
    createSixb({ ...project, ...providers(), lakeStorage: new InMemoryLakeStorage() })
  )

  const count = async (storage: InMemoryStorage) =>
    (
      await storage.objects.listByPrimaryIdPage({
        projectId: "opening",
        objectTypeId: "Invoice",
        limit: 10,
      })
    ).objects.length

  console.log(
    JSON.stringify({
      direct,
      missing,
      unbranchable,
      branch: host.branch,
      strategy: host.auth.getStrategy()?.id ?? null,
      runtime: branchRuntimeOf(host),
      onBranch: await count(onBranch),
      production: await count(production),
      calls,
    })
  )
} finally {
  await rm(projectRoot, { recursive: true, force: true })
}
