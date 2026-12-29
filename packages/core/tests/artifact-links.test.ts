import { describe, expect, test } from "bun:test"
import { ArtifactRequestError, SixbHost } from "../src"
import { artifactHasLink } from "../src/artifacts/links"
import type { AuthorizationContext } from "../src/authorization"
import { emptyGrantIndex } from "../src/authorization/types"
import { bindRequestExecution } from "../src/execution/request"
import { SharedSessionProtocol } from "../src/shares/session-protocol"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// An artifact's owner turns on a link: whoever holds it reads the artifact's latest version, as it
// changes, until the link is revoked, the artifact is deleted, or its owner leaves the project.

const PROJECT = "artifact-links"
const DAY_MS = 24 * 60 * 60_000

async function setup() {
  const deps = createTestRuntimeDeps()
  const host = new SixbHost({ id: PROJECT, ontology: [], ...deps })
  for (const id of ["usr_alice", "usr_bob", "usr_cleo"]) {
    await deps.storage.auth.users.create({ projectId: PROJECT, id, email: `${id}@example.com` })
  }
  const now = new Date("2026-12-01T12:00:00.000Z")
  const protocol = new SharedSessionProtocol({ host, now: () => now })

  const context = (id: string): AuthorizationContext => ({
    principal: { type: "user", id },
    groupIds: [],
    roleIds: [],
    grants: emptyGrantIndex(),
  })
  const as = (id: string) =>
    bindRequestExecution(host, {
      request: new Request("http://localhost/test"),
      authorization: {
        type: "principal",
        credential: { type: "accessToken", id: `pat_${id}` },
        context: context(id),
      },
    })

  /** The visitor of a link, in the session its secret opens, bound as the server binds them. */
  const guestOf = async (secret: string) => {
    const credential = await protocol.exchange(secret)
    if (!credential) return null
    const { grantId, sessionId, access } = credential.context
    const sixb = bindRequestExecution(host, {
      request: new Request("http://localhost/test"),
      authorization: {
        type: "delegated",
        access,
        delegation: { kind: "share", grantId, sessionId },
      },
    })
    return { sixb, session: credential.context }
  }

  const file = async (text: string) =>
    deps.blobStorage.put({
      body: new TextEncoder().encode(text),
      fileName: "document.md",
      mediaType: "text/markdown",
    })
  const alice = as("usr_alice")
  const document = async (title: string) =>
    (
      await alice.artifacts.create({
        kind: "document",
        title,
        files: [{ path: "document.md", file: await file(`# ${title}`) }],
      })
    ).artifact.id

  return { deps, protocol, now, as, alice, guestOf, file, document }
}

async function rejection(promise: Promise<unknown>): Promise<ArtifactRequestError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(ArtifactRequestError)
  return error as ArtifactRequestError
}

