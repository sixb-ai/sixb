import { describe, expect, test } from "bun:test"
import type { HostedBranchRecord, HostedBranchStorage } from "../storage/branches"

export interface BranchStorageContractSuiteOptions<
  TStorage extends HostedBranchStorage = HostedBranchStorage,
> {
  /** Returns an isolated provider capability for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "branch-contract"
const createdAt = new Date("2026-11-24T12:00:00.000Z")

/** Provider-neutral persistence contract for the rows of hosted branches. */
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
          data: { takenAt: new Date("2026-11-24T12:01:00.000Z") },
          refreshRequestedAt: new Date("2026-11-24T12:02:00.000Z"),
          port: 20_000,
          remoteCommit: "b".repeat(40),
          remoteError: "git ls-remote failed: could not read Username",
          remoteBranch: "feature/b",
          followsDefaultBranch: true,
          attachment: {
            id: "att_1",
            secretHash: "s".repeat(64),
            userId: "usr_ada",
            machine: "ada-laptop",
            attachedAt: new Date("2026-11-24T12:03:00.000Z"),
            expiresAt: new Date("2026-11-24T12:04:00.000Z"),
            // Guard check: drop `revokedAt` from `parseAttachment` (`storage/branches/record.ts`):
            // a revoked lease reads back as one that holds.
            revokedAt: new Date("2026-11-24T12:03:30.000Z"),
          },
          // Guard check: drop a code from `NOTICES` in `storage/branches/record.ts`: its notice
          // is then lost on the way back.
          notices: [{ code: "machine-ended", message: "Its sandbox reached its time limit." }],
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

    // Two people attaching at once both read the branch free: one lease only may come of it.
    test("lets one of two writes over the same revision through, and keeps the other out", async () => {
      await withStorage(async (storage) => {
        await storage.create(branch("feature/invoices"))
        const at = new Date("2026-11-24T12:10:00.000Z")
        const ref = { projectId, name: "feature/invoices", revision: 1, at }
        const attachment = (id: string) => ({
          id,
          secretHash: id.repeat(32),
          userId: `usr_${id}`,
          machine: `${id}-laptop`,
          attachedAt: at,
          expiresAt: new Date(at.getTime() + 60_000),
          revokedAt: null,
        })

        const written = await Promise.all([
          storage.update(ref, { attachment: attachment("aa") }),
          storage.update(ref, { attachment: attachment("bb") }),
        ])
        const winners = written.filter((row) => row !== null)

        expect(winners).toHaveLength(1)
        expect((await storage.get(ref))?.attachment).toEqual(winners[0]?.attachment ?? null)

        // A lease that ends is written away whole.
        expect(
          (await storage.update({ ...ref, revision: 2 }, { attachment: null }))?.attachment
        ).toBeNull()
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
  })
}

function branch(name: string): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: name.replace(/[^a-z0-9]+/g, "-"),
    wanted: "running",
    state: "stopped",
    createdBy: "usr_ada",
    key: "k".repeat(43),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    data: null,
    refreshRequestedAt: null,
    remoteCommit: null,
    remoteError: null,
    remoteBranch: null,
    followsDefaultBranch: false,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt,
    openedAt: createdAt,
    lastSeenAt: createdAt,
  }
}
