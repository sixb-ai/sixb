import { describe, expect, test } from "bun:test"
import { ArtifactRequestError, defineGroup, SixbHost } from "../src"
import type { AuthorizationContext } from "../src/authorization"
import { emptyGrantIndex } from "../src/authorization/types"
import { bindRequestExecution } from "../src/execution/request"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// An artifact's owner shares it directly: with users, groups, or everyone in the project, each as a
// viewer or an editor.

const PROJECT = "artifact-sharing"
const finance = defineGroup("finance")

async function setup() {
  const deps = createTestRuntimeDeps()
  const host = new SixbHost({ id: PROJECT, ontology: [], groups: [finance], ...deps })
  for (const id of ["usr_alice", "usr_bob", "usr_cleo", "usr_dave"]) {
    await deps.storage.auth.users.create({ projectId: PROJECT, id, email: `${id}@example.com` })
  }
  await deps.storage.auth.users.create({
    projectId: PROJECT,
    id: "usr_gone",
    email: "gone@example.com",
    status: "suspended",
  })

  const context = (id: string, groupIds: string[] = []): AuthorizationContext => ({
    principal: { type: "user", id },
    groupIds,
    roleIds: [],
    grants: emptyGrantIndex(),
  })

  /** A member with an access token: what is shared directly reaches every credential. */
  const as = (id: string, groupIds: string[] = []) =>
    bindRequestExecution(host, {
      request: new Request("http://localhost/test"),
      authorization: {
        type: "principal",
        credential: { type: "accessToken", id: `pat_${id}` },
        context: context(id, groupIds),
      },
    })

  const file = await deps.blobStorage.put({
    body: new TextEncoder().encode("# Q3 review"),
    fileName: "document.md",
    mediaType: "text/markdown",
  })
  const alice = as("usr_alice")
  const { artifact } = await alice.artifacts.create({
    kind: "document",
    title: "Q3 review",
    files: [{ path: "document.md", file }],
  })

  return { as, alice, artifactId: artifact.id, file }
}

async function rejection(promise: Promise<unknown>): Promise<ArtifactRequestError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  )
  expect(error).toBeInstanceOf(ArtifactRequestError)
  return error as ArtifactRequestError
}

describe("sixb.artifacts.share()", () => {
  // Guard proof: drop the `direct` path from accessRuleIn (artifacts/execution.ts); Bob then reads
  // nothing and Cleo, in the group, updates nothing.
  test("gives a user, a group's members, or the project what the owner shared", async () => {
    const { as, alice, artifactId } = await setup()

    expect(await as("usr_bob").artifacts.access(artifactId)).toBe("none")
    await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "viewer" },
      { principal: { type: "group", id: "finance" }, role: "editor" },
    ])

    expect(await as("usr_bob").artifacts.access(artifactId)).toBe("read")
    expect(await as("usr_cleo", ["finance"]).artifacts.access(artifactId)).toBe("update")
    // Bob in the group gets the most either entry gives.
    expect(await as("usr_bob", ["finance"]).artifacts.access(artifactId)).toBe("update")
    expect(await as("usr_dave").artifacts.access(artifactId)).toBe("none")

    await alice.artifacts.share(artifactId, [{ principal: { type: "project" }, role: "viewer" }])
    expect(await as("usr_dave").artifacts.access(artifactId)).toBe("read")
  })

  test("lets an editor change it and a viewer only read it", async () => {
    const { as, alice, artifactId, file } = await setup()
    await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
      { principal: { type: "user", id: "usr_cleo" }, role: "viewer" },
    ])
    const content = {
      kind: "document" as const,
      title: "Q3 review, revised",
      files: [{ path: "document.md", file }],
    }

    const updated = await as("usr_bob").artifacts.update(artifactId, content)
    expect(updated.artifact.owner).toEqual({ type: "user", id: "usr_alice" })
    expect((await rejection(as("usr_cleo").artifacts.update(artifactId, content))).code).toBe(
      "read_only"
    )
    expect(await as("usr_cleo").artifacts.get(artifactId)).toMatchObject({
      title: "Q3 review, revised",
    })
    // Neither deletes it.
    expect(await as("usr_bob").artifacts.delete(artifactId)).toBe(false)
  })

  test("finds a user by the email of their account", async () => {
    const { as, alice, artifactId } = await setup()
    const people = await alice.artifacts.share(artifactId, [
      { principal: { type: "user", email: "usr_bob@example.com" }, role: "viewer" },
    ])

    expect(people.map((entry) => entry.principal)).toEqual([{ type: "user", id: "usr_bob" }])
    expect(await as("usr_bob").artifacts.access(artifactId)).toBe("read")
    expect(
      (
        await rejection(
          alice.artifacts.share(artifactId, [
            { principal: { type: "user", email: "gone@example.com" }, role: "viewer" },
          ])
        )
      ).code
    ).toBe("invalid_share")
  })

  test("replaces a role shared again, and stops at unshare", async () => {
    const { as, alice, artifactId } = await setup()
    await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "viewer" },
    ])
    const people = await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
    ])
    expect(people).toMatchObject([
      {
        principal: { type: "user", id: "usr_bob" },
        role: "editor",
        addedBy: { type: "user", id: "usr_alice" },
      },
    ])
    expect(await as("usr_bob").artifacts.access(artifactId)).toBe("update")

    expect(await alice.artifacts.unshare(artifactId, { type: "user", id: "usr_bob" })).toBe(true)
    expect(await alice.artifacts.unshare(artifactId, { type: "user", id: "usr_bob" })).toBe(false)
    expect(await as("usr_bob").artifacts.access(artifactId)).toBe("none")
  })

  // Guard proof: drop `assertSharer` from share (artifacts/execution.ts); Bob, an editor, then
  // shares it with Dave.
  test("only its owner shares it or stops sharing it", async () => {
    const { as, alice, artifactId } = await setup()
    await alice.artifacts.share(artifactId, [
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
    ])
    const toDave = [{ principal: { type: "user", id: "usr_dave" }, role: "viewer" }] as const

    expect((await rejection(as("usr_bob").artifacts.share(artifactId, toDave))).code).toBe(
      "not_allowed"
    )
    expect(
      (
        await rejection(
          as("usr_bob").artifacts.unshare(artifactId, { type: "user", id: "usr_bob" })
        )
      ).code
    ).toBe("not_allowed")
    expect((await rejection(as("usr_dave").artifacts.share(artifactId, toDave))).code).toBe(
      "not_shared"
    )
  })

  test("refuses its owner, an unknown or suspended user, an unknown group, or a repeat", async () => {
    const { alice, artifactId } = await setup()
    const share = async (entries: Parameters<typeof alice.artifacts.share>[1]) =>
      (await rejection(alice.artifacts.share(artifactId, entries))).code

    expect(await share([{ principal: { type: "user", id: "usr_alice" }, role: "viewer" }])).toBe(
      "invalid_share"
    )
    expect(await share([{ principal: { type: "user", id: "usr_nobody" }, role: "viewer" }])).toBe(
      "invalid_share"
    )
    expect(await share([{ principal: { type: "user", id: "usr_gone" }, role: "viewer" }])).toBe(
      "invalid_share"
    )
    expect(await share([{ principal: { type: "group", id: "legal" }, role: "viewer" }])).toBe(
      "invalid_share"
    )
    expect(
      await share([
        { principal: { type: "project" }, role: "viewer" },
        { principal: { type: "project" }, role: "editor" },
      ])
    ).toBe("invalid_share")
    expect(await share([])).toBe("invalid_share")
    expect(await alice.artifacts.sharing(artifactId)).toMatchObject({ people: [] })
  })
})

