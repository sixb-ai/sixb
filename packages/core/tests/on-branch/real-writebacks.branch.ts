import { describe, expect, test } from "bun:test"
import {
  AuthorizationError,
  defineAction,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  SixbHost,
} from "../../src"
import { drainActionRuns } from "../../src/actions"
import { attachProductionStorage } from "../../src/branch-mode/production"
import { productionConnectorOf } from "../../src/connectors/execution"
import { bindDurablePrimitiveExecution } from "../../src/execution/primitive"
import { createTestSixb } from "../../src/testing"
import { createTestActionExecution } from "../../src/testing/action-execution"
import {
  callbackUrl,
  connectAccount,
  createHarness,
  encryptionKey,
  managementCommand,
  seedConnectorActors,
} from "../connector-connections.fixture"
import { branchable, openHere } from "../helpers/branchable"
import { createTestRuntimeDeps } from "../test-runtime-deps"

// A writeback its request runs for real on a branch (`simulate: false`), in a process on the
// branch as production starts one: `tests/branch-mode.test.ts` runs this file. Production's storage
// holds the connection; the branch's is a storage of its own, as a real branch's is.

const PROJECT_ID = "project"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("externalId", "string"),
  ],
})

/**
 * Production connected `account-a` to the project's `social` slot. The branch is opened on a
 * storage of its own: handed production's, or not.
 */
async function realBranch(
  options: {
    readonly reachesProduction?: boolean
    readonly owners?: readonly ("project" | "user")[]
  } = {}
) {
  const production = createHarness(options.owners === undefined ? {} : { owners: options.owners })
  const { authorizationId } = await connectAccount(production)

  const calls = { tokens: [] as string[], effects: 0 }
  const sendInvoice = defineAction("sendInvoice")
    .on(Invoice)
    .params({})
    .writeback(async ({ sixb }) => {
      const client = await sixb.connector(production.connector, {
        owner: { type: "project" },
        slot: "social",
      })
      calls.tokens.push((await client.token()).accessToken)
      return { externalId: `qb_${client.accountId}` as string }
    })
    .simulate(({ simulated }) => ({ externalId: simulated.id("inv") }))
    .edits(({ objects, subject, writeback }) => {
      objects(Invoice).byId(subject.primaryId).update({ externalId: writeback.externalId })
    })
    .effects(() => {
      calls.effects += 1
    })

  const branchStorage = new InMemoryStorage()
  // The branch's people are production's: the copy brings them along.
  await seedConnectorActors(branchStorage, PROJECT_ID, production.now())
  const host = new SixbHost(
    await openHere({
      ...createTestRuntimeDeps(),
      id: PROJECT_ID,
      ontology: [Invoice],
      actions: [sendInvoice],
      connectors: [production.connector],
      connectorConnections: { encryptionKey },
      storage: branchable(production.storage, branchStorage),
      lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
      blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
      onError: () => {},
    })
  )
  expect(host.branch).not.toBeNull()
  // What createSixb() does on a branch.
  if (options.reachesProduction !== false) attachProductionStorage(host, production.storage)

  const sixb = createTestSixb(host)
  await sixb.objects(Invoice).upsert({ properties: { id: "inv-1" } })
  const request = (simulate?: false) =>
    sixb.objects(Invoice).requestAction({
      id: "inv-1",
      action: sendInvoice,
      params: {},
      ...(simulate === undefined ? {} : { simulate }),
    })

  return { host, sixb, production, authorizationId, branchStorage, calls, request }
}

/** In production, one person connects their own account to their `default` slot. */
async function connectOwnAccount(production: ReturnType<typeof createHarness>, userId: string) {
  // The harness signs user-a in as session-a, and user-b as session-b.
  const command = managementCommand(`session-${userId.slice(-1)}`, {
    principalId: userId,
    manage: false,
  })
  const owner = { type: "user", id: userId } as const
  const started = await production.process.startAuthorization(command, production.connector.id, {
    owner,
    slot: "default",
    redirectUri: callbackUrl,
  })
  const { authorizationId } = await production.process.completeAuthorization(
    command,
    production.connector.id,
    {
      state: new URL(started.authorizationUrl).searchParams.get("state")!,
      code: "authorization-code",
      redirectUri: callbackUrl,
    }
  )
  await production.process.selectAccount(command, production.connector.id, {
    authorizationId,
    accountId: "account-a",
    owner,
    slot: "default",
  })
}

