import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { rename } from "node:fs/promises"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import type {
  SandboxFactory,
  SandboxSourceAuth,
  SandboxSourceAuthInput,
} from "@sixb/core/sandboxes"
import type { HostedBranchRecord, HostedBranchStorage } from "@sixb/core/storage"
import { BranchMirror, gitCredentialEnv } from "../src/mirror"
import { gitRepository } from "./helpers/git"

// The worker's read of the remote, as it reads it every minute: a real git remote on disk, and
// branch rows in memory.

const projectId = "branch-mirror"
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup(
  options: {
    /** The source's `auth`: what it is asked, and it throws to refuse. */
    readonly authorized?: (input: SandboxSourceAuthInput) => void
    /** A credential it gave was let go. */
    readonly revoked?: () => void
    /** The agents' sandboxes, whose access is their own. */
    readonly sandboxes?: SandboxFactory
    /** The repository production names, when not the one on disk. */
    readonly source?: string
  } = {}
) {
  const repository = await gitRepository()
  cleanups.push(() => repository.remove())

  const storage = new InMemoryStorage()
  const { authorized } = options
  const host = new SixbHost({
    id: projectId,
    ontology: [],
    source: {
      repository: options.source ?? repository.path,
      ...(authorized ? { auth: sourceAuth(authorized, options.revoked) } : {}),
    },
    ...(options.sandboxes ? { sandboxes: options.sandboxes } : {}),
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  const branches = storage.hostedBranches
  const mirror = new BranchMirror(host, host.source!, branches)
  cleanups.push(() => mirror.close())
  const check = () => mirror.check(new AbortController().signal)
  const row = (name: string) => branches.get({ projectId, name })
  const open = async (name: string, createdBy?: HostedBranchRecord["createdBy"]) => {
    const { branch } = await branches.create(record(name, createdBy))
    const copy = `${name}@1f0c9a3e`
    await branches.createCopy(copyRecord(copy, name))
    return { branch, copy: () => branches.getCopy({ projectId, name: copy }) }
  }

  return { repository, check, row, open, branches, host }
}

describe("the read of the remote", () => {
  // Guard check: drop the write of `remoteCommit` from `read` (`mirror.ts`).
  test("tells a branch the commit its remote head is at", async () => {
    const { repository, check, row, open } = await setup()
    await repository.branch("feature/a")
    await open("feature/a")

    await check()
    expect((await row("feature/a"))?.remoteCommit).toBe(await repository.head("feature/a"))

    const pushed = await repository.commit("feature/a", "a.ts")
    await check()
    expect((await row("feature/a"))?.remoteCommit).toBe(pushed)
  })

  // Its people's copies go with it. Guard check: skip a row with no head on the remote in `read`.
  test("has a branch's copies dropped once its remote branch is deleted", async () => {
    const { repository, check, row, open, host } = await setup()
    await repository.branch("feature/a")
    const { copy } = await open("feature/a")
    await check()

    await repository.deleteBranch("feature/a")
    await check()

    expect((await copy())?.wanted).toBe("deleted")
    const { name } = (await copy())!
    expect(
      await host.storage.jobs.get({ projectId, kind: "branch.copy", key: name })
    ).toMatchObject({ state: "waiting" })
    // The branch goes with the last of them.
    expect(await row("feature/a")).not.toBeNull()
  })

  // Its branches are pushed to the new one later, if at all. Guard check: drop the comparison of
  // `remoteUrl` from `read` (`mirror.ts`).
  test("ends nothing because the project names another repository", async () => {
    const { repository, check, row, open, branches, host } = await setup()
    await repository.branch("feature/a")
    const { copy } = await open("feature/a")
    await check()

    const moved = await gitRepository()
    cleanups.push(() => moved.remove())
    const mirror = new BranchMirror(host, { repository: moved.path }, branches)
    const checkMoved = () => mirror.check(new AbortController().signal)
    await checkMoved()
    expect((await copy())?.wanted).toBe("kept")

    // Once it has the branch, deleting it there ends it.
    await moved.branch("feature/a")
    await checkMoved()
    expect((await row("feature/a"))?.remoteUrl).toBe(moved.path)
    await moved.deleteBranch("feature/a")
    await checkMoved()
    expect((await copy())?.wanted).toBe("deleted")
  })

  // People run a branch on their computers before they push it. Guard check: drop
  // `row.remoteCommit !== null` from `read` (`mirror.ts`): it loses its copies within a minute.
  test("leaves a branch the remote never had as it is", async () => {
    const { repository, check, row, open } = await setup()
    await repository.branch("feature/a")
    await open("feature/a")
    const unpushed = await open("feature/new")

    await check()

    // The read reached the rows: the pushed branch heard of its head.
    expect((await row("feature/a"))?.remoteCommit).toBe(await repository.head("feature/a"))
    expect(await row("feature/new")).toEqual(unpushed.branch)
    expect((await unpushed.copy())?.wanted).toBe("kept")
  })

  // A reset of a branch to main once read as a merge, and deleted its data.
  test("ends nothing because a branch's head is in the default branch", async () => {
    const { repository, check, open } = await setup()
    await repository.branch("feature/merged")
    const { copy } = await open("feature/merged")
    await repository.commit("feature/merged", "merged.ts")
    await check()

    await repository.merge("feature/merged")
    await check()

    expect((await copy())?.wanted).toBe("kept")
  })

  // Nothing ends with a remote production cannot read. Guard checks: drop the comparison with the
  // last failure from `check` (`mirror.ts`): it is said every minute; let the error through: the
  // worker's own loop ends.
  test("says once why it could not read the remote, and drops nothing", async () => {
    const { check, open } = await setup({ source: "/no/such/repository.git" })
    const { copy } = await open("feature/a")
    const said = spyOn(console, "error").mockImplementation(() => {})
    cleanups.push(async () => said.mockRestore())

    await check()
    await check()

    expect(said.mock.calls).toEqual([
      [
        expect.stringMatching(
          /^\[SixbBranchWorker\] Could not read the branches of \/no\/such\/repository\.git, so none ends with its remote branch: git ls-remote failed: .+\. A private repository needs an HTTPS URL and `source\.auth`, such as `githubApp\(\.\.\.\)`\.$/s
        ),
      ],
    ])
    expect((await copy())?.wanted).toBe("kept")
  })

  // `githubApp()` takes HTTPS URLs only: naming it alone sends an SSH remote's owner to a second
  // failure. Nothing here reaches a network: the auth refuses first, or nothing listens on port 1.
  test.each([
    ["git@git.example.com:acme/shop.git", "an", "needs an HTTPS URL and `source.auth`"],
    ["https://127.0.0.1:1/acme/shop.git", "no", "needs `source.auth`"],
    ["https://127.0.0.1:1/acme/shop.git", "an", "its remote branch: Refused."],
  ])("says what a private repository at %s with %s auth needs", async (source, auth, said) => {
    const refuse = () => {
      throw new Error("[Auth] Refused.")
    }
    const { check, open } = await setup({
      source,
      ...(auth === "an" ? { authorized: refuse } : {}),
    })
    await open("feature/a")
    const errors = spyOn(console, "error").mockImplementation(() => {})
    cleanups.push(async () => errors.mockRestore())

    await check()

    const message: string = errors.mock.calls[0]![0]
    expect(message).toContain(said)
    expect(message.includes("A private repository")).toBe(!said.endsWith("Refused."))
  })

  // The project's own access, whoever made the branches: nobody asks for this read. Guard check:
  // pass `requestedBy` in the mirror's `authorize`.
  test("asks the source's auth to read the repository, for no person", async () => {
    const inputs: SandboxSourceAuthInput[] = []
    const { repository, check, row, open } = await setup({
      authorized: (input) => inputs.push(input),
    })
    await repository.branch("feature/a")
    await open("feature/a")

    await check()

    expect(inputs).toEqual([
      {
        source: { type: "git", url: repository.path, access: "read" },
        signal: expect.any(AbortSignal),
      },
    ])
    expect((await row("feature/a"))?.remoteCommit).toBe(await repository.head("feature/a"))
  })

  // What agents may reach is theirs. Guard check: read with the `auth` of the source that
  // `host.sandboxDefinition` resolves, in the mirror's `authorize`.
  test("never asks the agents' sandbox auth", async () => {
    let asked = 0
    const { repository, check, row, open } = await setup({
      sandboxes: {
        supportsRequestCredentials: true,
        configuration: {
          source: {
            type: "git",
            url: "https://github.com/acme/shop.git",
            auth: sourceAuth(() => (asked += 1)),
          },
        },
        create: async () => {
          throw new Error("No sandbox here.")
        },
      },
    })
    await repository.branch("feature/a")
    await open("feature/a")

    await check()

    expect((await row("feature/a"))?.remoteCommit).toBe(await repository.head("feature/a"))
    expect(asked).toBe(0)
  })

  // Guard check: authorize on every check in `authorize`.
  test("keeps its source credential until it nears its expiry", async () => {
    let authorized = 0
    const { repository, check, open } = await setup({ authorized: () => (authorized += 1) })
    await repository.branch("feature/a")
    await open("feature/a")

    await check()
    await check()

    expect(authorized).toBe(1)
  })

  // An App installed again, or a revoked token: the credential is dead long before its expiry.
  // Guard check: drop the `catch` from `remoteHeads` (`mirror.ts`).
  test("asks for another source credential after a read that failed", async () => {
    let authorized = 0
    let revoked = 0
    const { repository, check, row, open } = await setup({
      authorized: () => (authorized += 1),
      revoked: () => (revoked += 1),
    })
    await repository.branch("feature/a")
    await open("feature/a")
    const errors = spyOn(console, "error").mockImplementation(() => {})
    cleanups.push(async () => errors.mockRestore())

    await rename(repository.path, `${repository.path}.away`)
    await check()
    await rename(`${repository.path}.away`, repository.path)
    expect([authorized, revoked]).toEqual([1, 1])

    await check()
    expect([authorized, revoked]).toEqual([2, 1])
    expect((await row("feature/a"))?.remoteCommit).toBe(await repository.head("feature/a"))
  })
})

describe("the credential git reads with", () => {
  const Authorization = "Basic dG9rZW4="
  const vault = {
    origin: "https://api.vault.example",
    path: { prefix: "/" },
    method: "GET",
    headers: { Authorization: "Bearer other" },
  } as const
  const fetchRequests = (origin: string, repository: string) =>
    [
      { origin, path: `${repository}/info/refs`, method: "GET", headers: { Authorization } },
      { origin, path: `${repository}/git-upload-pack`, method: "POST", headers: { Authorization } },
    ] as const
  const header = (origin: string) => ({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${Authorization}`,
  })

  // `githubApp()` names a read's two requests apart, and an auth may carry other services'
  // credentials. Guard check: hand git every credential in `gitCredentialEnv`: GitHub answers 400,
  // "Duplicate header".
  test("is the repository's, once, and no other", () => {
    const requests = [vault, ...fetchRequests("https://github.com", "/acme/shop.git")]

    expect(gitCredentialEnv("https://github.com/acme/shop.git", requests)).toEqual(
      header("https://github.com")
    )
  })

  // Guard check: compare the URL's text with the origin in `gitCredentialEnv`.
  test.each([
    ["https://acme@git.example.com/acme/shop"],
    ["https://GIT.example.com/acme/shop/"],
    ["https://git.example.com:443/acme/shop"],
  ])("is found for %s", (url) => {
    const requests = fetchRequests("https://git.example.com", "/acme/shop")

    expect(gitCredentialEnv(url, requests)).toEqual(header("https://git.example.com"))
  })

  // Guard check: take the origin's first credential in `gitCredentialEnv`.
  test("is the one for the repository's path, not the API's on the same host", () => {
    const origin = "https://git.example.com"
    const api = { ...vault, origin, path: { prefix: "/api/v4/" } }

    expect(
      gitCredentialEnv(`${origin}/acme/shop.git`, [api, ...fetchRequests(origin, "/acme/shop.git")])
    ).toEqual(header(origin))
  })

  test("is refused when the auth gave none for the repository, and unneeded on this machine", () => {
    expect(() => gitCredentialEnv("https://git.example.com/acme/shop.git", [vault])).toThrow(
      "`source.auth` gave no credential for GET https://git.example.com/acme/shop.git/info/refs"
    )
    expect(gitCredentialEnv("/srv/git/shop.git", [vault])).toEqual({})
  })
})

function sourceAuth(
  authorized: (input: SandboxSourceAuthInput) => void,
  revoked: () => void = () => {}
): SandboxSourceAuth {
  return {
    async authorize(input) {
      authorized(input)
      return {
        requests: [],
        expiresAt: new Date(Date.now() + 60 * 60_000),
        revoke: async () => revoked(),
      }
    },
  }
}

const AT = new Date("2026-11-24T12:00:00.000Z")

function record(
  name: string,
  createdBy: HostedBranchRecord["createdBy"] = { type: "user", id: "usr_ada" }
): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: name.replace(/[^a-z0-9]+/g, "-"),
    createdBy,
    key: "k".repeat(43),
    remoteCommit: null,
    remoteUrl: null,
    deployment: null,
    createdAt: AT,
  }
}

function copyRecord(
  name: string,
  branch: string
): Parameters<HostedBranchStorage["createCopy"]>[0] {
  return {
    projectId,
    name,
    branch,
    holder: { kind: "person", userId: "usr_ada" },
    requestedBy: { type: "user", id: "usr_ada" },
    wanted: "kept",
    login: null,
    takenAt: AT,
    attempt: null,
    error: null,
    runtime: null,
    createdAt: AT,
    lastUsedAt: AT,
  }
}
