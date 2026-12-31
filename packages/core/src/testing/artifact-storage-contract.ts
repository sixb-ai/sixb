import { describe, expect, test } from "bun:test"
import {
  ARTIFACT_COMMENT_LIMITS,
  ARTIFACT_RESTORE_POINTS,
  ARTIFACT_STATE_LIMITS,
} from "../artifacts/limits"
import type { Principal } from "../auth"
import type { FileRef } from "../blob-storage"
import type { AgentStorage } from "../storage/agents"
import {
  type ArtifactAccessPrincipal,
  type ArtifactCommentAuthor,
  type ArtifactFrameGrantRecord,
  type ArtifactStorage,
  ArtifactStorageError,
  type ArtifactStorageErrorCode,
  type ArtifactVersionInput,
  type CreateArtifactCommentInput,
  type CreateArtifactInput,
  type PublishArtifactVersionInput,
} from "../storage/artifacts"
import type { Storage } from "../storage/types"

export interface ArtifactStorageContractStorage extends Pick<Storage, "transaction"> {
  readonly artifacts: ArtifactStorage
  /** Who owns a thread and takes part in it, for the threads listed to one reader. */
  readonly agents: AgentStorage
}

export interface ArtifactStorageContractSuiteOptions<
  TStorage extends ArtifactStorageContractStorage = ArtifactStorageContractStorage,
