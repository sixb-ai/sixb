import { describe, expect, test } from "bun:test"
import { branchTransportId, resolveBranchMode, type SixbBranch } from "../src/branch-mode"
import { isSixbError } from "../src/errors/internal"
import {
  connectAccount,
  createHarness,
  managementCommand,
  projectOwner,
  rejectionOf,
} from "./connector-connections.fixture"
import { runOnBranch } from "./helpers/on-branch"

// How a process comes to run as a branch. What a host on a branch refuses is
// `on-branch/gates.branch.ts`'s, which runs in a process on the branch, as production starts one:
// core reads `SIXB_BRANCH` and `SIXB_BRANCH_COPY` when it loads, so no host in this process is ever
// on a branch.

const BRANCH: SixbBranch = { name: "feature/invoices", copy: "feature/invoices@1a2b3c4d" }

/** What whoever starts the branch sets. */
const BRANCH_ENV = { SIXB_BRANCH: BRANCH.name, SIXB_BRANCH_COPY: BRANCH.copy }

/** And the copy's login, when a database holds it. */
const LOGIN_ENV = { SIXB_BRANCH_USER: "sixb_branch_ab12", SIXB_BRANCH_PASSWORD: "drawn-for-it" }

runOnBranch(`${import.meta.dir}/on-branch`)

function expectRefusal(error: unknown, ...mentions: string[]): void {
  expect(isSixbError(error) && error.code).toBe("branch.refused")
  const message = (error as Error).message
  expect(message).toStartWith(`[Sixb] Branch "${BRANCH.name}": `)
  for (const mention of mentions) expect(message).toContain(mention)
}

describe("branch mode", () => {
  test("is off unless the host names the branch", () => {
    expect(resolveBranchMode({})).toBeNull()
    expect(resolveBranchMode(BRANCH_ENV)).toEqual(BRANCH)

    expect(() => resolveBranchMode({ ...BRANCH_ENV, SIXB_BRANCH: "my branch" })).toThrow(
      '[Sixb] SIXB_BRANCH: Invalid branch name "my branch"'
    )
    expect(() => resolveBranchMode({ ...BRANCH_ENV, SIXB_BRANCH: "" })).toThrow(
      "Invalid branch name"
    )
  })

  // Every copy of a branch is some runtime's own. Guard check: fall back to the branch's name for a
  // missing copy in `resolveBranchMode` (`branch-mode/mode.ts`): a runtime started by hand opens the
  // copy a branch from before had, which is its preview's.
  test("refuses a branch whose copy of production is not named, or not a name", () => {
    expect(() => resolveBranchMode({ SIXB_BRANCH: BRANCH.name })).toThrow(
      "[Sixb] SIXB_BRANCH is set without SIXB_BRANCH_COPY"
    )
    expect(() => resolveBranchMode({ ...BRANCH_ENV, SIXB_BRANCH_COPY: "my copy" })).toThrow(
      '[Sixb] SIXB_BRANCH_COPY: Invalid branch name "my copy"'
    )
  })

  // The project's own convention then picks production's providers, which open on the branch.
  test("runs with NODE_ENV=production", () => {
    expect(resolveBranchMode({ ...BRANCH_ENV, NODE_ENV: "production" })).toEqual(BRANCH)
  })

  // The preview and a person's `sixb dev --branch` hold the same objects under the same ids, and may
  // share a broker. Guard check: hash `branch.name` in `branchTransportId` (`branch-mode/mode.ts`):
  // what one publishes reaches the other's subscribers.
  test("keys its broker streams by its copy, in characters every broker takes", () => {
    const id = branchTransportId("shop", BRANCH)

    expect(id).toMatch(/^shop--branch-feature-invoices-[0-9a-f]{8}$/)
    expect(branchTransportId("shop", { ...BRANCH })).toBe(id)
    expect(branchTransportId("shop", { ...BRANCH, copy: "feature/invoices@5e6f7a8b" })).not.toBe(id)
  })

  // Guard check: read `process.env` in `resolveHostBranch` instead of the values `mode.ts` captured
  // when it loaded (`branch-mode/mode.ts`): the tampered config runs off the branch.
  test.each(["delete", "rename"])(
    "holds when the project's code tampers with the variables (%s)",
    async (tamper) => {
      const child = Bun.spawn(
        [process.execPath, `${import.meta.dir}/fixtures/branch-config.ts`, tamper],
        {
          env: { ...process.env, ...BRANCH_ENV },
          stdout: "pipe",
          stderr: "pipe",
        }
      )
      const kill = setTimeout(() => child.kill("SIGKILL"), 10_000)
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).finally(() => clearTimeout(kill))

      expect(exitCode, stderr).toBe(0)
      expect(JSON.parse(stdout)).toEqual(BRANCH)
    }
  )

  // The project's providers hold production's data: on a branch, createSixb() opens each of them
  // on the branch before anything uses it, and a host built straight on them is refused before
  // it uses any. Guard checks: return the env's branch whatever the providers in
  // `resolveHostBranch` (`branch-mode/mode.ts`), and the direct host builds and calls production;
  // hand `options` to the host instead of `providers` in `createSixb` (`runtime/create.ts`), and
  // production takes the object; fall back to the provider in `openProvider`
  // (`branch-mode/opened.ts`), and the unbranchable lake is used as is; open `branch.name` there, and
  // no provider is opened on the runtime's own copy; hand `options.broker` to the host whatever the
  // storage, in `createSixb`, and the branch's live text goes through production's.
  test("runs only on providers opened on the branch", async () => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/branch-opening.ts`], {
      env: { ...process.env, ...BRANCH_ENV, ...LOGIN_ENV },
      stdout: "pipe",
      stderr: "pipe",
    })
    const kill = setTimeout(() => child.kill("SIGKILL"), 20_000)
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(kill))

    expect(exitCode, stderr).toBe(0)
    const result = JSON.parse(stdout)

    expect(result.direct).toContain(
      `[Sixb] Branch "${BRANCH.name}": this host's storage, lake storage and blob storage are production's`
    )
    expect(result.missing).toContain(
      `Branch "${BRANCH.name}" could not be opened on the project's storage (InMemoryStorage): no such schema`
    )
    expect(result.unbranchable).toContain(
      `Branch "${BRANCH.name}" cannot run: the project's lake storage (InMemoryLakeStorage) cannot be branched`
    )
    expect(result).toMatchObject({
      branch: BRANCH,
      opened: [
        `storage: ${BRANCH.copy} as sixb_branch_ab12 (drawn-for-it)`,
        `lakeStorage: ${BRANCH.copy} as sixb_branch_ab12 (drawn-for-it)`,
        `blobStorage: ${BRANCH.copy} as sixb_branch_ab12 (drawn-for-it)`,
      ],
      brokerOnTheCopy: true,
      // Nobody signs into a branch but through the handover.
      strategy: "branch-handover",
      runtime: { key: null, origin: null, productionOrigin: null, takenAt: null },
      onBranch: 1,
      production: 0,
      // Asked for the copy's broker, and for nothing else.
      calls: ["broker.withStorage"],
    })
  })
})