describe("a writeback its request runs for real on a branch", () => {
  // Guard check: drop the `requested === false` case from `runWritebackPhase`
  // (`actions/run/writeback.ts`): `.simulate()` answers, and no token is read.
  test("calls through production's connection, which production refreshes", async () => {
    const { host, sixb, production, branchStorage, calls, request } = await realBranch()

    const run = await request(false)
    await drainActionRuns(host, 5_000)

    expect(run.status).toBe("succeeded")
    expect(run.simulate).toBe(false)
    expect(run.writeback).toMatchObject({
      status: "succeeded",
      result: { externalId: "qb_account-a" },
    })
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.externalId).toBe("qb_account-a")

    // The token production issued had expired: production's grant was refreshed, in production.
    expect(production.counts().refreshCount).toBe(1)
    expect(calls.tokens).toEqual(["rotated-access-1"])

    // Effects are skipped on a branch, and the branch keeps nothing of the connection.
    const recorded = await host.storage.actionRuns?.getById({ projectId: PROJECT_ID, id: run.id })
    expect(recorded?.effects?.status).toBe("skipped")
    expect(calls.effects).toBe(0)
    const kept = await branchStorage.connectorConnections.listConnections({
      projectId: PROJECT_ID,
      connectorId: production.connector.id,
    })
    expect(kept).toEqual([])
  })

  test("is the request's alone: without it, .simulate() answers and nothing is called", async () => {
    const { production, calls, request } = await realBranch()

    const run = await request()

    expect(run.writeback).toMatchObject({ status: "simulated", source: "declared" })
    expect(calls.tokens).toEqual([])
    expect(production.counts().refreshCount).toBe(0)
  })

  // Guard check: return the branch's own connectors when `productionConnectorOf` finds none: the
  // run fails on the connector gate instead, which says nothing of what to do.
  test("fails, saying why, on a branch that does not reach production's connectors", async () => {
    const { calls, request } = await realBranch({ reachesProduction: false })

    const run = await request(false)

    expect(run.status).toBe("failed")
    expect(run.error).toMatchObject({ code: "branch.refused" })
    expect(run.error?.message).toContain("does not reach production's connectors")
    expect(calls.tokens).toEqual([])
  })

  // The branch's connector code refreshes production's expired token. A bug in it is the branch's:
  // production's connection must come out of it as it went in. Guard check: drop `borrowed: true`
  // from `reachProductionConnectors` (`runtime/host.ts`): production's grant needs reauthorization.
  test("fails alone when its refresh fails, and leaves production's connection as it was", async () => {
    const { production, authorizationId, calls, request } = await realBranch()
    production.setRefreshError(new TypeError("Cannot read properties of undefined"))

    const run = await request(false)

    expect(run.status).toBe("failed")
    expect(calls.tokens).toEqual([])
    const authorization = await production.connectionStorage.getAuthorization({
      projectId: PROJECT_ID,
      connectorId: production.connector.id,
      authorizationId,
    })
    expect(authorization?.status).toBe("active")
    expect(authorization?.credentialMutation).toBeUndefined()

    // Production refreshes it on its next call, with its own code.
    production.setRefreshError(undefined)
    const client = await production.service.connectConnection(production.connector, {
      owner: { type: "project" },
      slot: "social",
    })
    expect(((await client.token()) as { accessToken: string }).accessToken).toBe("rotated-access-2")
  })

  // Only a writeback its request runs for real reaches production's connectors: any other call
  // on the branch is refused, though the branch can reach them. Guard check: return
  // `production?.() ?? service` in `createConnectorRuntime` (`connectors/execution.ts`).
  test("is the only call that reaches production's connectors", async () => {
    const { host, production } = await realBranch()
    const executions = host.storage.executions!
    const executionId = await createTestActionExecution(executions, {
      projectId: PROJECT_ID,
      actionId: "sendInvoice",
      runId: "run-trusted",
    })
    const execution = await executions.getById({ projectId: PROJECT_ID, id: executionId })
    const { sixb } = bindDurablePrimitiveExecution(host, {
      execution: execution!,
      primitive: { kind: "action", id: "sendInvoice", runId: "run-trusted" },
    })

    const refused = await (async () =>
      sixb.connector(production.connector, { owner: { type: "project" }, slot: "social" }))().catch(
      (error) => error
    )

    expect(refused).toMatchObject({ code: "branch.refused" })
    expect(production.counts().refreshCount).toBe(0)
  })

  // Guard check: create the production runtime with `{ ...execution, requestedBy: undefined }` in
  // `createConnectorRuntime` (`connectors/execution.ts`), as for a run no one requested: Ben's run
  // opens Ada's connection.
  test("opens only what its requester opens in production", async () => {
    const { host, production } = await realBranch({ owners: ["project", "user"] })
    const ada = { type: "user", id: "user-a" } as const
    await connectOwnAccount(production, ada.id)

    const productionRun = async (requestedBy: { readonly type: "user"; readonly id: string }) => {
      const runId = `run-${requestedBy.id}`
      const executions = host.storage.executions!
      const executionId = await createTestActionExecution(executions, {
        projectId: PROJECT_ID,
        actionId: "sendInvoice",
        runId,
        requestedBy,
      })
      const execution = await executions.getById({ projectId: PROJECT_ID, id: executionId })
      const { sixb } = bindDurablePrimitiveExecution(host, {
        execution: execution!,
        primitive: { kind: "action", id: "sendInvoice", runId },
      })
      const connector = productionConnectorOf(sixb.connector)!
      return (async () => connector(production.connector, { owner: ada, slot: "default" }))()
    }

    expect((await productionRun(ada)).accountId).toBe("account-a")
    const refused = await productionRun({ type: "user", id: "user-b" }).catch((error) => error)
    expect(refused).toBeInstanceOf(AuthorizationError)
  })
})
