import { describe, expect, test } from "bun:test"
import type {
  HostedBranchCopyHolder,
  HostedBranchCopyRecord,
  HostedBranchRecord,
  HostedBranchStorage,
} from "../storage/branches"

export interface BranchStorageContractSuiteOptions<
  TStorage extends HostedBranchStorage = HostedBranchStorage,
> {
  /** Returns an isolated provider capability for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "branch-contract"
const createdAt = new Date("2026-11-24T12:00:00.000Z")

/** Provider-neutral persistence contract for the rows of hosted branches and of their copies. */
export function runHostedBranchStorageContractSuite<TStorage extends HostedBranchStorage>(
  label: string,
  options: BranchStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (run: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await run(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("adds a branch once, at revision 1", async () => {
      await withStorage(async (storage) => {
        const first = await storage.create(branch("feature/invoices"))
        const again = await storage.create({ ...branch("feature/invoices"), port: 20_000 })

        expect(first).toEqual({
          created: true,
          branch: { ...branch("feature/invoices"), updatedAt: createdAt, revision: 1 },
        })
        expect(again).toEqual({ created: false, branch: first.branch })
      })
    })

    test("keeps every field as written, by project and in name order", async () => {
      await withStorage(async (storage) => {
        const full: Omit<HostedBranchRecord, "updatedAt" | "revision"> = {
          ...branch("feature/b"),
          wanted: "deleted",
          state: "failed",
          sandbox: "sixb-branch-b",
          url: "http://127.0.0.1:4000",
          generation: 3,
          commit: "a".repeat(40),
          error: { message: "The project failed to start.", file: "ontology/invoice.ts" },
          port: 20_000,
          remoteCommit: "b".repeat(40),
          remoteError: "git ls-remote failed: could not read Username",
          // Guard check: drop a code from `NOTICES` in `storage/branches/record.ts`: its notice
          // is then lost on the way back.
          notices: [{ code: "machine-ended", message: "Its sandbox reached its time limit." }],
          deployment: {
            commit: "9f2c1ab",
            deployedAt: new Date("2026-11-24T12:04:00.000Z"),
            deployedBy: { type: "serviceAccount", id: "svc_ci" },
          },
          owner: "branch-worker-1",
          leaseExpiresAt: new Date("2026-11-24T12:05:00.000Z"),
        }
        await storage.create(full)
        await storage.create(branch("feature/a"))
        await storage.create({ ...branch("feature/a"), projectId: "other" })

        expect(await storage.get({ projectId, name: "feature/b" })).toEqual({
          ...full,
          updatedAt: createdAt,
          revision: 1,
        })
        expect((await storage.list({ projectId })).map((row) => row.name)).toEqual([
          "feature/a",
          "feature/b",
        ])
        expect(await storage.get({ projectId, name: "missing" })).toBeNull()
      })
    })

    test("writes over the revision it read, and refuses a stale one", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))
        const at = new Date("2026-11-24T12:10:00.000Z")
        const ref = { projectId, name: "feature/invoices" }

        const claimed = await storage.update(
          { ...ref, revision: 1, at },
          { owner: "worker-a", leaseExpiresAt: at }
        )
        const stale = await storage.update({ ...ref, revision: 1, at }, { owner: "worker-b" })
        const forced = await storage.update({ ...ref, at }, { lastSeenAt: at })

        expect(claimed).toMatchObject({ owner: "worker-a", revision: 2, updatedAt: at })
        expect(stale).toBeNull()
        expect(forced).toMatchObject({ owner: "worker-a", lastSeenAt: at, revision: 3 })
        expect(await storage.update({ projectId, name: "missing", at }, {})).toBeNull()
      })
    })

    test("finds a branch by its namespace, in its project only", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))
        await storage.create(branch("feature/payroll"))
        await storage.create({ ...branch("feature/invoices"), projectId: "other" })

        const found = await storage.getByNamespace({ projectId, namespace: "feature-invoices" })
        expect(found?.name).toBe("feature/invoices")
        expect(found?.projectId).toBe(projectId)
        expect(await storage.getByNamespace({ projectId, namespace: "feature" })).toBeNull()
      })
    })

    test("removes a row", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))

        expect(await storage.delete({ projectId, name: "feature/invoices" })).toBe(true)
        expect(await storage.delete({ projectId, name: "feature/invoices" })).toBe(false)
        expect(await storage.get({ projectId, name: "feature/invoices" })).toBeNull()
      })
    })

    test("keeps every field of a copy as written, by project, branch and name", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/a"))
        await storage.create(branch("feature/b"))
        await storage.create({ ...branch("feature/a"), projectId: "other" })

        const full: Omit<HostedBranchCopyRecord, "updatedAt" | "revision"> = {
          ...copy("feature/a", { kind: "agent", threadId: "thr:1" }),
          requestedBy: { type: "serviceAccount", id: "svc_ci" },
          wanted: "deleted",
          takenAt: new Date("2026-11-24T12:01:00.000Z"),
          attempt: { id: "att_1", startedAt: new Date("2026-11-24T12:02:00.000Z") },
          error: "The lake could not be copied.",
          runtime: {
            id: "run_1",
            userId: "usr_bo",
            machine: "bo-laptop",
            openedAt: new Date("2026-11-24T12:03:00.000Z"),
            lastSeenAt: new Date("2026-11-24T12:04:00.000Z"),
            // Guard check: drop `endedAt` from `parseRuntime` (`storage/branches/record.ts`): a
            // runtime production ended reads back as one that may go on.
            endedAt: new Date("2026-11-24T12:05:00.000Z"),
          },
          lastUsedAt: new Date("2026-11-24T12:06:00.000Z"),
        }
        const preview = copy("feature/a", { kind: "preview" })
        const elsewhere = copy("feature/b", { kind: "preview" })
        await storage.createCopy(preview)
        await storage.createCopy(full)
        await storage.createCopy(elsewhere)
        await storage.createCopy({ ...preview, projectId: "other" })

        expect(await storage.getCopy({ projectId, name: full.name })).toEqual({
          ...full,
          updatedAt: createdAt,
          revision: 1,
        })

        const names = (rows: readonly HostedBranchCopyRecord[]) => rows.map((row) => row.name)
        expect(names(await storage.listCopies({ projectId, branch: "feature/a" }))).toEqual([
          full.name,
          preview.name,
        ])
        expect(names(await storage.listCopies({ projectId }))).toEqual([
          full.name,
          preview.name,
          elsewhere.name,
        ])
      })
    })

    test("gives a holder one copy per branch", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))
        const ada = copy("feature/invoices", { kind: "person", userId: "usr_ada" })

        // Two asks at once: one makes it, the other gets it.
        const asked = await Promise.all([
          storage.createCopy(ada),
          storage.createCopy({ ...ada, name: "feature/invoices@other" }),
        ])
        const bo = await storage.createCopy(
          copy("feature/invoices", { kind: "person", userId: "usr_bo" })
        )

        expect(asked.map(({ created }) => created).sort()).toEqual([false, true])
        expect(asked[0].copy).toEqual(asked[1].copy)
        expect(bo.created).toBe(true)
        expect(await storage.listCopies({ projectId })).toHaveLength(2)
      })
    })

    test("lets one of two writes over a copy's revision through", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))
        const asked = copy("feature/invoices", { kind: "preview" })
        await storage.createCopy(asked)

        const at = new Date("2026-11-24T12:10:00.000Z")
        const ref = { projectId, name: asked.name, revision: 1, at }
        const attempt = (id: string) => ({ attempt: { id, startedAt: at } })

        const written = await Promise.all([
          storage.updateCopy(ref, attempt("one")),
          storage.updateCopy(ref, attempt("two")),
        ])
        const winners = written.filter((row) => row !== null)

        expect(winners).toHaveLength(1)
        expect(winners[0]).toMatchObject({ revision: 2, updatedAt: at })
        expect(await storage.getCopy(ref)).toEqual(winners[0] ?? null)

        // What a write takes away is gone, and one without a revision writes over what is there.
        const { revision: _revision, ...current } = ref
        expect(await storage.updateCopy(current, { attempt: null })).toMatchObject({
          attempt: null,
          revision: 3,
        })
      })
    })

    test("keeps a branch while it has copies", async () => {
      await withStorage(async (storage) => {
        const ref = { projectId, name: "feature/invoices" }
        await storage.create(branch(ref.name))
        const asked = copy(ref.name, { kind: "preview" })
        await storage.createCopy(asked)

        expect(await storage.delete(ref)).toBe(false)
        expect(await storage.deleteCopy({ projectId, name: asked.name, revision: 2 })).toBe(false)
        expect(await storage.deleteCopy({ projectId, name: asked.name, revision: 1 })).toBe(true)
        expect(await storage.getCopy({ projectId, name: asked.name })).toBeNull()
        expect(await storage.delete(ref)).toBe(true)

        const orphan = await storage.createCopy(asked).catch((error: unknown) => error)
        expect(orphan).toBeInstanceOf(Error)
        expect(await storage.listCopies({ projectId })).toEqual([])
      })
    })
  })
}

function branch(name: string): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: name.replace(/[^a-z0-9]+/g, "-"),
    wanted: "stopped",
    state: "stopped",
    createdBy: { type: "user", id: "usr_ada" },
    key: "k".repeat(43),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    remoteCommit: null,
    remoteError: null,
    notices: [],
    deployment: null,
    owner: null,
    leaseExpiresAt: null,
    createdAt,
    openedAt: createdAt,
    lastSeenAt: createdAt,
  }
}

function copy(
  branch: string,
  holder: HostedBranchCopyHolder
): Omit<HostedBranchCopyRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name: `${branch}@${holder.kind}${holder.kind === "person" ? holder.userId : ""}`,
    branch,
    holder,
    requestedBy: { type: "user", id: "usr_ada" },
    wanted: "kept",
    takenAt: null,
    login: null,
    attempt: null,
    error: null,
    runtime: null,
    createdAt,
    lastUsedAt: createdAt,
  }
}