describe("connections on a branch", () => {
  // Guard check: remove `refuseOnBranch` from any of `connectExecutionConnection`,
  // `assertExecutionConnectionUsable` or `createConnectionTokenSource` in `connectors/service.ts`,
  // or return the unwrapped process from `connectionProcess`.
  test("refuse an OAuth connection's client, its token and every connection change", async () => {
    const harness = createHarness()
    await harness.ready
    const { authorizationId } = await connectAccount(harness)
    const [connection] = await harness.service.listAllConnections(harness.connector)
    const before = { ...harness.counts(), connects: harness.connectionSignals.length }

    // The same connection, as a branch would find it if one ever reached its storage.
    const branch = harness.peer({ branch: BRANCH })
    const process = branch.connectionProcess!

    expectRefusal(
      await rejectionOf(branch.connectExecutionConnection(harness.connector, connection!)),
      "connector 'social'"
    )
    expectRefusal(
      await rejectionOf(branch.assertExecutionConnectionUsable(harness.connector, connection!)),
      "connector 'social'"
    )
    expectRefusal(
      await rejectionOf(
        branch.connectConnection(harness.connector, { owner: projectOwner, slot: "social" })
      ),
      "connector 'social'"
    )
    expect(() =>
      branch.createConnectionTokenSource(harness.connector, { owner: projectOwner, slot: "social" })
    ).toThrow("connector 'social' is not called on a branch")

    const command = managementCommand()
    const refusedChanges = [
      process.startAuthorization(command, "social", {
        owner: projectOwner,
        slot: "other",
        redirectUri: "https://app.test/callback",
      }),
      process.startReauthorization(command, "social", connection!.id, {
        redirectUri: "https://app.test/callback",
        returnTo: "/",
      }),
      process.revokeConnection(command, "social", connection!.id),
      process.revokeAuthorization(command, "social", authorizationId),
      process.disconnect(command, "social", connection!.id),
      process.callbackProcess.completeConnectionRun({
        state: "state",
        code: "code",
        redirectUri: "https://app.test/callback",
        callbackBinding: "binding",
        callbackParameters: {},
      }),
    ]
    for (const change of refusedChanges) {
      expectRefusal(await rejectionOf(change), "connections")
    }

    // Reads stay, so the console still shows what there is.
    expect(await process.listConnections(command, "social")).toHaveLength(1)
    expect({ ...harness.counts(), connects: harness.connectionSignals.length }).toEqual(before)
  })
})