> {
  /** Returns a fresh, empty storage bundle for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly teardown?: (storage: TStorage) => void | Promise<void>
}

const projectId = "artifact-contract"
const otherProjectId = "artifact-contract-other"
const owner: Principal = { type: "user", id: "usr_owner" }
const otherOwner: Principal = { type: "user", id: "usr_other" }
const agentRun = { threadId: "thr_1", runId: "run_1" }
const t0 = new Date("2026-10-17T10:00:00.000Z")
const minute = 60 * 1000

/** Provider-neutral persistence contract for artifacts and their versions. */
export function runArtifactStorageContractSuite<TStorage extends ArtifactStorageContractStorage>(
  label: string,
  options: ArtifactStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (
    run: (artifacts: ArtifactStorage, storage: TStorage) => Promise<void>
  ): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await run(storage.artifacts, storage)
    } finally {
      await options.teardown?.(storage)
    }
  }

  describe(label, () => {
    test("creates an artifact with its first version, open, and reads both back", async () => {
      await withStorage(async (artifacts) => {
        const created = await artifacts.create(createInput())

        expect(created.artifact).toEqual({
          projectId,
          id: "art_report",
          kind: "document",
          title: "Q3 report",
          owner,
          latestVersion: 1,
          revision: 1,
          createdAt: t0,
          updatedAt: t0,
        })
        expect(created.version).toEqual({
          projectId,
          artifactId: "art_report",
          version: 1,
          revision: 1,
          ...versionInput(),
          createdAt: t0,
        })
        expect(created.version).not.toHaveProperty("frozenAt")
        expect(await artifacts.get({ projectId, id: "art_report" })).toEqual(created.artifact)
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 })
        ).toEqual(created.version)
      })
    })

    test("rejects a second artifact with the same id in the same project", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())

        await expectArtifactError(artifacts.create(createInput()), "artifact_exists")
        await artifacts.create(createInput({ projectId: otherProjectId }))
      })
    })

    // Regression proof: append a version on every write in a provider's `publish`; the second
    // write is then version 2.
    test("replaces the open version's content in place, one revision at a time", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const second = await artifacts.publish(
          publishInput({ title: "Q3 report, revised", author: otherOwner, updatedAt: at(1) })
        )
        const third = await artifacts.publish(publishInput({ origin: undefined, updatedAt: at(2) }))

        expect(second.version).toMatchObject({
          version: 1,
          revision: 2,
          title: "Q3 report, revised",
          author: otherOwner,
          createdAt: t0,
          updatedAt: at(1),
        })
        expect(third.artifact).toMatchObject({
          latestVersion: 1,
          revision: 3,
          title: "Q3 report",
          createdAt: t0,
          updatedAt: at(2),
        })
        // The last write's author and origin are the version's: it had none.
        expect(third.version).toMatchObject({ version: 1, revision: 3, author: owner })
        expect(third.version).not.toHaveProperty("origin")
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 })
        ).toEqual(third.version)
        expect((await artifacts.listVersions({ projectId, artifactId: "art_report" })).total).toBe(
          1
        )
      })
    })

    // Regression proof: write in place whatever the latest version is in a provider's `publish`;
    // the frozen version then changes.
    test("freezes the latest version, and the next write opens the next one", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const frozen = await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          baseRevision: 1,
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        expect(frozen.artifact).toMatchObject({ latestVersion: 1, revision: 2, updatedAt: at(1) })
        // Who froze it is kept beside who wrote it.
        expect(frozen.version).toMatchObject({
          version: 1,
          revision: 2,
          author: owner,
          frozenAt: at(1),
          frozenBy: otherOwner,
        })

        // A write made before the freeze is told who created the version since.
        // Reproduce by leaving `frozenBy` out of a provider's `assertBase`.
        const moved = await artifacts
          .publish({ ...publishInput({ updatedAt: at(2) }), baseRevision: 1 })
          .catch((error: unknown) => error)
        expect(moved).toMatchObject({
          code: "artifact_moved",
          latest: { version: 1, revision: 2, author: owner, frozenBy: otherOwner },
        })
        expect((moved as Error).message).toContain("which user 'usr_other' created")

        // Freezing a frozen version changes nothing, from any base.
        expect(
          await artifacts.freeze({
            projectId,
            artifactId: "art_report",
            baseRevision: 1,
            frozenAt: at(2),
            frozenBy: otherOwner,
          })
        ).toEqual(frozen)

        const opened = await artifacts.publish(publishInput({ title: "Draft", updatedAt: at(3) }))
        expect(opened.version).toMatchObject({
          version: 2,
          revision: 3,
          title: "Draft",
          createdAt: at(3),
          updatedAt: at(3),
        })
        expect(opened.version).not.toHaveProperty("frozenAt")
        expect(opened.version).not.toHaveProperty("frozenBy")
        expect(opened.artifact).toMatchObject({ latestVersion: 2, revision: 3, title: "Draft" })

        // The next write replaces version 2, and version 1 stays as it was frozen.
        const replaced = await artifacts.publish(publishInput({ title: "Final", updatedAt: at(4) }))
        expect(replaced.version).toMatchObject({ version: 2, revision: 4, title: "Final" })
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 })
        ).toEqual(frozen.version)

        await expectArtifactError(
          artifacts.freeze({
            projectId,
            artifactId: "art_missing",
            frozenAt: at(5),
            frozenBy: otherOwner,
          }),
          "artifact_not_found"
        )
      })
    })

    test("keeps the kind fixed and refuses writes to a missing artifact", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())

        await expectArtifactError(
          artifacts.publish({ ...publishInput(), kind: "slides" }),
          "artifact_kind_mismatch"
        )
        await expectArtifactError(
          artifacts.publish({ ...publishInput(), artifactId: "art_missing" }),
          "artifact_not_found"
        )
        await expectArtifactError(
          artifacts.publish({ ...publishInput(), projectId: otherProjectId }),
          "artifact_not_found"
        )
        expect((await artifacts.get({ projectId, id: "art_report" }))?.revision).toBe(1)
      })
    })

    test("writes from a base revision, and refuses one the artifact has moved past", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const edited = await artifacts.publish({
          ...publishInput({ author: otherOwner, origin: undefined, updatedAt: at(1) }),
          baseRevision: 1,
        })
        expect(edited.artifact.revision).toBe(2)

        // A second save from revision 1 would replace revision 2's changes unseen.
        const error = await artifacts
          .publish({ ...publishInput({ updatedAt: at(2) }), baseRevision: 1 })
          .then(
            () => null,
            (caught: unknown) => caught
          )
        expect(error).toBeInstanceOf(ArtifactStorageError)
        expect(error).toMatchObject({
          code: "artifact_moved",
          latest: { version: 1, revision: 2, author: otherOwner },
        })
        expect((await artifacts.get({ projectId, id: "art_report" }))?.revision).toBe(2)

        // A freeze moves it too: nobody freezes content they never saw.
        await expectArtifactError(
          artifacts.freeze({
            projectId,
            artifactId: "art_report",
            baseRevision: 1,
            frozenAt: at(2),
            frozenBy: otherOwner,
          }),
          "artifact_moved"
        )

        // Of two writes racing from one base, one is stored and the other finds it moved. This
        // fixes the outcome only: the in-memory and SQLite storages run each call whole under
        // their own lock, so the race cannot fail there. Postgres proves its row lock in
        // `storage/pg/tests/pg-artifact-storage.e2e.ts`.
        const raced = await Promise.allSettled([
          artifacts.publish({ ...publishInput({ updatedAt: at(3) }), baseRevision: 2 }),
          artifacts.publish({ ...publishInput({ updatedAt: at(4) }), baseRevision: 2 }),
        ])
        expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1)
        const refused = raced.find((result) => result.status === "rejected")
        expect(refused?.status === "rejected" && refused.reason).toMatchObject({
          code: "artifact_moved",
          latest: { revision: 3 },
        })
        // Without a base, a write is stored over whatever is latest.
        expect(
          (await artifacts.publish(publishInput({ updatedAt: at(5) }))).artifact.revision
        ).toBe(4)
      })
    })

    test("stores a version's files, outline, references, and origin exactly", async () => {
      await withStorage(async (artifacts) => {
        const version = versionInput({
          entry: "index.html",
          files: [
            { path: "index.html", file: fileRef("a", "text/html") },
            { path: "img/fleet one.jpg", file: fileRef("b", "image/jpeg") },
          ],
          outline: { kind: "slides", slides: [{ title: "Q3 review" }, {}] },
          references: [
            {
              address: "artifact:art_numbers#chart=revenue",
              as: "embed",
              at: "3",
              resolvedVersion: 2,
            },
            { address: "artifact:art_report#methodology", as: "link", at: "5", resolvedVersion: 1 },
          ],
          origin: undefined,
        })
        const created = await artifacts.create(createInput({ kind: "slides", version }))

        expect(created.version).not.toHaveProperty("origin")
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 })
        ).toEqual({
          projectId,
          artifactId: "art_report",
          version: 1,
          revision: 1,
          ...version,
          createdAt: t0,
        })
      })
    })

    test("keeps a page, and lists it as its kind", async () => {
      await withStorage(async (artifacts) => {
        const version = versionInput({
          entry: "index.html",
          files: [{ path: "index.html", file: fileRef("a", "text/html") }],
          outline: { kind: "page", title: "Fleet planner" },
        })
        await artifacts.create(createInput({ id: "art_planner", kind: "page", version }))
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_planner", version: 1 })
        ).toMatchObject({ outline: { kind: "page", title: "Fleet planner" } })
        const pages = await artifacts.list({ projectId, kind: "page", limit: 10 })
        expect(pages.artifacts.map((artifact) => artifact.id)).toEqual(["art_planner"])
      })
    })

    // Removal proof: drop 'video' from a provider's kind CHECK and the video is refused; drop
    // `scene` or `offset` from storedCommentAnchor and the comment comes back without its instant.
    test("keeps a video, lists it as its kind, and the instant and scene its comments are about", async () => {
      await withStorage(async (artifacts) => {
        const outline = {
          kind: "video",
          width: 1920,
          height: 1080,
          fps: 30,
          durationMs: 7000,
          scenes: [
            {
              id: "intro",
              label: "Opening",
              startMs: 0,
              durationMs: 2000,
              renderKey: "a".repeat(64),
            },
            { id: "demo", startMs: 2000, durationMs: 5000, renderKey: "b".repeat(64) },
          ],
        } as const
        const version = versionInput({
          entry: "index.html",
          files: [
            { path: "index.html", file: fileRef("a", "text/html") },
            { path: "media/clip.mp4", file: fileRef("b", "video/mp4") },
          ],
          outline,
        })
        await artifacts.create(createInput({ id: "art_film", kind: "video", version }))

        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_film", version: 1 })
        ).toMatchObject({ outline })
        const videos = await artifacts.list({ projectId, kind: "video", limit: 10 })
        expect(videos.artifacts.map((artifact) => artifact.id)).toEqual(["art_film"])

        const anchor = {
          scene: "demo",
          offset: 500,
          point: { x: 0.5, y: 0.25 },
          revision: 1,
        }
        const comment = await artifacts.createComment({
          projectId,
          artifactId: "art_film",
          id: "cmt_film",
          anchor,
          body: "Hold this shot",
          author: otherOwner,
          createdAt: at(1),
        })
        expect(comment.anchor).toEqual(anchor)
        expect(
          (await artifacts.listComments({ projectId, id: "art_film" })).map((each) => each.anchor)
        ).toEqual([anchor])
      })
    })

    test("lists the latest versions that refer to an artifact, at any version, file, or part", async () => {
      await withStorage(async (artifacts) => {
        const refer = (address: string) => ({
          address,
          as: "embed" as const,
          at: "",
          resolvedVersion: 1,
        })
        const create = (id: string, addresses: string[], project = projectId) =>
          artifacts.create(
            createInput({
              projectId: project,
              id,
              version: versionInput({ references: addresses.map(refer) }),
            })
          )
        await create("art_numbers", [])
        await create("art_whole", ["artifact:art_numbers"])
        await create("art_pinned", ["artifact:art_numbers@1/figures/a.svg"])
        await create("art_chart", ["artifact:art_numbers#chart=revenue"])
        // A longer id that starts with the same letters is another artifact.
        await create("art_longer", ["artifact:art_numbersx#chart=revenue"])
        await create("art_elsewhere", ["artifact:art_numbers"], otherProjectId)
        // Only the latest version counts: this one dropped its reference, frozen before.
        await create("art_dropped", ["artifact:art_numbers#Summary"])
        await artifacts.freeze({
          projectId,
          artifactId: "art_dropped",
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        await artifacts.publish(publishInput({ updatedAt: at(2) }, "art_dropped"))
        // And this one dropped it from its open version.
        await create("art_rewritten", ["artifact:art_numbers"])
        await artifacts.publish(publishInput({ updatedAt: at(2) }, "art_rewritten"))

        const referencing = await artifacts.listReferencingVersions({
          projectId,
          artifactId: "art_numbers",
        })
        // In artifact id order, whatever order they were published in. To see this fail, drop the
        // sort in `InMemoryArtifactStorage.listReferencingVersions`.
        expect(referencing.map((version) => version.artifactId)).toEqual([
          "art_chart",
          "art_pinned",
          "art_whole",
        ])
        expect(
          referencing.find((version) => version.artifactId === "art_chart")?.references
        ).toEqual([refer("artifact:art_numbers#chart=revenue")])
      })
    })

    test("stores frame grants by token hash, expires them in batches, and drops them with the artifact", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const grant = (seed: string, expiresInMinutes: number) =>
          frameGrant(seed, { expiresAt: at(expiresInMinutes) })
        await artifacts.createFrameGrant(grant("a", 60))
        await artifacts.createFrameGrant({ ...grant("b", 5), restorePoint: 12 })
        await artifacts.createFrameGrant(grant("c", 10))

        expect(await artifacts.findFrameGrant({ projectId, tokenHash: "a".repeat(64) })).toEqual(
          grant("a", 60)
        )
        expect(
          await artifacts.findFrameGrant({ projectId, tokenHash: "b".repeat(64) })
        ).toMatchObject({ version: 1, restorePoint: 12 })
        expect(
          await artifacts.findFrameGrant({ projectId: otherProjectId, tokenHash: "a".repeat(64) })
        ).toBeNull()
        await expectArtifactError(
          artifacts.createFrameGrant({ ...grant("d", 60), artifactId: "art_missing" }),
          "artifact_not_found"
        )

        // Expired before minute 30: b and c, one at a time.
        const expiredBefore = at(30)
        expect(
          await artifacts.deleteExpiredFrameGrants({ projectId, expiredBefore, limit: 1 })
        ).toBe(1)
        expect(
          await artifacts.deleteExpiredFrameGrants({ projectId, expiredBefore, limit: 10 })
        ).toBe(1)
        expect(await artifacts.findFrameGrant({ projectId, tokenHash: "b".repeat(64) })).toBeNull()
        expect(
          await artifacts.findFrameGrant({ projectId, tokenHash: "a".repeat(64) })
        ).not.toBeNull()

        await artifacts.delete({ projectId, id: "art_report" })
        expect(await artifacts.findFrameGrant({ projectId, tokenHash: "a".repeat(64) })).toBeNull()
      })
    })

    test("lists the latest of each artifact, most recently updated first", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_a" }))
        await artifacts.create(
          createInput({ id: "art_b", version: versionInput({ updatedAt: at(1) }) })
        )
        await artifacts.create(
          createInput({ id: "art_c", version: versionInput({ updatedAt: at(2) }) })
        )
        await artifacts.publish(publishInput({ updatedAt: at(3) }, "art_a"))
        // A freeze is a change too.
        await artifacts.freeze({
          projectId,
          artifactId: "art_b",
          frozenAt: at(4),
          frozenBy: otherOwner,
        })

        const all = await artifacts.list({ projectId })
        expect(all.artifacts.map((artifact) => artifact.id)).toEqual(["art_b", "art_a", "art_c"])
        expect(all).toMatchObject({ total: 3, hasMore: false })

        const page = await artifacts.list({ projectId, limit: 2, offset: 1 })
        expect(page.artifacts.map((artifact) => artifact.id)).toEqual(["art_a", "art_c"])
        expect(page).toMatchObject({ total: 3, hasMore: false })
        expect((await artifacts.list({ projectId, limit: 1 })).hasMore).toBe(true)
      })
    })

    test("lists one kind, counting only that kind", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_doc" }))
        await artifacts.create(createInput({ id: "art_deck_a", kind: "slides" }))
        await artifacts.create(
          createInput({
            id: "art_deck_b",
            kind: "slides",
            version: versionInput({ updatedAt: at(1) }),
          })
        )
        const decks = await artifacts.list({ projectId, kind: "slides", limit: 1 })
        expect(decks.artifacts.map((artifact) => artifact.id)).toEqual(["art_deck_b"])
        expect(decks).toMatchObject({ total: 2, hasMore: true })
        expect((await artifacts.list({ projectId, kind: "sheet" })).total).toBe(0)
      })
    })

    test("lists by owner, by the thread it is shared in, and only within the project", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_mine" }))
        await artifacts.create(
          createInput({
            id: "art_theirs",
            owner: otherOwner,
            version: versionInput({
              author: otherOwner,
              origin: { threadId: "thr_2", runId: "run_2" },
            }),
          })
        )
        await artifacts.create(
          createInput({ id: "art_api", version: versionInput({ origin: undefined }) })
        )
        await artifacts.publish(
          publishInput(
            { origin: { threadId: "thr_3", runId: "run_3" }, updatedAt: at(1) },
            "art_api"
          )
        )
        await artifacts.create(createInput({ projectId: otherProjectId, id: "art_elsewhere" }))

        const ids = async (input: Parameters<ArtifactStorage["list"]>[0]) =>
          (await artifacts.list(input)).artifacts.map((artifact) => artifact.id).sort()

        expect(await ids({ projectId, owner })).toEqual(["art_api", "art_mine"])
        expect(await ids({ projectId, owner: otherOwner })).toEqual(["art_theirs"])
        expect(await ids({ projectId, threadId: "thr_1" })).toEqual(["art_mine"])
        expect(await ids({ projectId, threadId: "thr_3" })).toEqual(["art_api"])
        expect(await ids({ projectId, owner, threadId: "thr_2" })).toEqual([])
        expect(await ids({ projectId: otherProjectId })).toEqual(["art_elsewhere"])
      })
    })

    test("shares an artifact directly, once per principal, and lists whom in order", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_shared" }))
        await artifacts.create(createInput({ projectId: otherProjectId, id: "art_shared" }))
        const added = { addedBy: owner, addedAt: t0 }

        await artifacts.putAccess({
          projectId,
          artifactId: "art_shared",
          entries: [
            { principal: { type: "project" }, role: "viewer", ...added },
            { principal: { type: "user", id: "usr_bob" }, role: "viewer", ...added },
            { principal: { type: "group", id: "finance" }, role: "editor", ...added },
            { principal: { type: "user", id: "usr_ana" }, role: "viewer", ...added },
          ],
        })
        // Sharing with someone again replaces what they had.
        await artifacts.putAccess({
          projectId,
          artifactId: "art_shared",
          entries: [
            {
              principal: { type: "user", id: "usr_bob" },
              role: "editor",
              addedBy: otherOwner,
              addedAt: at(1),
            },
          ],
        })

        expect(await artifacts.listAccess({ projectId, id: "art_shared" })).toEqual([
          { principal: { type: "user", id: "usr_ana" }, role: "viewer", ...added },
          {
            principal: { type: "user", id: "usr_bob" },
            role: "editor",
            addedBy: otherOwner,
            addedAt: at(1),
          },
          { principal: { type: "group", id: "finance" }, role: "editor", ...added },
          { principal: { type: "project" }, role: "viewer", ...added },
        ])
        expect(await artifacts.listAccess({ projectId: otherProjectId, id: "art_shared" })).toEqual(
          []
        )

        const unshare = (principal: ArtifactAccessPrincipal) =>
          artifacts.deleteAccess({ projectId, artifactId: "art_shared", principal })
        expect(await unshare({ type: "user", id: "usr_ana" })).toBe(true)
        expect(await unshare({ type: "user", id: "usr_ana" })).toBe(false)
        expect(await unshare({ type: "project" })).toBe(true)
        expect(
          (await artifacts.listAccess({ projectId, id: "art_shared" })).map(
            (entry) => entry.principal
          )
        ).toEqual([
          { type: "user", id: "usr_bob" },
          { type: "group", id: "finance" },
        ])

        await expectArtifactError(
          artifacts.putAccess({ projectId, artifactId: "art_missing", entries: [] }),
          "artifact_not_found"
        )
        expect(await artifacts.listAccess({ projectId, id: "art_missing" })).toEqual([])
      })
    })

    // Regression proof: drop the access rows from a provider's delete (the in-memory map, a SQL
    // provider's cascade); the artifact created again under the same id is then still shared.
    test("forgets whom an artifact was shared with when it is deleted or copied", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_shared" }))
        await artifacts.putAccess({
          projectId,
          artifactId: "art_shared",
          entries: [
            { principal: { type: "project" }, role: "viewer", addedBy: owner, addedAt: t0 },
          ],
        })
        await artifacts.copy({
          projectId,
          sourceId: "art_shared",
          id: "art_copy",
          owner: otherOwner,
          threadId: "thr_fork",
        })
        expect(await artifacts.listAccess({ projectId, id: "art_copy" })).toEqual([])

        expect(await artifacts.delete({ projectId, id: "art_shared" })).toBe(true)
        await artifacts.create(createInput({ id: "art_shared" }))
        expect(await artifacts.listAccess({ projectId, id: "art_shared" })).toEqual([])
      })
    })

    test("lists someone else's artifacts shared with a user, their groups, or the project", async () => {
      await withStorage(async (artifacts) => {
        const bob: Principal = { type: "user", id: "usr_bob" }
        const theirs = (id: string) =>
          createInput({ id, owner: otherOwner, version: versionInput({ author: otherOwner }) })
        await artifacts.create(theirs("art_to_bob"))
        await artifacts.create(theirs("art_to_finance"))
        await artifacts.create(theirs("art_to_everyone"))
        await artifacts.create(theirs("art_to_ana"))
        await artifacts.create(theirs("art_private"))
        await artifacts.create(
          createInput({ id: "art_bobs", owner: bob, version: versionInput({ author: bob }) })
        )
        await artifacts.create(createInput({ projectId: otherProjectId, id: "art_elsewhere" }))

        const share = (
          artifactId: string,
          principal: ArtifactAccessPrincipal,
          inProject = projectId
        ) =>
          artifacts.putAccess({
            projectId: inProject,
            artifactId,
            entries: [{ principal, role: "viewer", addedBy: otherOwner, addedAt: t0 }],
          })
        await share("art_to_bob", { type: "user", id: "usr_bob" })
        await share("art_to_finance", { type: "group", id: "finance" })
        await share("art_to_everyone", { type: "project" })
        await share("art_to_ana", { type: "user", id: "usr_ana" })
        await share("art_to_ana", { type: "group", id: "legal" })
        // Bob's own artifact, shared with everyone, is his, not shared with him.
        await share("art_bobs", { type: "project" })
        await share("art_elsewhere", { type: "project" }, otherProjectId)

        const listed = await artifacts.list({
          projectId,
          sharedWith: { user: { type: "user", id: "usr_bob" }, groupIds: ["finance", "ops"] },
          kind: "document",
        })
        expect(listed.artifacts.map((artifact) => artifact.id).sort()).toEqual([
          "art_to_bob",
          "art_to_everyone",
          "art_to_finance",
        ])
        expect(listed.total).toBe(3)

        const withoutGroups = await artifacts.list({
          projectId,
          sharedWith: { user: { type: "user", id: "usr_bob" }, groupIds: [] },
          limit: 1,
        })
        expect(withoutGroups.artifacts).toHaveLength(1)
        expect(withoutGroups).toMatchObject({ hasMore: true, total: 2 })
      })
    })

    // Regression proof: drop `sharedIn` from the in-memory publish, or the link insert from a SQL
    // provider's; the revised artifact is then not shared in thr_2.
    test("shares an artifact in each thread a write came from, after the next write too", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_mine" }))
        await artifacts.publish(
          publishInput(
            { origin: { threadId: "thr_2", runId: "run_2" }, updatedAt: at(1) },
            "art_mine"
          )
        )
        await artifacts.publish(publishInput({ origin: undefined, updatedAt: at(2) }, "art_mine"))
        expect(await artifacts.listThreadIds({ projectId, id: "art_mine" })).toEqual([
          "thr_1",
          "thr_2",
        ])
        expect(
          (await artifacts.list({ projectId, threadId: "thr_2" })).artifacts.map(
            (artifact) => artifact.id
          )
        ).toEqual(["art_mine"])

        await artifacts.delete({ projectId, id: "art_mine" })
        expect(await artifacts.listThreadIds({ projectId, id: "art_mine" })).toEqual([])
        await artifacts.create(
          createInput({ id: "art_mine", version: versionInput({ origin: undefined }) })
        )
        expect(await artifacts.listThreadIds({ projectId, id: "art_mine" })).toEqual([])
      })
    })

    // Regression proof: take a restore point on every write of a turn in a provider's `publish`;
    // the turn then keeps three, the last two of its own content.
    test("keeps a restore point before a turn's first write to an artifact, once per turn", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ version: versionInput({ origin: undefined }) }))
        await artifacts.publish({
          ...publishInput({ title: "First", updatedAt: at(1) }),
          turnRunId: "run_1",
        })
        await artifacts.publish({
          ...publishInput({ title: "Second", updatedAt: at(2) }),
          turnRunId: "run_1",
        })
        // A sub-agent of the turn writes as the turn.
        await artifacts.publish({
          ...publishInput({
            title: "Third",
            origin: { threadId: "thr_1", runId: "run_child" },
            updatedAt: at(3),
          }),
          turnRunId: "run_1",
        })

        const points = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(points).toEqual([
          {
            projectId,
            artifactId: "art_report",
            revision: 1,
            version: 1,
            frozen: false,
            ...versionInput({ origin: undefined }),
            reason: "turn",
            turnRunId: "run_1",
            createdAt: at(1),
          },
        ])
        expect(
          await artifacts.getRestorePoint({ projectId, artifactId: "art_report", revision: 1 })
        ).toEqual(points[0] ?? null)
        expect(
          await artifacts.getRestorePoint({ projectId, artifactId: "art_report", revision: 2 })
        ).toBeNull()

        // A created artifact has nothing to go back to.
        await artifacts.publish(publishInput({ updatedAt: at(4) }))
        await artifacts.create({ ...createInput({ id: "art_new" }), turnRunId: "run_2" })
        expect(await artifacts.listRestorePoints({ projectId, id: "art_new" })).toEqual([])

        // Another turn keeps its own, of the frozen version it opens the next one past.
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(5),
          frozenBy: otherOwner,
        })
        await artifacts.publish({ ...publishInput({ updatedAt: at(6) }), turnRunId: "run_3" })
        const [newest] = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(newest).toMatchObject({
          revision: 6,
          version: 1,
          frozen: true,
          title: "Q3 report",
          turnRunId: "run_3",
        })

        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_1" })).toEqual([
          { artifactId: "art_report", created: false, revision: 4, writes: 3 },
        ])
        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_2" })).toEqual([
          { artifactId: "art_new", created: true, revision: 1, writes: 1 },
        ])
        expect(
          await artifacts.listTurnWrites({ projectId: otherProjectId, turnRunId: "run_1" })
        ).toEqual([])
      })
    })

    // Regression proof: return null for a write without a turn in `restorePointBeforeWrite`, or
    // drop its `frozenAt` check; what a person typed over is then lost, or a created version listed
    // twice.
    test("keeps a restore point before a stretch of edits, and none within it", async () => {
      await withStorage(async (artifacts) => {
        const edit = (minutes: number, overrides: Partial<ArtifactVersionInput> = {}) =>
          publishInput({ origin: undefined, updatedAt: at(minutes), ...overrides })
        const kept = async () =>
          (await artifacts.listRestorePoints({ projectId, id: "art_report" })).map((point) => [
            point.revision,
            point.reason,
          ])

        // The Agent wrote last: the first edit keeps what it wrote, the next ones nothing.
        await artifacts.create(createInput())
        await artifacts.publish(edit(1))
        await artifacts.publish(edit(2))
        await artifacts.publish(edit(31))
        expect(await kept()).toEqual([[1, "edit"]])
        const [point] = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(point).toMatchObject({ title: "Q3 report", createdAt: at(1) })
        expect(point).not.toHaveProperty("turnRunId")

        // Half an hour without a write, and the next edit starts another stretch.
        await artifacts.publish(edit(61))
        expect(await kept()).toEqual([
          [4, "edit"],
          [1, "edit"],
        ])

        // A write that is no edit keeps none, whenever it lands.
        await artifacts.publish({ ...edit(120), restorePoint: false })
        // Nor does one past a frozen version, which stays as it is.
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(121),
          frozenBy: owner,
        })
        await artifacts.publish(edit(200))
        expect(await kept()).toHaveLength(2)
      })
    })

    // Regression proof: drop `ARTIFACT_EDITS_STRETCH_MS` from `restorePointBeforeWrite`, and a day
    // of edits leaves only its start; return no `lastPointAt` from a provider, and each edit past
    // the first hour keeps one.
    test("keeps a restore point for each hour of a long stretch of edits", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ version: versionInput({ origin: undefined }) }))
        for (let minutes = 20; minutes <= 180; minutes += 20) {
          await artifacts.publish(publishInput({ origin: undefined, updatedAt: at(minutes) }))
        }

        const points = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(points.map((point) => point.createdAt)).toEqual([at(180), at(120), at(60)])
      })
    })

    // Regression proof: drop the author from `restorePointBeforeWrite`, and what the first person
    // saved is lost; drop `keepsDocument`, and two people who type together in a document fill its
    // history.
    test("keeps what someone else saved, for a kind saved whole", async () => {
      await withStorage(async (artifacts) => {
        const byTwo = async (kind: "document" | "page") => {
          const id = `art_${kind}`
          const write = (author: Principal, minutes: number) => ({
            ...publishInput({ origin: undefined, author, updatedAt: at(minutes) }, id),
            kind,
          })
          await artifacts.create(createInput({ id, kind, version: write(owner, 0).version }))
          await artifacts.publish(write(owner, 1))
          await artifacts.publish(write(otherOwner, 2))
          await artifacts.publish(write(otherOwner, 3))
          const points = await artifacts.listRestorePoints({ projectId, id })
          return points.map((point) => point.revision)
        }

        expect(await byTwo("page")).toEqual([2])
        expect(await byTwo("document")).toEqual([])
      })
    })

    // Regression proof: drop the prune after the insert in a provider's restore point; the
    // artifact then keeps one more.
    test(`keeps an artifact's last ${ARTIFACT_RESTORE_POINTS} restore points`, async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        for (let turn = 1; turn <= ARTIFACT_RESTORE_POINTS + 1; turn++) {
          await artifacts.publish({
            ...publishInput({ updatedAt: at(turn) }),
            turnRunId: `run_${turn}`,
          })
        }

        const points = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(points).toHaveLength(ARTIFACT_RESTORE_POINTS)
        expect(points[0]?.revision).toBe(ARTIFACT_RESTORE_POINTS + 1)
        expect(points.at(-1)?.revision).toBe(2)
      })
    })

    test("restores a restore point into the latest version, keeping what it replaces", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.publish({
          ...publishInput({ title: "Agent's", updatedAt: at(1) }),
          turnRunId: "run_1",
        })

        const restored = await artifacts.restoreTo({
          projectId,
          artifactId: "art_report",
          from: "r1",
          baseRevision: 2,
          author: otherOwner,
          restoredAt: at(2),
        })
        expect(restored.artifact).toMatchObject({
          latestVersion: 1,
          revision: 3,
          title: "Q3 report",
          updatedAt: at(2),
        })
        expect(restored.version).toMatchObject({
          version: 1,
          revision: 3,
          title: "Q3 report",
          author: otherOwner,
          updatedAt: at(2),
        })
        expect(restored.version).not.toHaveProperty("origin")

        // The restore can be undone: what it replaced is a restore point too.
        const [before] = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        expect(before).toMatchObject({
          revision: 2,
          title: "Agent's",
          reason: "restore",
          createdAt: at(2),
        })
        expect(before).not.toHaveProperty("turnRunId")

        // A frozen version stays: restoring opens the next one.
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(3),
          frozenBy: otherOwner,
        })
        const reopened = await artifacts.restoreTo({
          projectId,
          artifactId: "art_report",
          from: "r2",
          author: owner,
          restoredAt: at(4),
        })
        expect(reopened.version).toMatchObject({ version: 2, revision: 5, title: "Agent's" })
        expect(
          (await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 }))
            ?.frozenAt
        ).toEqual(at(3))

        // A created version is restored as a restore point is, and stays as it was.
        const fromVersion = await artifacts.restoreTo({
          projectId,
          artifactId: "art_report",
          from: 1,
          baseRevision: 5,
          author: otherOwner,
          restoredAt: at(5),
        })
        expect(fromVersion.version).toMatchObject({
          version: 2,
          revision: 6,
          title: "Q3 report",
          author: otherOwner,
        })
        expect(fromVersion.version.frozenAt).toBeUndefined()
        expect(
          await artifacts.getRestorePoint({ projectId, artifactId: "art_report", revision: 5 })
        ).toMatchObject({ title: "Agent's", version: 2, reason: "restore" })
        await expectArtifactError(
          artifacts.restoreTo({
            projectId,
            artifactId: "art_report",
            from: 9,
            author: owner,
            restoredAt: at(6),
          }),
          "artifact_not_found"
        )

        await expectArtifactError(
          artifacts.restoreTo({
            projectId,
            artifactId: "art_report",
            from: "r9",
            author: owner,
            restoredAt: at(5),
          }),
          "restore_point_not_found"
        )
        await expectArtifactError(
          artifacts.restoreTo({
            projectId,
            artifactId: "art_report",
            from: "r1",
            baseRevision: 4,
            author: owner,
            restoredAt: at(5),
          }),
          "artifact_moved"
        )
        await expectArtifactError(
          artifacts.restoreTo({
            projectId,
            artifactId: "art_missing",
            from: "r1",
            author: owner,
            restoredAt: at(5),
          }),
          "artifact_not_found"
        )
      })
    })

    // Regression proof: skip the revision check in a provider's `undoTurnWrites`; the person's
    // edit to art_edited is then lost.
    test("undoes a retried turn's writes to what nobody changed since", async () => {
      await withStorage(async (artifacts) => {
        const turn = { threadId: "thr_turn", runId: "run_turn" }
        const write = (artifactId: string, overrides: Partial<ArtifactVersionInput> = {}) =>
          artifacts.publish({
            ...publishInput(
              { title: "Turn's", origin: turn, updatedAt: at(1), ...overrides },
              artifactId
            ),
            turnRunId: "run_turn",
          })

        // Replaced in place: back to what it held, by whoever wrote it.
        await artifacts.create(
          createInput({ id: "art_open", version: versionInput({ author: otherOwner }) })
        )
        await write("art_open")
        await write("art_open", { title: "Turn's again", updatedAt: at(2) })

        // Opened past a frozen version: the version it opened goes.
        await artifacts.create(createInput({ id: "art_frozen" }))
        await artifacts.freeze({
          projectId,
          artifactId: "art_frozen",
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        await write("art_frozen")

        // Changed since by someone else: it keeps the change.
        await artifacts.create(createInput({ id: "art_edited" }))
        await write("art_edited")
        await artifacts.publish(
          publishInput({ title: "Person's", origin: undefined, updatedAt: at(3) }, "art_edited")
        )

        // Created by the turn: it goes, with its frame grants, unless changed since.
        await artifacts.create({
          ...createInput({ id: "art_created", version: versionInput({ origin: turn }) }),
          turnRunId: "run_turn",
        })
        await artifacts.createFrameGrant(frameGrant("a", { artifactId: "art_created" }))
        await artifacts.create({
          ...createInput({ id: "art_kept", version: versionInput({ origin: turn }) }),
          turnRunId: "run_turn",
        })
        await artifacts.freeze({
          projectId,
          artifactId: "art_kept",
          frozenAt: at(3),
          frozenBy: otherOwner,
        })

        expect(
          await artifacts.undoTurnWrites({ projectId: otherProjectId, turnRunId: "run_turn" })
        ).toEqual({ restored: [], deleted: [] })
        const undone = await artifacts.undoTurnWrites({ projectId, turnRunId: "run_turn" })

        expect(undone.deleted).toEqual(["art_created"])
        expect(undone.restored.map(({ artifact }) => artifact.id).sort()).toEqual([
          "art_frozen",
          "art_open",
        ])

        const open = await artifacts.getVersion({ projectId, artifactId: "art_open", version: 1 })
        expect(open).toMatchObject({
          title: "Q3 report",
          author: otherOwner,
          origin: agentRun,
          revision: 4,
          updatedAt: t0,
          createdAt: t0,
        })
        expect(await artifacts.get({ projectId, id: "art_open" })).toMatchObject({
          title: "Q3 report",
          latestVersion: 1,
          revision: 4,
          updatedAt: t0,
        })
        expect(undone.restored.find(({ artifact }) => artifact.id === "art_open")?.version).toEqual(
          open ?? undefined
        )

        expect(await artifacts.get({ projectId, id: "art_frozen" })).toMatchObject({
          latestVersion: 1,
          revision: 4,
          updatedAt: at(1),
        })
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_frozen", version: 2 })
        ).toBeNull()
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_frozen", version: 1 })
        ).toMatchObject({ revision: 4, frozenAt: at(1) })
        // A version number is never reused: an address that named version 2 never lands on other content.
        expect(
          (await artifacts.publish(publishInput({ updatedAt: at(4) }, "art_frozen"))).version
            .version
        ).toBe(3)

        expect(await artifacts.get({ projectId, id: "art_edited" })).toMatchObject({
          title: "Person's",
          revision: 3,
        })
        expect(await artifacts.get({ projectId, id: "art_created" })).toBeNull()
        expect(await artifacts.findFrameGrant({ projectId, tokenHash: "a".repeat(64) })).toBeNull()
        expect(await artifacts.get({ projectId, id: "art_kept" })).not.toBeNull()

        // Undone to it, the turn's restore point is gone; one it was not undone to stays.
        expect(await artifacts.listRestorePoints({ projectId, id: "art_open" })).toEqual([])
        expect(
          (await artifacts.listRestorePoints({ projectId, id: "art_edited" })).map((point) => [
            point.reason,
            point.turnRunId,
          ])
        ).toEqual([
          ["edit", undefined],
          ["turn", "run_turn"],
        ])
        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_turn" })).toEqual([])
        // A second retry finds nothing left to undo.
        expect(await artifacts.undoTurnWrites({ projectId, turnRunId: "run_turn" })).toEqual({
          restored: [],
          deleted: [],
        })
      })
    })

    // Regression proof: compare the artifact's revision with the turn's last write alone, as
    // providers once did; the version created between the turn's writes is rewritten, and the
    // person's save between them is lost with no restore point of it.
    test("keeps what anyone changed between two of a turn's writes", async () => {
      await withStorage(async (artifacts) => {
        const write = (artifactId: string, updatedAt: Date) =>
          artifacts.publish({
            ...publishInput(
              { title: "Turn's", origin: { threadId: "thr_turn", runId: "run_turn" }, updatedAt },
              artifactId
            ),
            turnRunId: "run_turn",
          })

        // Someone created version 1 between the turn's writes: the second opened version 2.
        await artifacts.create(createInput({ id: "art_created_between" }))
        await write("art_created_between", at(1))
        await artifacts.freeze({
          projectId,
          artifactId: "art_created_between",
          frozenAt: at(2),
          frozenBy: otherOwner,
        })
        await write("art_created_between", at(3))

        // Someone saved between them, and the turn wrote again on top.
        await artifacts.create(createInput({ id: "art_saved_between" }))
        await write("art_saved_between", at(1))
        await artifacts.publish(
          publishInput(
            { title: "Person's", origin: undefined, updatedAt: at(2) },
            "art_saved_between"
          )
        )
        await write("art_saved_between", at(3))

        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_turn" })).toEqual([
          { artifactId: "art_created_between", created: false, revision: 4, writes: 2 },
          { artifactId: "art_saved_between", created: false, revision: 4, writes: 2 },
        ])
        expect(await artifacts.undoTurnWrites({ projectId, turnRunId: "run_turn" })).toEqual({
          restored: [],
          deleted: [],
        })

        // Version 1 stays as its creator created it, and version 2 stays open.
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_created_between", version: 1 })
        ).toMatchObject({ title: "Turn's", frozenAt: at(2), frozenBy: otherOwner })
        expect(await artifacts.get({ projectId, id: "art_created_between" })).toMatchObject({
          latestVersion: 2,
          revision: 4,
        })
        // The turn's write on top of the save stays, and the turn's restore point with it.
        expect(await artifacts.get({ projectId, id: "art_saved_between" })).toMatchObject({
          title: "Turn's",
          revision: 4,
        })
        expect(
          (await artifacts.listRestorePoints({ projectId, id: "art_saved_between" })).map(
            (point) => [point.reason, point.turnRunId]
          )
        ).toEqual([
          ["edit", undefined],
          ["turn", "run_turn"],
        ])
      })
    })

    // Regression proofs: keep every link in a provider's `undoTurnWrites`, and thr_5 keeps sharing
    // art_undone with nothing from it left; drop every link the turn made, and art_mine, kept
    // because someone wrote it since, vanishes from thr_2, which made it.
    test("unshares an undone artifact from the threads only a retried turn shared it in", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput({ id: "art_mine" }))
        await artifacts.publish({
          ...publishInput(
            { origin: { threadId: "thr_2", runId: "run_2" }, updatedAt: at(1) },
            "art_mine"
          ),
          turnRunId: "run_2",
        })
        await artifacts.publish({
          ...publishInput(
            { origin: { threadId: "thr_3", runId: "run_3" }, updatedAt: at(2) },
            "art_mine"
          ),
          turnRunId: "run_3",
        })
        await artifacts.publish({
          ...publishInput(
            { origin: { threadId: "thr_3", runId: "run_4" }, updatedAt: at(3) },
            "art_mine"
          ),
          turnRunId: "run_4",
        })

        // Changed since, the artifact keeps the link the retried turn made: it stays in the
        // conversation that made it.
        await artifacts.undoTurnWrites({ projectId, turnRunId: "run_2" })
        expect(await artifacts.listThreadIds({ projectId, id: "art_mine" })).toEqual([
          "thr_1",
          "thr_2",
          "thr_3",
        ])

        // Undone, it would leave the threads the turn shared it in; this one made no link.
        await artifacts.undoTurnWrites({ projectId, turnRunId: "run_4" })
        expect(await artifacts.listThreadIds({ projectId, id: "art_mine" })).toEqual([
          "thr_1",
          "thr_2",
          "thr_3",
        ])

        // Undone, an artifact the turn alone shared in thr_5 leaves it.
        await artifacts.create(
          createInput({ id: "art_undone", version: versionInput({ origin: undefined }) })
        )
        await artifacts.publish({
          ...publishInput(
            { origin: { threadId: "thr_5", runId: "run_5" }, updatedAt: at(4) },
            "art_undone"
          ),
          turnRunId: "run_5",
        })
        expect(await artifacts.listThreadIds({ projectId, id: "art_undone" })).toEqual(["thr_5"])
        await artifacts.undoTurnWrites({ projectId, turnRunId: "run_5" })
        expect(await artifacts.listThreadIds({ projectId, id: "art_undone" })).toEqual([])
        expect((await artifacts.list({ projectId, threadId: "thr_5" })).total).toBe(0)
      })
    })

    // Regression proof: drop the reader's condition from a provider's listThreadIds; the other
    // owner's conversation is then listed to the owner too.
    test("lists to a reader only the conversations they own or take part in", async () => {
      await withStorage(async (artifacts, storage) => {
        // Shared in thr_1 by its creation, then in thr_2 and thr_3.
        await artifacts.create(createInput({ id: "art_mine" }))
        for (const threadId of ["thr_2", "thr_3"]) {
          await artifacts.publish(
            publishInput({ origin: { threadId, runId: `run_${threadId}` } }, "art_mine")
          )
        }

        // thr_1 is the owner's; thr_2 and thr_3 the other's, who added the owner to thr_2.
        for (const [id, ownerPrincipal] of [
          ["thr_1", owner],
          ["thr_2", otherOwner],
          ["thr_3", otherOwner],
        ] as const) {
          await storage.agents.threads.create({ projectId, id, ownerPrincipal })
        }
        await storage.agents.threads.addParticipants({
          projectId,
          threadId: "thr_2",
          principals: [{ type: "user", id: owner.id }],
          addedBy: otherOwner,
          maxParticipants: 10,
        })

        const listed = (reader?: Principal) =>
          artifacts.listThreadIds({ projectId, id: "art_mine", ...(reader ? { reader } : {}) })
        expect(await listed()).toEqual(["thr_1", "thr_2", "thr_3"])
        expect(await listed(owner)).toEqual(["thr_1", "thr_2"])
        expect(await listed(otherOwner)).toEqual(["thr_2", "thr_3"])
        expect(await listed({ type: "user", id: "usr_nobody" })).toEqual([])
      })
    })

    test("gives a copied version the outline the copy asks for, and the source keeps its own", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        await artifacts.publish(publishInput({ title: "Second", updatedAt: at(2) }))
        const renamed = { kind: "document" as const, headings: [] }
        const seen: string[] = []

        await artifacts.copy({
          projectId,
          sourceId: "art_report",
          id: "art_copy",
          owner: otherOwner,
          threadId: "thr_fork",
          // Asked of each version as the copy holds it: under the copy's id.
          outlineOf: (version) => {
            seen.push(`${version.artifactId}@${version.version}`)
            return version.version === 2 ? renamed : undefined
          },
        })

        expect(seen.sort()).toEqual(["art_copy@1", "art_copy@2"])
        const outline = async (artifactId: string, version: number) =>
          (await artifacts.getVersion({ projectId, artifactId, version }))?.outline
        expect(await outline("art_copy", 2)).toEqual(renamed)
        expect(await outline("art_copy", 1)).toEqual(versionInput().outline)
        expect(await outline("art_report", 2)).toEqual(versionInput().outline)
      })
    })

    // Regression proof: copy only the latest version in a provider's `copy`; the copy then has no
    // version 1, and its next version is 2.
    test("copies an artifact with every version under its number, shared in one thread", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        await artifacts.publish(
          publishInput({ title: "Second", author: otherOwner, updatedAt: at(2) })
        )
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(3),
          frozenBy: otherOwner,
        })
        // Version 3 was a retried turn's: the copy numbers its next version 4, as the source does.
        await artifacts.publish({
          ...publishInput({
            title: "Retried",
            origin: { threadId: "thr_1", runId: "run_9" },
            updatedAt: at(4),
          }),
          turnRunId: "run_9",
        })
        await artifacts.undoTurnWrites({ projectId, turnRunId: "run_9" })
        await artifacts.publish(
          publishInput({ title: "Third", origin: undefined, updatedAt: at(5) })
        )

        const source = await artifacts.get({ projectId, id: "art_report" })
        const copy = await artifacts.copy({
          projectId,
          sourceId: "art_report",
          id: "art_copy",
          owner: otherOwner,
          threadId: "thr_fork",
          copiedAt: at(6),
        })
        expect(copy).toEqual({
          projectId,
          id: "art_copy",
          kind: "document",
          title: "Third",
          owner: otherOwner,
          latestVersion: 4,
          revision: source?.revision ?? 0,
          createdAt: t0,
          updatedAt: at(5),
        })

        const { versions } = await artifacts.listVersions({ projectId, artifactId: "art_copy" })
        expect(
          versions.map(({ version, title, author, frozenAt }) => ({
            version,
            title,
            author,
            frozenAt,
          }))
        ).toEqual([
          { version: 4, title: "Third", author: owner, frozenAt: undefined },
          { version: 2, title: "Second", author: otherOwner, frozenAt: at(3) },
          { version: 1, title: "Q3 report", author: owner, frozenAt: at(1) },
        ])
        // Without an origin, a retry of the source's turns never takes the copy's versions.
        expect(versions.every((version) => version.origin === undefined)).toBe(true)
        const latest = await artifacts.getVersion({
          projectId,
          artifactId: "art_report",
          version: 4,
        })
        expect(versions[0]?.files).toEqual(latest?.files ?? [])
        expect(versions[0]?.revision).toBe(latest?.revision ?? 0)
        // Restore points stay with the source.
        expect(await artifacts.listRestorePoints({ projectId, id: "art_copy" })).toEqual([])

        expect(await artifacts.listThreadIds({ projectId, id: "art_copy" })).toEqual(["thr_fork"])
        expect(await artifacts.listThreadIds({ projectId, id: "art_report" })).toEqual(["thr_1"])

        // A turn in the fork revises the copy, and a retry of it keeps the copy shared there.
        await artifacts.freeze({
          projectId,
          artifactId: "art_copy",
          frozenAt: at(7),
          frozenBy: otherOwner,
        })
        const revised = await artifacts.publish({
          ...publishInput({ origin: { threadId: "thr_fork", runId: "run_fork" } }, "art_copy"),
          turnRunId: "run_fork",
        })
        expect(revised.version.version).toBe(5)
        await artifacts.undoTurnWrites({ projectId, turnRunId: "run_fork" })
        expect(await artifacts.listThreadIds({ projectId, id: "art_copy" })).toEqual(["thr_fork"])

        await expectArtifactError(
          artifacts.copy({
            projectId,
            sourceId: "art_report",
            id: "art_copy",
            owner,
            threadId: "thr_fork",
          }),
          "artifact_exists"
        )
        await expectArtifactError(
          artifacts.copy({
            projectId,
            sourceId: "art_nope",
            id: "art_x",
            owner,
            threadId: "thr_x",
          }),
          "artifact_not_found"
        )
        expect(await artifacts.get({ projectId, id: "art_x" })).toBeNull()
      })
    })

    // Regression proof: in a provider's write of the latest content, store the document without
    // its revision, or move the revision without one; a document left behind then reads as the
    // content's, and its readers miss what the write changed.
    test("keeps the document each content write stores at its revision, and leaves one behind without", async () => {
      await withStorage(async (artifacts) => {
        const first = fileRef("1", "application/octet-stream")
        const second = fileRef("2", "application/octet-stream")
        const restored = fileRef("3", "application/octet-stream")
        const undone = fileRef("4", "application/octet-stream")
        const get = async (id = "art_report") => artifacts.get({ projectId, id })

        const created = await artifacts.create({ ...createInput(), document: first })
        expect(created.artifact.document).toEqual({ file: first, revision: 1 })
        expect((await get())?.document).toEqual({ file: first, revision: 1 })

        // A freeze keeps the content, and the document holds it still; the next write opens a
        // version and replaces the document.
        const frozen = await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(1),
          frozenBy: owner,
        })
        expect(frozen.artifact.document).toEqual({ file: first, revision: 2 })
        const published = await artifacts.publish({
          ...publishInput({ updatedAt: at(2) }),
          turnRunId: "run_turn",
          document: second,
        })
        expect(published.artifact).toMatchObject({
          latestVersion: 2,
          revision: 3,
          document: { file: second, revision: 3 },
        })

        // A copy shares the document. A write without one leaves it behind, at the revision whose
        // content it holds, and a freeze does not bring it forward.
        await artifacts.copy({
          projectId,
          sourceId: "art_report",
          id: "art_copy",
          owner,
          threadId: "thr_fork",
        })
        expect((await get("art_copy"))?.document).toEqual({ file: second, revision: 3 })
        await artifacts.publish(publishInput({ updatedAt: at(3) }, "art_copy"))
        await artifacts.freeze({
          projectId,
          artifactId: "art_copy",
          frozenAt: at(4),
          frozenBy: owner,
        })
        expect(await get("art_copy")).toMatchObject({
          revision: 5,
          document: { file: second, revision: 3 },
        })

        // A restore and an undo store the document given for what they put back, or leave it.
        const [point] = await artifacts.listRestorePoints({ projectId, id: "art_report" })
        const back = await artifacts.restoreTo({
          projectId,
          artifactId: "art_report",
          from: `r${point?.revision ?? 0}`,
          author: owner,
          restoredAt: at(4),
          document: restored,
        })
        expect(back.artifact.document).toEqual({ file: restored, revision: back.artifact.revision })
        const again = await artifacts.restoreTo({
          projectId,
          artifactId: "art_report",
          from: `r${back.artifact.revision - 1}`,
          author: owner,
          restoredAt: at(5),
        })
        expect(again.artifact.document).toEqual({
          file: restored,
          revision: back.artifact.revision,
        })

        await artifacts.create(createInput({ id: "art_turn" }))
        await artifacts.publish({
          ...publishInput({ updatedAt: at(6) }, "art_turn"),
          turnRunId: "run_undo",
          document: second,
        })
        const result = await artifacts.undoTurnWrites({
          projectId,
          turnRunId: "run_undo",
          documents: { art_turn: undone },
        })
        expect(result.restored.map(({ artifact }) => artifact.document)).toEqual([
          { file: undone, revision: 3 },
        ])
        expect((await get("art_turn"))?.document).toEqual({ file: undone, revision: 3 })
      })
    })

    // Regression proof: drop the `othersCommented` check from a provider's `undoTurnWrites`; the
    // retry deletes art_reviewed, and the other person's comment goes with it.
    test("keeps an artifact a retried turn created once anyone but its requester commented on it", async () => {
      await withStorage(async (artifacts) => {
        const turn = { threadId: "thr_turn", runId: "run_turn" }
        const created = (id: string) =>
          artifacts.create({
            ...createInput({ id, version: versionInput({ origin: turn }) }),
            turnRunId: "run_turn",
          })
        const comment = (
          artifactId: string,
          id: string,
          author: Principal,
          origin?: { readonly threadId: string; readonly runId: string }
        ) =>
          artifacts.createComment({
            projectId,
            artifactId,
            id,
            anchor: { revision: 1 },
            body: `Comment ${id}`,
            author,
            ...(origin ? { origin } : {}),
            createdAt: at(2),
          })

        // Commented by the requester, and by the turn for them: it goes all the same.
        await created("art_mine")
        await comment("art_mine", "cmt_own", owner)
        await comment("art_mine", "cmt_turn", owner, turn)

        // Commented by someone else: kept, with their comment.
        await created("art_reviewed")
        await comment("art_reviewed", "cmt_other", otherOwner)

        const undone = await artifacts.undoTurnWrites({
          projectId,
          turnRunId: "run_turn",
          requester: owner,
        })

        expect(undone).toEqual({ restored: [], deleted: ["art_mine"] })
        expect(await artifacts.get({ projectId, id: "art_mine" })).toBeNull()
        expect(
          (await artifacts.listComments({ projectId, id: "art_reviewed" })).map(({ id }) => id)
        ).toEqual(["cmt_other"])
      })
    })

    // Regression proofs: in a provider's `undoTurnWrites`, count the turn's writes alone, as
    // providers once did; art_plan then stays at turn A's content and art_draft at turn A's
    // version. Count every later turn's comment as someone else's in `othersCommented`, and
    // art_draft stays for turn B's comment. Keep turn B's records on art_plan once it is undone,
    // and its restore point is left over.
    test("undoes later turns with a turn, back to before the first, as an edit takes them back", async () => {
      await withStorage(async (artifacts) => {
        const turnA = { threadId: "thr_a", runId: "run_a" }
        const turnB = { threadId: "thr_b", runId: "run_b" }
        const write = (artifactId: string, turn: typeof turnA, updatedAt: Date) =>
          artifacts.publish({
            ...publishInput({ title: `Turn ${turn.runId}`, origin: turn, updatedAt }, artifactId),
            turnRunId: turn.runId,
          })

        // Both turns changed an artifact someone else made.
        await artifacts.create(createInput({ id: "art_plan" }))
        await write("art_plan", turnA, at(1))
        await write("art_plan", turnB, at(2))

        // Turn A created one, and turn B wrote it and commented on it for another participant.
        await artifacts.create({
          ...createInput({ id: "art_draft", version: versionInput({ origin: turnA }) }),
          turnRunId: "run_a",
        })
        await write("art_draft", turnB, at(2))
        await artifacts.createComment({
          projectId,
          artifactId: "art_draft",
          id: "cmt_turn_b",
          anchor: { revision: 2 },
          body: "Turn B's note",
          author: otherOwner,
          origin: turnB,
          createdAt: at(3),
        })

        const undone = await artifacts.undoTurnWrites({
          projectId,
          turnRunId: "run_a",
          laterTurnRunIds: ["run_b"],
          requester: owner,
        })

        expect(undone.deleted).toEqual(["art_draft"])
        expect(undone.restored.map(({ artifact }) => artifact.id)).toEqual(["art_plan"])
        expect(await artifacts.get({ projectId, id: "art_draft" })).toBeNull()
        expect(await artifacts.get({ projectId, id: "art_plan" })).toMatchObject({
          title: "Q3 report",
          revision: 4,
          updatedAt: t0,
        })

        // Turn B's records went with turn A's, and so did the threads they shared it in.
        expect(await artifacts.listRestorePoints({ projectId, id: "art_plan" })).toEqual([])
        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_b" })).toEqual([])
        expect(await artifacts.listThreadIds({ projectId, id: "art_plan" })).toEqual(["thr_1"])
        expect(await artifacts.undoTurnWrites({ projectId, turnRunId: "run_b" })).toEqual({
          restored: [],
          deleted: [],
        })
      })
    })

    // Regression proof: forget the later turns' records on an artifact kept in a provider's
    // `undoTurnWrites`; turn B's own undo then finds nothing, and its write stays.
    test("keeps what anyone wrote between turns undone together, and the later turn's own undo", async () => {
      await withStorage(async (artifacts) => {
        const write = (artifactId: string, runId: string, updatedAt: Date) =>
          artifacts.publish({
            ...publishInput(
              { title: `Turn ${runId}`, origin: { threadId: "thr_turn", runId }, updatedAt },
              artifactId
            ),
            turnRunId: runId,
          })
        const person = (artifactId: string) =>
          artifacts.publish(
            publishInput({ title: "Person's", origin: undefined, updatedAt: at(2) }, artifactId)
          )

        await artifacts.create(createInput({ id: "art_plan" }))
        await write("art_plan", "run_a", at(1))
        await person("art_plan")
        await write("art_plan", "run_b", at(3))

        await artifacts.create({
          ...createInput({
            id: "art_draft",
            version: versionInput({ origin: { threadId: "thr_turn", runId: "run_a" } }),
          }),
          turnRunId: "run_a",
        })
        await person("art_draft")
        await write("art_draft", "run_b", at(3))

        expect(
          await artifacts.undoTurnWrites({
            projectId,
            turnRunId: "run_a",
            laterTurnRunIds: ["run_b"],
          })
        ).toEqual({ restored: [], deleted: [] })
        expect(await artifacts.get({ projectId, id: "art_plan" })).toMatchObject({
          title: "Turn run_b",
          revision: 4,
        })
        expect(await artifacts.get({ projectId, id: "art_draft" })).toMatchObject({
          title: "Turn run_b",
          revision: 3,
        })

        // Turn B alone is undone to what the person wrote.
        const undone = await artifacts.undoTurnWrites({ projectId, turnRunId: "run_b" })
        expect(undone.restored.map(({ artifact }) => artifact.id).sort()).toEqual([
          "art_draft",
          "art_plan",
        ])
        expect(await artifacts.get({ projectId, id: "art_plan" })).toMatchObject({
          title: "Person's",
          revision: 5,
        })
        expect(await artifacts.get({ projectId, id: "art_draft" })).toMatchObject({
          title: "Person's",
          revision: 4,
        })
      })
    })

    test("keeps comments and their replies, oldest first, and resolves and deletes them", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const comment = (id: string, overrides: Partial<CreateArtifactCommentInput> = {}) =>
          artifacts.createComment({
            projectId,
            artifactId: "art_report",
            id,
            anchor: {
              board: "welcome",
              element: "body>main:0>h1:0",
              label: "Welcome",
              point: { x: 0.25, y: 0.5 },
              revision: 1,
            },
            body: `Comment ${id}`,
            author: otherOwner,
            createdAt: at(1),
            ...overrides,
          })

        const first = await comment("cmt_b")
        expect(first).toEqual({
          projectId,
          artifactId: "art_report",
          id: "cmt_b",
          anchor: {
            board: "welcome",
            element: "body>main:0>h1:0",
            label: "Welcome",
            point: { x: 0.25, y: 0.5 },
            revision: 1,
          },
          body: "Comment cmt_b",
          author: otherOwner,
          createdAt: at(1),
        })
        // At the same time: as they were made. A reply takes its own anchor.
        await comment("cmt_a", { anchor: { revision: 2 } })
        await comment("cmt_reply", {
          parentId: "cmt_b",
          author: owner,
          origin: { threadId: "thr_1", runId: "run_1" },
          createdAt: at(2),
        })
        expect(
          (await artifacts.listComments({ projectId, id: "art_report" })).map((each) => [
            each.id,
            each.parentId,
            each.anchor,
          ])
        ).toEqual([
          ["cmt_b", undefined, first.anchor],
          ["cmt_a", undefined, { revision: 2 }],
          ["cmt_reply", "cmt_b", first.anchor],
        ])
        // The Agent's run that wrote a comment for its author is kept with it.
        expect(
          (await artifacts.getComment({ projectId, artifactId: "art_report", id: "cmt_reply" }))
            ?.origin
        ).toEqual({ threadId: "thr_1", runId: "run_1" })
        expect(first).not.toHaveProperty("origin")

        // Its words replaced: the rest of it stays, resolved or not.
        const edited = await artifacts.updateComment({
          projectId,
          artifactId: "art_report",
          id: "cmt_b",
          body: "Say it shorter",
          editedAt: at(3),
        })
        expect(edited).toEqual({ ...first, body: "Say it shorter", editedAt: at(3) })
        expect(
          await artifacts.getComment({ projectId, artifactId: "art_report", id: "cmt_b" })
        ).toEqual(edited)
        expect(
          await artifacts.updateComment({
            projectId,
            artifactId: "art_report",
            id: "cmt_missing",
            body: "Hm",
            editedAt: at(3),
          })
        ).toBeNull()

        // Resolved, then opened again.
        const resolved = await artifacts.resolveComment({
          projectId,
          artifactId: "art_report",
          id: "cmt_b",
          resolved: { at: at(3), by: owner },
        })
        expect(resolved).toMatchObject({ id: "cmt_b", resolvedAt: at(3), resolvedBy: owner })
        expect(
          await artifacts.getComment({ projectId, artifactId: "art_report", id: "cmt_b" })
        ).toEqual(resolved)
        const reopened = await artifacts.resolveComment({
          projectId,
          artifactId: "art_report",
          id: "cmt_b",
          resolved: null,
        })
        expect(reopened).toEqual(edited)
        expect(
          await artifacts.resolveComment({
            projectId,
            artifactId: "art_report",
            id: "cmt_missing",
            resolved: null,
          })
        ).toBeNull()

        // Deleted with its replies.
        expect(
          await artifacts.deleteComment({ projectId, artifactId: "art_report", id: "cmt_b" })
        ).toBe(true)
        expect(
          await artifacts.deleteComment({ projectId, artifactId: "art_report", id: "cmt_b" })
        ).toBe(false)
        expect(
          (await artifacts.listComments({ projectId, id: "art_report" })).map(({ id }) => id)
        ).toEqual(["cmt_a"])
      })
    })

    // Regression proof: let a provider take a reply to a reply; the thread then nests, which the
    // panel cannot show.
    // A thousand comments, one transaction each under the artifact's lock: about a second on
    // PostgreSQL, and several on a loaded machine, past the default 5 s.
    test("refuses a reply to no comment or to a reply, and a comment past the limit", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const comment = (id: string, parentId?: string) =>
          artifacts.createComment({
            projectId,
            artifactId: "art_report",
            id,
            ...(parentId ? { parentId } : {}),
            anchor: { revision: 1 },
            body: "Hm",
            author: owner,
            createdAt: at(1),
          })
        const code = (promise: Promise<unknown>) =>
          promise.then(
            () => null,
            (error: unknown) => (error instanceof ArtifactStorageError ? error.code : error)
          )

        expect(
          await code(
            artifacts.createComment({
              projectId,
              artifactId: "art_missing",
              id: "cmt_x",
              anchor: { revision: 1 },
              body: "Hm",
              author: owner,
              createdAt: at(1),
            })
          )
        ).toBe("artifact_not_found")
        await comment("cmt_0")
        await comment("cmt_reply", "cmt_0")
        expect(await code(comment("cmt_y", "cmt_missing"))).toBe("comment_not_found")
        expect(await code(comment("cmt_z", "cmt_reply"))).toBe("comment_not_found")

        for (let index = 2; index < ARTIFACT_COMMENT_LIMITS.maxComments; index += 1) {
          await comment(`cmt_${index}`)
        }
        expect(await code(comment("cmt_over"))).toBe("artifact_comments_full")
      })
    }, 30_000)

    // Regression proofs: drop the guests' count from a provider's createComment; the guest past
    // the cap is then stored. Drop `author_grant_id` from what it writes or reads; the guest comes
    // back without the link whose guests read their thread.
    test("keeps a guest's comment under the name they gave and the link they came through, up to what guests may write", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const guest = {
          type: "guest" as const,
          id: "shs_visitor",
          name: "Ava Martin",
          grantId: "shg_kickoff",
        }
        const comment = (id: string, author: ArtifactCommentAuthor) =>
          artifacts.createComment({
            projectId,
            artifactId: "art_report",
            id,
            anchor: { revision: 1 },
            body: "Hm",
            author,
            createdAt: at(1),
          })

        expect((await comment("cmt_guest_0", guest)).author).toEqual(guest)
        expect(
          await artifacts.getComment({ projectId, artifactId: "art_report", id: "cmt_guest_0" })
        ).toMatchObject({ author: guest })
        expect((await artifacts.listComments({ projectId, id: "art_report" }))[0]?.author).toEqual(
          guest
        )

        for (let index = 1; index < ARTIFACT_COMMENT_LIMITS.maxGuestComments; index += 1) {
          await comment(`cmt_guest_${index}`, { ...guest, id: `shs_visitor_${index % 3}` })
        }
        const refused = await comment("cmt_guest_over", guest).then(
          () => null,
          (error: unknown) => (error instanceof ArtifactStorageError ? error.code : error)
        )
        expect(refused).toBe("artifact_comments_full")

        // Members keep their room.
        expect((await comment("cmt_member", owner)).author).toEqual(owner)
        expect(await artifacts.listComments({ projectId, id: "art_report" })).toHaveLength(
          ARTIFACT_COMMENT_LIMITS.maxGuestComments + 1
        )
      })
    })

    test("deletes an artifact's comments with it, and copies none", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.createComment({
          projectId,
          artifactId: "art_report",
          id: "cmt_1",
          anchor: { revision: 1 },
          body: "Hm",
          author: owner,
          createdAt: at(1),
        })
        await artifacts.copy({
          projectId,
          sourceId: "art_report",
          id: "art_copy",
          owner,
          threadId: "thr_fork",
        })
        expect(await artifacts.listComments({ projectId, id: "art_copy" })).toEqual([])

        await artifacts.delete({ projectId, id: "art_report" })
        expect(await artifacts.listComments({ projectId, id: "art_report" })).toEqual([])
        expect(
          await artifacts.getComment({ projectId, artifactId: "art_report", id: "cmt_1" })
        ).toBeNull()
      })
    })

    test("lists versions newest first, a page at a time", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(1),
          frozenBy: otherOwner,
        })
        await artifacts.publish(publishInput({ updatedAt: at(2) }))
        await artifacts.freeze({
          projectId,
          artifactId: "art_report",
          frozenAt: at(3),
          frozenBy: otherOwner,
        })
        await artifacts.publish(publishInput({ updatedAt: at(4) }))

        const all = await artifacts.listVersions({ projectId, artifactId: "art_report" })
        expect(all.versions.map((version) => version.version)).toEqual([3, 2, 1])
        expect(all).toMatchObject({ total: 3, hasMore: false })

        const page = await artifacts.listVersions({
          projectId,
          artifactId: "art_report",
          limit: 1,
          offset: 1,
        })
        expect(page.versions.map((version) => version.version)).toEqual([2])
        expect(page).toMatchObject({ total: 3, hasMore: true })
        expect(await artifacts.listVersions({ projectId, artifactId: "art_missing" })).toEqual({
          versions: [],
          hasMore: false,
          total: 0,
        })
      })
    })

    test("deletes an artifact with every version and restore point", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        await artifacts.publish({ ...publishInput({ updatedAt: at(1) }), turnRunId: "run_1" })

        expect(await artifacts.delete({ projectId: otherProjectId, id: "art_report" })).toBe(false)
        expect(await artifacts.delete({ projectId, id: "art_report" })).toBe(true)
        expect(await artifacts.get({ projectId, id: "art_report" })).toBeNull()
        expect(
          await artifacts.getVersion({ projectId, artifactId: "art_report", version: 1 })
        ).toBeNull()
        expect(await artifacts.delete({ projectId, id: "art_report" })).toBe(false)

        // The id is free again, and numbering starts over for the new artifact.
        expect((await artifacts.create(createInput())).version.version).toBe(1)
        expect(await artifacts.listRestorePoints({ projectId, id: "art_report" })).toEqual([])
        expect(await artifacts.listTurnWrites({ projectId, turnRunId: "run_1" })).toEqual([])
      })
    })

    test("keeps a value for each reader under its key, replacing one there", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const mine = { projectId, artifactId: "art_report", principal: owner }
        const theirs = { ...mine, principal: otherOwner }
        await artifacts.setState({ ...mine, key: "rate", value: "412", updatedAt: at(1) })
        await artifacts.setState({
          ...mine,
          key: "filters",
          value: '{"region":"Lisboa ☀"}',
          updatedAt: at(1),
        })
        await artifacts.setState({ ...mine, key: "rate", value: "450", updatedAt: at(2) })
        await artifacts.setState({ ...theirs, key: "rate", value: "380", updatedAt: at(2) })

        expect(await artifacts.getState({ ...mine, key: "rate" })).toEqual({
          key: "rate",
          value: "450",
          sizeBytes: 3,
          updatedAt: at(2),
        })
        // Bytes as UTF-8: 21 characters, the sun three bytes of them.
        expect((await artifacts.getState({ ...mine, key: "filters" }))?.sizeBytes).toBe(23)
        expect((await artifacts.listState(mine)).map((entry) => entry.key)).toEqual([
          "filters",
          "rate",
        ])
        // Another reader keeps their own, and another project sees none.
        expect((await artifacts.getState({ ...theirs, key: "rate" }))?.value).toBe("380")
        expect(await artifacts.listState({ ...mine, projectId: otherProjectId })).toEqual([])
        expect(await artifacts.getState({ ...mine, key: "missing" })).toBeNull()

        expect(await artifacts.deleteState({ ...mine, key: "rate" })).toBe(true)
        expect(await artifacts.deleteState({ ...mine, key: "rate" })).toBe(false)
        expect(await artifacts.clearState(mine)).toBe(1)
        expect(await artifacts.listState(mine)).toEqual([])
        expect(await artifacts.listState(theirs)).toHaveLength(1)
        await expectArtifactError(
          artifacts.setState({
            ...mine,
            artifactId: "art_missing",
            key: "a",
            value: "1",
            updatedAt: at(3),
          }),
          "artifact_not_found"
        )
      })
    })

    test("refuses a value past the limits, counting a replaced value once", async () => {
      // Reproduce by dropping `checkArtifactStateWrite` from a provider's setState: the reader's
      // values grow past every limit.
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const mine = { projectId, artifactId: "art_report", principal: owner }
        const value = (bytes: number) => JSON.stringify("x".repeat(bytes - 2))
        const set = (key: string, bytes: number) =>
          artifacts.setState({ ...mine, key, value: value(bytes), updatedAt: at(1) })

        await expectArtifactError(
          set("big", ARTIFACT_STATE_LIMITS.maxValueBytes + 1),
          "artifact_state_full"
        )
        await set("big", ARTIFACT_STATE_LIMITS.maxValueBytes)
        // Sixteen values of 64 KB are 1 MB: a seventeenth is past the reader's bytes, but the
        // sixteenth replaced is not.
        for (let index = 1; index < 16; index++)
          await set(`big-${index}`, ARTIFACT_STATE_LIMITS.maxValueBytes)
        await expectArtifactError(set("one-more", 2), "artifact_state_full")
        await set("big-15", ARTIFACT_STATE_LIMITS.maxValueBytes)
        await artifacts.clearState(mine)

        for (let index = 0; index < ARTIFACT_STATE_LIMITS.maxKeys; index++)
          await set(`key-${index}`, 4)
        await expectArtifactError(set("key-extra", 4), "artifact_state_full")
        await set("key-0", 8)
        // Another reader's limits are their own.
        await artifacts.setState({
          ...mine,
          principal: otherOwner,
          key: "key-extra",
          value: "1",
          updatedAt: at(1),
        })
        expect(await artifacts.getState({ ...mine, key: "key-extra" })).toBeNull()
      })
    })

    test("drops what an artifact keeps for its readers with the artifact", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const mine = { projectId, artifactId: "art_report", principal: owner }
        await artifacts.setState({ ...mine, key: "rate", value: "412", updatedAt: at(1) })
        await artifacts.delete({ projectId, id: "art_report" })
        await artifacts.create(createInput())
        // To see this fail, leave state out of `InMemoryArtifactStorage.deleteArtifact`.
        expect(await artifacts.listState(mine)).toEqual([])
      })
    })

    test("keeps a board's pictures by render key, mode, and size, the first one kept staying", async () => {
      await withStorage(async (artifacts) => {
        const welcome = "a".repeat(64)
        const region = "b".repeat(64)
        const picture = (
          renderKey: string,
          theme: "light" | "dark",
          size: "full" | "small",
          seed: string,
          createdAt = t0
        ) => ({
          renderKey,
          theme,
          size,
          file: fileRef(seed, size === "full" ? "image/png" : "image/webp"),
          createdAt,
        })
        await artifacts.putBoardPreviews({
          projectId,
          previews: [
            picture(region, "light", "full", "1"),
            picture(welcome, "dark", "small", "2"),
            picture(welcome, "light", "full", "3"),
            picture(welcome, "light", "small", "5"),
          ],
        })

        // A key names what the board shows: a second picture of it is of the same page.
        await artifacts.putBoardPreviews({
          projectId,
          previews: [picture(welcome, "light", "full", "4", at(1))],
        })

        expect(
          await artifacts.listBoardPreviews({ projectId, renderKeys: [region, welcome, "c"] })
        ).toEqual([
          { projectId, ...picture(welcome, "dark", "small", "2") },
          { projectId, ...picture(welcome, "light", "full", "3") },
          { projectId, ...picture(welcome, "light", "small", "5") },
          { projectId, ...picture(region, "light", "full", "1") },
        ])
        expect(await artifacts.listBoardPreviews({ projectId, renderKeys: [region] })).toHaveLength(
          1
        )
        expect(await artifacts.listBoardPreviews({ projectId, renderKeys: [] })).toEqual([])
        expect(
          await artifacts.listBoardPreviews({ projectId: otherProjectId, renderKeys: [welcome] })
        ).toEqual([])
      })
    })

    // A process's first query may ask for one board: Postgres refused one key sent through
    // postgres.js's `sql.array` before the client had read the server's array types.
    test("reads one board's pictures first", async () => {
      await withStorage(async (artifacts) => {
        expect(
          await artifacts.listBoardPreviews({ projectId, renderKeys: ["a".repeat(64)] })
        ).toEqual([])
      })
    })

    test("keeps a PDF by render key, the first one kept staying", async () => {
      await withStorage(async (artifacts) => {
        const renderKey = "c".repeat(64)
        const pdf = (seed: string, pages: number, createdAt = t0) => ({
          projectId,
          renderKey,
          file: fileRef(seed, "application/pdf"),
          pages,
          createdAt,
        })
        expect(await artifacts.getPdf({ projectId, renderKey })).toBeNull()

        await artifacts.putPdf(pdf("1", 6))
        // A key names what the document prints: a second PDF of it prints the same.
        await artifacts.putPdf(pdf("2", 6, at(1)))

        expect(await artifacts.getPdf({ projectId, renderKey })).toEqual(pdf("1", 6))
        expect(await artifacts.getPdf({ projectId: otherProjectId, renderKey })).toBeNull()
        expect(await artifacts.getPdf({ projectId, renderKey: "d".repeat(64) })).toBeNull()

        // A PDF kept stays: neither a failure nor clearing one replaces it.
        await artifacts.putPdf({ projectId, renderKey, failure: "No browser.", createdAt: at(2) })
        await artifacts.clearPdfFailure({ projectId, renderKey })
        expect(await artifacts.getPdf({ projectId, renderKey })).toEqual(pdf("1", 6))
      })
    })

    test("keeps why a PDF could not be printed, until one prints or it is cleared", async () => {
      await withStorage(async (artifacts) => {
        const renderKey = "e".repeat(64)
        const failure = (reason: string, createdAt = t0) => ({
          projectId,
          renderKey,
          failure: reason,
          createdAt,
        })
        await artifacts.putPdf(failure("No browser."))
        await artifacts.putPdf(failure("Timed out.", at(1)))
        expect(await artifacts.getPdf({ projectId, renderKey })).toEqual(failure("No browser."))
        await artifacts.clearPdfFailure({ projectId: otherProjectId, renderKey })
        expect(await artifacts.getPdf({ projectId, renderKey })).toEqual(failure("No browser."))

        await artifacts.clearPdfFailure({ projectId, renderKey })
        expect(await artifacts.getPdf({ projectId, renderKey })).toBeNull()

        // A PDF printed after all replaces the failure.
        await artifacts.putPdf(failure("No browser."))
        const printed = {
          projectId,
          renderKey,
          file: fileRef("1", "application/pdf"),
          pages: 2,
          createdAt: at(2),
        }
        await artifacts.putPdf(printed)
        expect(await artifacts.getPdf({ projectId, renderKey })).toEqual(printed)
      })
    })

    test("keeps what a video renders to by key, the first file kept staying", async () => {
      await withStorage(async (artifacts) => {
        const [segment, sound, other] = ["f", "a", "b"].map((each) => each.repeat(64)) as [
          string,
          string,
          string,
        ]
        const render = (key: string, seed: string, createdAt = t0) => ({
          projectId,
          key,
          file: fileRef(seed, "video/mp4"),
          createdAt,
        })
        expect(await artifacts.listVideoRenders({ projectId, keys: [segment] })).toEqual([])

        await artifacts.putVideoRender(render(segment, "1"))
        // A key names what it is made of: a second render of it is the same.
        await artifacts.putVideoRender(render(segment, "2", at(1)))
        await artifacts.putVideoRender(render(sound, "3"))

        // By key, each once, whatever the order asked for.
        expect(
          await artifacts.listVideoRenders({ projectId, keys: [segment, other, sound, segment] })
        ).toEqual([render(sound, "3"), render(segment, "1")])
        expect(await artifacts.listVideoRenders({ projectId, keys: [] })).toEqual([])
        expect(
          await artifacts.listVideoRenders({ projectId: otherProjectId, keys: [segment] })
        ).toEqual([])

        // A file kept stays: neither a failure nor clearing one replaces it.
        await artifacts.putVideoRender({
          projectId,
          key: segment,
          failure: "No browser.",
          createdAt: at(2),
        })
        await artifacts.clearVideoRenderFailures({ projectId, keys: [segment] })
        expect(await artifacts.listVideoRenders({ projectId, keys: [segment] })).toEqual([
          render(segment, "1"),
        ])
      })
    })

    test("keeps why a video could not render, until it renders or the failure is cleared", async () => {
      await withStorage(async (artifacts) => {
        const [key, kept] = ["c", "d"].map((each) => each.repeat(64)) as [string, string]
        const failure = (reason: string, createdAt = t0) => ({
          projectId,
          key,
          failure: reason,
          createdAt,
        })
        await artifacts.putVideoRender(failure("No browser."))
        await artifacts.putVideoRender(failure("Timed out.", at(1)))
        expect(await artifacts.listVideoRenders({ projectId, keys: [key] })).toEqual([
          failure("No browser."),
        ])
        await artifacts.clearVideoRenderFailures({ projectId: otherProjectId, keys: [key] })
        expect(await artifacts.listVideoRenders({ projectId, keys: [key] })).toHaveLength(1)

        // Clearing forgets failures alone, of every key asked for.
        const ready = { projectId, key: kept, file: fileRef("1", "video/mp4"), createdAt: t0 }
        await artifacts.putVideoRender(ready)
        await artifacts.clearVideoRenderFailures({ projectId, keys: [key, kept] })
        expect(await artifacts.listVideoRenders({ projectId, keys: [key, kept] })).toEqual([ready])

        // What the project lacks is kept with why.
        const lacking = { ...failure("No HyperFrames."), lacks: "sandbox_tools" as const }
        await artifacts.putVideoRender(lacking)
        expect(await artifacts.listVideoRenders({ projectId, keys: [key] })).toEqual([lacking])

        // A render made after all replaces the failure, and what was lacking with it.
        const rendered = { projectId, key, file: fileRef("2", "video/mp4"), createdAt: at(2) }
        await artifacts.putVideoRender(rendered)
        expect(await artifacts.listVideoRenders({ projectId, keys: [key] })).toEqual([rendered])
      })
    })

    test("keeps that a video's export was asked for, the first ask staying", async () => {
      await withStorage(async (artifacts) => {
        const [key, other] = ["e", "9"].map((each) => each.repeat(64)) as [string, string]
        expect(await artifacts.getVideoExportAsk({ projectId, key })).toBeNull()

        await artifacts.putVideoExportAsk({ projectId, key, askedAt: t0 })
        await artifacts.putVideoExportAsk({ projectId, key, askedAt: at(1) })
        expect(await artifacts.getVideoExportAsk({ projectId, key })).toEqual({
          projectId,
          key,
          askedAt: t0,
        })
        expect(await artifacts.getVideoExportAsk({ projectId, key: other })).toBeNull()
        expect(await artifacts.getVideoExportAsk({ projectId: otherProjectId, key })).toBeNull()
      })
    })

    test("keeps what is derived of a media by digest, each part as it was put", async () => {
      await withStorage(async (artifacts) => {
        const clip = fileRef("a", "video/mp4").digest
        const song = fileRef("b", "audio/mpeg").digest
        const derived = {
          projectId,
          digest: clip,
          parts: {
            probe: {
              status: "ready" as const,
              durationMs: 12_480,
              container: "mov,mp4,m4a,3gp,3g2,mj2",
              bitRate: 2_400_000,
              faststart: false,
              video: { codec: "hevc", width: 1080, height: 1920, rotation: 90, fps: 29.97 },
              audio: { codec: "aac", sampleRate: 48_000, channels: 2 },
            },
            proxy: { status: "ready" as const, file: fileRef("1", "video/mp4") },
            poster: { status: "ready" as const, file: fileRef("2", "image/jpeg"), atMs: 1_000 },
            filmstrip: {
              status: "ready" as const,
              file: fileRef("3", "image/jpeg"),
              intervalMs: 1_000,
              count: 13,
              columns: 10,
              width: 50,
              height: 90,
            },
            waveform: { status: "failed" as const, reason: "FFmpeg stopped." },
            cuts: { status: "ready" as const, atMs: [4_200, 9_960] },
            transcript: { status: "pending" as const },
          },
          attempts: 1,
          updatedAt: t0,
        }
        const sound = {
          ...derived,
          digest: song,
          parts: {
            ...derived.parts,
            poster: { status: "unavailable" as const, reason: "It has no picture." },
            transcript: {
              status: "ready" as const,
              file: fileRef("4", "application/json"),
              language: "en",
            },
          },
        }
        expect(await artifacts.listMedia({ projectId, digests: [clip] })).toEqual([])

        await artifacts.putMedia(derived)
        await artifacts.putMedia(sound)
        expect(await artifacts.listMedia({ projectId, digests: [song, clip, clip] })).toEqual([
          derived,
          sound,
        ])
        expect(await artifacts.listMedia({ projectId: otherProjectId, digests: [clip] })).toEqual(
          []
        )
        expect(await artifacts.listMedia({ projectId, digests: [] })).toEqual([])

        // The worker's next attempt replaces what the last kept; a retry counts from 0 again, and
        // a part the project lacked a tool for says so.
        const transcribed = {
          ...derived,
          parts: {
            ...derived.parts,
            filmstrip: {
              status: "unavailable" as const,
              reason: "No FFmpeg.",
              lacks: "sandbox_tools" as const,
            },
            transcript: sound.parts.transcript,
          },
          attempts: 0,
          updatedAt: at(1),
        }
        await artifacts.putMedia(transcribed)
        expect(await artifacts.listMedia({ projectId, digests: [clip] })).toEqual([transcribed])
      })
    })

    test("keeps what is derived of a media when an artifact that held it is deleted", async () => {
      await withStorage(async (artifacts) => {
        await artifacts.create(createInput())
        const digest = fileRef("a", "video/mp4").digest
        await artifacts.putMedia({
          projectId,
          digest,
          parts: {
            probe: { status: "failed", reason: "It is not a media file." },
            proxy: { status: "pending" },
            poster: { status: "pending" },
            filmstrip: { status: "pending" },
            waveform: { status: "pending" },
            cuts: { status: "pending" },
            transcript: { status: "unavailable", reason: "No transcription model." },
          },
          attempts: 3,
          updatedAt: t0,
        })

        expect(await artifacts.delete({ projectId, id: "art_report" })).toBe(true)
        expect(await artifacts.listMedia({ projectId, digests: [digest] })).toHaveLength(1)
      })
    })

    test("keeps a board's pictures when an artifact that showed it is deleted", async () => {
      await withStorage(async (artifacts) => {
        // Another version, of this artifact or a copy, may show the same board.
        await artifacts.create(createInput())
        const renderKey = "a".repeat(64)
        await artifacts.putBoardPreviews({
          projectId,
          previews: [
            {
              renderKey,
              theme: "light",
              size: "full",
              file: fileRef("1", "image/png"),
              createdAt: t0,
            },
          ],
        })

        expect(await artifacts.delete({ projectId, id: "art_report" })).toBe(true)
        expect(
          await artifacts.listBoardPreviews({ projectId, renderKeys: [renderKey] })
        ).toHaveLength(1)
      })
    })

    test("rolls back with its containing storage transaction", async () => {
      await withStorage(async (artifacts, storage) => {
        await artifacts.create(createInput())
        const rollback = new Error("rollback artifact publish")

        await expect(
          storage.transaction(async (tx) => {
            if (!tx.artifacts) throw new Error("Expected artifact storage in the transaction.")
            await tx.artifacts.publish({
              ...publishInput({ updatedAt: at(1) }),
              turnRunId: "run_1",
            })
            await tx.artifacts.freeze({
              projectId,
              artifactId: "art_report",
              frozenAt: at(1),
              frozenBy: otherOwner,
            })
            await tx.artifacts.create(createInput({ id: "art_rolled_back" }))
            await tx.artifacts.createFrameGrant(frameGrant("a"))
            await tx.artifacts.putBoardPreviews({
              projectId,
              previews: [
                {
                  renderKey: "a".repeat(64),
                  theme: "light",
                  size: "full",
                  file: fileRef("1", "image/png"),
                  createdAt: t0,
                },
              ],
            })
            await tx.artifacts.setState({
              projectId,
              artifactId: "art_report",
              principal: owner,
              key: "rate",
              value: "450",
              updatedAt: at(1),
            })
            await tx.artifacts.putMedia({
              projectId,
              digest: fileRef("a", "video/mp4").digest,
              parts: {
                probe: { status: "pending" },
                proxy: { status: "pending" },
                poster: { status: "pending" },
                filmstrip: { status: "pending" },
                waveform: { status: "pending" },
                cuts: { status: "pending" },
                transcript: { status: "pending" },
              },
              attempts: 1,
              updatedAt: at(1),
            })
            expect((await tx.artifacts.get({ projectId, id: "art_report" }))?.revision).toBe(3)
            throw rollback
          })
        ).rejects.toBe(rollback)

        expect((await artifacts.get({ projectId, id: "art_report" }))?.revision).toBe(1)
        expect(await artifacts.get({ projectId, id: "art_rolled_back" })).toBeNull()
        // To see this fail, leave restore points out of `InMemoryArtifactStorage.restore`.
        expect(await artifacts.listRestorePoints({ projectId, id: "art_report" })).toEqual([])
        // To see this fail, leave frame grants out of `InMemoryArtifactStorage.restore`.
        expect(await artifacts.findFrameGrant({ projectId, tokenHash: "a".repeat(64) })).toBeNull()
        // To see this fail, leave board previews out of `InMemoryArtifactStorage.restore`.
        expect(
          await artifacts.listBoardPreviews({ projectId, renderKeys: ["a".repeat(64)] })
        ).toEqual([])
        // To see this fail, leave media out of `InMemoryArtifactStorage.restore`.
        expect(
          await artifacts.listMedia({ projectId, digests: [fileRef("a", "video/mp4").digest] })
        ).toEqual([])
        // To see this fail, leave state out of `InMemoryArtifactStorage.restore`.
        expect(
          await artifacts.listState({ projectId, artifactId: "art_report", principal: owner })
        ).toEqual([])
        expect((await artifacts.publish(publishInput({ updatedAt: at(2) }))).version).toMatchObject(
          { version: 1, revision: 2 }
        )
      })
    })
  })
}