describe("sixb.artifacts.links", () => {
  // Guard proof: drop the delegated branch of `direct` in accessRuleIn (artifacts/execution.ts);
  // the guest then reads nothing.
  test("lets whoever holds it read the artifact as it changes, and nothing else", async () => {
    const { alice, guestOf, file, document } = await setup()
    const artifactId = await document("Q3 review")
    const other = await document("Q4 plan")

    const link = await alice.artifacts.links.create(artifactId)
    const { secret } = link
    expect(link).toMatchObject({ artifactId, owner: { type: "user", id: "usr_alice" } })
    expect(link).not.toHaveProperty("revokedAt")

    const guest = await guestOf(secret)
    expect(guest?.session.destinationPath).toBe(`/artifacts/${artifactId}`)
    expect(await guest?.sixb.artifacts.access(artifactId)).toBe("read")
    expect(await guest?.sixb.artifacts.access(other)).toBe("none")

    await alice.artifacts.update(artifactId, {
      kind: "document",
      title: "Q3 review, revised",
      files: [{ path: "document.md", file: await file("# Q3 review, revised") }],
    })
    expect(await guest?.sixb.artifacts.get(artifactId)).toMatchObject({
      title: "Q3 review, revised",
    })

    const write = guest?.sixb.artifacts.update(artifactId, {
      kind: "document",
      title: "Defaced",
      files: [{ path: "document.md", file: await file("# Defaced") }],
    })
    expect((await rejection(write ?? Promise.resolve())).code).toBe("read_only")
  })

  // Guard proof: make `latestOnly` (artifacts/execution.ts) return false; the guest then reads
  // version 1, both versions, and the restore point.
  test("shows only the latest version: what its owner removes is gone for the guest too", async () => {
    const { deps, alice, guestOf, file, document } = await setup()
    const artifactId = await document("Q3 review")
    await alice.artifacts.freeze(artifactId)
    await alice.artifacts.update(artifactId, {
      kind: "document",
      title: "Q3 review, cleaned up",
      files: [{ path: "document.md", file: await file("# Q3 review, cleaned up") }],
    })
    // A write in an Agent turn keeps what the latest version held as a restore point.
    const open = await deps.storage.artifacts.getVersion({
      projectId: PROJECT,
      artifactId,
      version: 2,
    })
    const {
      projectId: _,
      artifactId: __,
      version: ___,
      revision: ____,
      createdAt: _____,
      ...content
    } = open!
    await deps.storage.artifacts.publish({
      projectId: PROJECT,
      artifactId,
      kind: "document",
      version: { ...content, updatedAt: new Date() },
      turnRunId: "run_1",
    })
    const [point] = (await alice.artifacts.listRestorePoints(artifactId)) ?? []
    expect(point).toBeDefined()

    const { secret } = await alice.artifacts.links.create(artifactId)
    const guest = (await guestOf(secret))?.sixb
    const latest = await guest?.artifacts.getVersion(artifactId, "latest")
    expect(latest?.version).toBe(2)
    expect(await guest?.artifacts.getVersion(artifactId, 1)).toBeNull()
    expect(await guest?.artifacts.getVersion(artifactId, 2)).toMatchObject({ version: 2 })

    const versions = await guest?.artifacts.listVersions(artifactId)
    expect(versions?.versions.map((version) => version.version)).toEqual([2])
    expect(await guest?.artifacts.listRestorePoints(artifactId)).toEqual([])
    expect(await guest?.artifacts.getVersion(artifactId, `r${point!.revision}`)).toBeNull()

    // Its owner still reads every version.
    const all = await alice.artifacts.listVersions(artifactId)
    expect(all?.versions.map((version) => version.version)).toEqual([2, 1])
  })

  test("lasts until it is revoked; its guest's session lasts 30 days", async () => {
    const { alice, protocol, now, guestOf, document } = await setup()
    const artifactId = await document("Q3 review")
    const link = await alice.artifacts.links.create(artifactId)
    const { secret } = link

    const guest = await guestOf(secret)
    expect(guest?.session.absoluteExpiresAt).toEqual(new Date(now.getTime() + 30 * DAY_MS))

    const revoked = await alice.artifacts.links.revoke(link.id)
    expect(revoked).toMatchObject({ id: link.id, revokedBy: { type: "user", id: "usr_alice" } })
    expect(await alice.artifacts.links.revoke(link.id)).toEqual(revoked)
    expect(await guestOf(secret)).toBeNull()
    expect(await protocol.current(guest!.session)).toBeNull()
    expect((await alice.artifacts.sharing(artifactId))?.links).toEqual([])
  })

  // Guard proof: drop the owner's status check from `holdingShareGrant` (shares/grant-holds.ts);
  // the link then still opens once Alice is suspended, and Bob still sees it on.
  test("stops when its owner leaves the project, and when the artifact is deleted", async () => {
    const { deps, as, alice, guestOf, document } = await setup()
    const kept = await guestOf((await alice.artifacts.links.create(await document("Kept"))).secret)
    expect(kept).not.toBeNull()

    const deletedId = await document("Deleted")
    const link = await alice.artifacts.links.create(deletedId)
    const { secret } = link
    expect(await alice.artifacts.delete(deletedId)).toBe(true)
    expect(await guestOf(secret)).toBeNull()
    const grant = await deps.storage.shareGrants.getById({ projectId: PROJECT, id: link.id })
    expect(grant?.revokedBy).toEqual({ type: "user", id: "usr_alice" })

    const anotherId = await document("Another")
    await alice.artifacts.share(anotherId, [
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
    ])
    const { secret: another } = await alice.artifacts.links.create(anotherId)
    expect((await as("usr_bob").artifacts.sharing(anotherId))?.links).toHaveLength(1)
    await deps.storage.auth.users.updateStatus({
      projectId: PROJECT,
      id: "usr_alice",
      status: "suspended",
    })
    expect(await guestOf(another)).toBeNull()
    // Bob, who may change it, is no longer shown a link to copy that opens nothing, nor is the agent.
    expect((await as("usr_bob").artifacts.sharing(anotherId))?.links).toEqual([])
    expect(await artifactHasLink(deps.storage, PROJECT, anotherId)).toBe(false)
  })

  // Guard proof: show links to the owner alone in `sharing` (artifacts/execution.ts); Bob, an
  // editor, then sees none.
  test("is its owner's alone to create and revoke; whoever may change it sees it", async () => {
    const { as, alice, document } = await setup()
    const artifactId = await document("Q3 review")
    await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
      { principal: { type: "project" }, role: "viewer" },
    ])
    const bob = as("usr_bob")
    const cleo = as("usr_cleo")

    expect((await rejection(bob.artifacts.links.create(artifactId))).code).toBe("not_allowed")
    const link = await alice.artifacts.links.create(artifactId)

    expect((await alice.artifacts.sharing(artifactId))?.links.map((each) => each.id)).toEqual([
      link.id,
    ])
    // Bob changes what its guests read, so he knows of it, and can copy it again; Cleo only reads it.
    expect((await bob.artifacts.sharing(artifactId))?.links).toMatchObject([
      { id: link.id, secret: link.secret },
    ])
    expect((await cleo.artifacts.sharing(artifactId))?.links).toEqual([])
    expect(await bob.artifacts.links.revoke(link.id)).toBeNull()
    expect((await alice.artifacts.sharing(artifactId))?.links).toHaveLength(1)
  })
})