describe("sixb.artifacts.list({ sharedWithMe: true })", () => {
  test("lists what others shared with the caller, not their own", async () => {
    const { as, alice, artifactId, file } = await setup()
    const bob = as("usr_bob", ["finance"])
    const bobs = await bob.artifacts.create({
      kind: "document",
      title: "Bob's notes",
      files: [{ path: "document.md", file }],
    })
    await bob.artifacts.share(bobs.artifact.id, [
      { principal: { type: "project" }, role: "viewer" },
    ])

    expect((await bob.artifacts.list({ sharedWithMe: true })).artifacts).toEqual([])
    await alice.artifacts.share(artifactId, [
      { principal: { type: "group", id: "finance" }, role: "viewer" },
    ])

    const shared = await bob.artifacts.list({ sharedWithMe: true })
    expect(shared.artifacts.map((artifact) => artifact.id)).toEqual([artifactId])
    // Alice's own list is unchanged by what Bob shared with everyone.
    expect((await alice.artifacts.list()).artifacts.map((artifact) => artifact.id)).toEqual([
      artifactId,
    ])
    expect((await alice.artifacts.list({ sharedWithMe: true })).artifacts.map((a) => a.id)).toEqual(
      [bobs.artifact.id]
    )
  })
})

describe("sixb.artifacts.sharing()", () => {
  test("shows whom it is shared with to whoever reads it, and nothing to anyone else", async () => {
    const { as, alice, artifactId } = await setup()
    await alice.artifacts.share(artifactId, [
      { principal: { type: "project" }, role: "viewer" },
      { principal: { type: "user", id: "usr_bob" }, role: "editor" },
    ])

    const sharing = await as("usr_cleo").artifacts.sharing(artifactId)
    expect(sharing?.people.map((entry) => [entry.principal, entry.role])).toEqual([
      [{ type: "user", id: "usr_bob" }, "editor"],
      [{ type: "project" }, "viewer"],
    ])
    expect(sharing?.conversations).toEqual([])
    expect(sharing?.holders).toEqual({ holders: [], hasMore: false })

    await alice.artifacts.unshare(artifactId, { type: "project" })
    expect(await as("usr_cleo").artifacts.sharing(artifactId)).toBeNull()
  })
})