async function expectArtifactError(
  promise: Promise<unknown>,
  code: ArtifactStorageErrorCode
): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(ArtifactStorageError)
  expect((error as ArtifactStorageError).code).toBe(code)
}

function createInput(overrides: Partial<CreateArtifactInput> = {}): CreateArtifactInput {
  return {
    projectId,
    id: "art_report",
    kind: "document",
    owner,
    version: versionInput(),
    ...overrides,
  }
}

function publishInput(
  overrides: Partial<ArtifactVersionInput> = {},
  artifactId = "art_report"
): PublishArtifactVersionInput {
  return {
    projectId,
    artifactId,
    kind: "document",
    version: versionInput({ origin: agentRun, ...overrides }),
  }
}

function versionInput(overrides: Partial<ArtifactVersionInput> = {}): ArtifactVersionInput {
  const input: ArtifactVersionInput = {
    title: "Q3 report",
    entry: "document.md",
    files: [{ path: "document.md", file: fileRef("d", "text/markdown") }],
    outline: { kind: "document", headings: [{ depth: 2, text: "Revenue", slug: "revenue" }] },
    references: [],
    author: owner,
    origin: agentRun,
    updatedAt: t0,
    ...overrides,
  }
  if (input.origin) return input
  const { origin: _origin, ...withoutOrigin } = input
  return withoutOrigin
}

function frameGrant(
  seed: string,
  overrides: Partial<ArtifactFrameGrantRecord> = {}
): ArtifactFrameGrantRecord {
  return {
    projectId,
    tokenHash: seed.repeat(64).slice(0, 64),
    artifactId: "art_report",
    version: 1,
    filesDigest: "f".repeat(64),
    targets: [
      { address: "artifact:art_other@3/figures/revenue.svg", artifactId: "art_other", version: 3 },
      {
        address: "artifact:art_other/figures/cost.svg",
        artifactId: "art_other",
        version: "latest",
      },
    ],
    createdAt: t0,
    expiresAt: at(60),
    ...overrides,
  }
}

function fileRef(seed: string, mediaType: string): FileRef {
  const hex = seed.repeat(64).slice(0, 64)
  return {
    blobId: `blob_${hex}`,
    digest: `sha256:${hex}`,
    sizeBytes: 42,
    fileName: `${seed}.bin`,
    mediaType,
  }
}

function at(minutes: number): Date {
  return new Date(t0.getTime() + minutes * minute)
}
