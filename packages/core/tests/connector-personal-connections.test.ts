import { describe, expect, test } from "bun:test"
import {
  AuthorizationError,
  can,
  col,
  defineConnector,
  defineDataset,
  defineGroup,
  defineRole,
  defineSync,
  resolveAuthorizationContext,
  type Sixb,
  SixbHost,
} from "../src"
import { getSandboxConnectionTokenAccess } from "../src/connectors/connections/internal"
import { ConnectorService } from "../src/connectors/service"
import type { AuthorizablePrincipal, TrustedPrimitiveRef } from "../src/execution"
import { bindDurablePrimitiveExecution } from "../src/execution/primitive"
import {
  claimTestRun,
  createTestActionExecution,
  createTestAutomaticWorkflowExecution,
  createTestSixb,
  queueTestSyncRun,
  startTestRun,
} from "../src/testing"
import {
  callbackUrl,
  connectAccount,
  createHarness,
  encryptionKey,
  expectSixbError,
  managementCommand,
  projectOwner,
  rejectionOf,
  requireConnectionProcess,
  seedConnectorActors,
} from "./connector-connections.fixture"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const connectorId = "social"
const userOwner = (id: string) => ({ type: "user", id }) as const
// The harness seeds user-a and user-b. "another-session" signs user-a in again, with can.manage.
const sessions = { "user-a": "session-a", "user-b": "session-b" } as const
type User = keyof typeof sessions
type PersonalConnector = ReturnType<typeof createHarness>["connector"]
const member = (id: User) => managementCommand(sessions[id], { principalId: id, manage: false })
const manager = () => managementCommand("another-session", { principalId: "user-a" })

/** One person authorizes with their own account and fills one of their slots. */
async function connectOwn(
  harness: ReturnType<typeof createHarness>,
  userId: User,
  slot = "default"
) {
  const command = member(userId)
  const started = await harness.process.startAuthorization(command, connectorId, {
    owner: userOwner(userId),
    slot,
    redirectUri: callbackUrl,
  })
  const { authorizationId } = await harness.process.completeAuthorization(command, connectorId, {
    state: new URL(started.authorizationUrl).searchParams.get("state")!,
    code: "authorization-code",
    redirectUri: callbackUrl,
  })
  return harness.process.selectAccount(command, connectorId, {
    authorizationId,
    accountId: "account-a",
    owner: userOwner(userId),
    slot,
  })
}

const oneAccount = () => [{ id: "account-a", label: "Account A" }]

/** One person starts the browser flow for their own `default` slot. */
function startOwnRun(harness: ReturnType<typeof createHarness>, userId: User) {
  return harness.process.startConnectionRun(member(userId), connectorId, {
    owner: userOwner(userId),
    slot: "default",
    redirectUri: callbackUrl,
    returnTo: "https://app.test/connections",
  })
}

/** The provider redirects back to the callback, which needs no session. */
function finishOwnRun(
  harness: ReturnType<typeof createHarness>,
  started: Awaited<ReturnType<typeof startOwnRun>>
) {
  return harness.process.callbackProcess.completeConnectionRun({
    state: new URL(started.authorizationUrl).searchParams.get("state")!,
    code: "authorization-code",
    redirectUri: callbackUrl,
    callbackBinding: started.callbackBinding.secret,
  })
}

/** Suspended in storage, as an admin or the directory would. */
function suspend(harness: ReturnType<typeof createHarness>, userId: User) {
  return harness.storage.auth.suspendUserAndRevokeSessions({
    projectId: "project",
    userId,
    suspendedAt: harness.now(),
  })
}

async function runStatus(harness: ReturnType<typeof createHarness>, runId: string) {
  const run = await harness.connectionStorage.getConnectionRun({
    projectId: "project",
    connectorId,
    runId,
  })
  return run?.status
}

function listConnections(harness: ReturnType<typeof createHarness>) {
  return harness.connectionStorage.listConnections({ projectId: "project", connectorId })
}

describe("personal connector connections", () => {
  test("defineConnector checks who may own an OAuth connector's connections", () => {
    const { adapter } = createHarness().connector
    expect(defineConnector("m365", adapter).owners).toBeUndefined()
    expect(defineConnector("m365", adapter, { owners: ["user"] }).owners).toEqual(["user"])
    for (const owners of [[], ["user", "user"], ["team"]]) {
      expect(() => defineConnector("m365", adapter, { owners: owners as never })).toThrow(
        'owners must list "project", "user" or both'
      )
    }
    const defineAny = defineConnector as (...args: unknown[]) => unknown
    expect(() =>
      defineAny("static", { type: "static", connect: () => ({}) }, { owners: ["user"] })
    ).toThrow("has no OAuth connections to own")
  })

  test("a member connects their own account and sees only their own", async () => {
    const harness = createHarness({ owners: ["project", "user"] })
    const ada = await connectOwn(harness, "user-a")
    const ben = await connectOwn(harness, "user-b")

    expect(ada).toMatchObject({ owner: userOwner("user-a"), status: "connected" })
    expect(ben).toMatchObject({ owner: userOwner("user-b"), status: "connected" })
    const ids = async (command: ReturnType<typeof member>) =>
      (await harness.process.listConnections(command, connectorId)).map(({ id }) => id).sort()
    expect(await ids(member("user-a"))).toEqual([ada.id])
    expect(await ids(member("user-b"))).toEqual([ben.id])
    expect(await ids(manager())).toEqual([ada.id, ben.id].sort())
  })

  test("a member can't fill the project's slot or someone else's", async () => {
    const harness = createHarness({ owners: ["project", "user"] })
    const start = (owner: typeof projectOwner | ReturnType<typeof userOwner>) =>
      rejectionOf(
        harness.process.startAuthorization(member("user-a"), connectorId, {
          owner,
          slot: "default",
          redirectUri: callbackUrl,
        })
      )

    const forProject = await start(projectOwner)
    expect(forProject).toBeInstanceOf(AuthorizationError)
    expect((forProject as AuthorizationError).grantKey).toBe("manage:connector:social")
    expect(await start(userOwner("user-b"))).toBeInstanceOf(AuthorizationError)
  })

  test("a person's grant never fills a project slot", async () => {
    // Removal proof: return early from assertAuthorizationOwner; both project slots fill.
    const harness = createHarness({ owners: ["project", "user"] })
    const ada = await connectOwn(harness, "user-a")
    const grant = await harness.connectionStorage.getAuthorizationByConnectionId({
      projectId: "project",
      connectorId,
      connectionId: ada.id,
    })

    // Ada manages the connector, so only the grant's owner stops her.
    expectSixbError(
      await rejectionOf(
        harness.process.addConnection(manager(), connectorId, {
          fromConnectionId: ada.id,
          owner: projectOwner,
          slot: "shared",
        })
      ),
      "connector.operation_conflict"
    )
    expectSixbError(
      await rejectionOf(
        harness.process.selectAccount(manager(), connectorId, {
          authorizationId: grant!.id,
          accountId: "account-a",
          owner: projectOwner,
          slot: "shared",
        })
      ),
      "connector.operation_conflict"
    )

    // Her own second slot can still share it.
    expect(
      await harness.process.addConnection(member("user-a"), connectorId, {
        fromConnectionId: ada.id,
        owner: userOwner("user-a"),
        slot: "work",
      })
    ).toMatchObject({ owner: userOwner("user-a"), slot: "work" })
  })

  test("only the owner reconnects or revokes; a manager can disconnect", async () => {
    const harness = createHarness({ owners: ["user"] })
    const ben = await connectOwn(harness, "user-b")

    // Someone else's connection reads as missing.
    expect(await harness.process.disconnect(member("user-a"), connectorId, ben.id)).toBeNull()
    expectSixbError(
      await rejectionOf(
        harness.process.startReauthorization(member("user-a"), connectorId, ben.id, {
          redirectUri: callbackUrl,
          returnTo: "https://app.test/connections",
        })
      ),
      "connector.not_found"
    )
    expectSixbError(
      await rejectionOf(harness.process.revokeConnection(member("user-a"), connectorId, ben.id)),
      "connector.not_found"
    )

    // A manager sees it, but reconnecting would make them act as Ben.
    expect(
      await rejectionOf(
        harness.process.startReauthorization(manager(), connectorId, ben.id, {
          redirectUri: callbackUrl,
          returnTo: "https://app.test/connections",
        })
      )
    ).toBeInstanceOf(AuthorizationError)
    expect(await harness.process.disconnect(manager(), connectorId, ben.id)).toMatchObject({
      id: ben.id,
      status: "disconnected",
    })
  })

  test("the owner disconnects their own connection", async () => {
    const harness = createHarness({ owners: ["user"] })
    const ada = await connectOwn(harness, "user-a")

    expect(await harness.process.disconnect(member("user-a"), connectorId, ada.id)).toMatchObject({
      status: "disconnected",
    })
  })

  // Removal proof: pass an empty list from accountsConnectedElsewhere; the first revocation is
  // told the account is gone, and Microsoft deletes the subscription the other slot still uses.
  test("revoking one grant tells the connector which accounts other grants keep connected", async () => {
    const harness = createHarness({ owners: ["user"] })
    const work = await connectOwn(harness, "user-a", "work")
    const home = await connectOwn(harness, "user-a", "default")

    await harness.process.revokeConnection(member("user-a"), connectorId, work.id)
    await harness.process.revokeConnection(member("user-a"), connectorId, home.id)

    expect(harness.revocations()).toEqual([
      { connectedAccountIds: ["account-a"] },
      { connectedAccountIds: [] },
    ])
  })

  test("a project-only connector still requires can.manage", async () => {
    // Removal proof: let assertConnectorConnectionCommandAccess admit everyone; the member lists.
    const harness = createHarness()
    const listed = await rejectionOf(harness.process.listConnections(member("user-a"), connectorId))
    expect(listed).toBeInstanceOf(AuthorizationError)

    expectSixbError(
      await rejectionOf(
        harness.process.startAuthorization(manager(), connectorId, {
          owner: userOwner("user-a"),
          slot: "default",
          redirectUri: callbackUrl,
        })
      ),
      "connector.configuration_invalid"
    )
  })

  test("a personal-only connector refuses project connections", async () => {
    const harness = createHarness({ owners: ["user"] })
    expectSixbError(
      await rejectionOf(
        harness.process.startAuthorization(manager(), connectorId, {
          owner: projectOwner,
          slot: "default",
          redirectUri: callbackUrl,
        })
      ),
      "connector.configuration_invalid"
    )
  })

  test("syncs read every personal connection", async () => {
    const harness = createHarness({ owners: ["user"] })
    const ada = await connectOwn(harness, "user-a")

    expect(
      (await harness.service.listExecutionConnections(harness.connector)).map(({ id, owner }) => ({
        id,
        owner,
      }))
    ).toEqual([{ id: ada.id, owner: userOwner("user-a") }])
  })
})

/** Ada (user-a) connects account-a and Ben (user-b) account-b, each in their own `default` slot. */
async function connectAdaAndBen(
  harness: ReturnType<typeof createHarness>,
  dependencies: ReturnType<typeof createTestRuntimeDeps>,
  projectId: string
): Promise<void> {
  await seedConnectorActors(dependencies.storage, projectId, new Date("2026-08-19T12:00:00.000Z"))
  const process = requireConnectionProcess(
    new ConnectorService(projectId, [harness.connector], {
      branch: null,
      storage: dependencies.storage,
      credentialProtector: harness.protector,
    })
  )
  for (const [userId, accountId] of [
    ["user-a", "account-a"],
    ["user-b", "account-b"],
  ] as const) {
    const command = managementCommand(sessions[userId], {
      principalId: userId,
      manage: false,
      projectId,
    })
    const started = await process.startAuthorization(command, connectorId, {
      owner: userOwner(userId),
      slot: "default",
      redirectUri: callbackUrl,
    })
    const { authorizationId } = await process.completeAuthorization(command, connectorId, {
      state: new URL(started.authorizationUrl).searchParams.get("state")!,
      code: "authorization-code",
      redirectUri: callbackUrl,
    })
    await process.selectAccount(command, connectorId, {
      authorizationId,
      accountId,
      owner: userOwner(userId),
      slot: "default",
    })
  }
}

/** A manager fills the project's slot, beside Ada's and Ben's. */
async function connectProjectAccount(
  harness: ReturnType<typeof createHarness>,
  dependencies: ReturnType<typeof createTestRuntimeDeps>,
  projectId: string
): Promise<void> {
  const process = requireConnectionProcess(
    new ConnectorService(projectId, [harness.connector], {
      branch: null,
      storage: dependencies.storage,
      credentialProtector: harness.protector,
    })
  )
  const command = managementCommand("another-session", { principalId: "user-a", projectId })

  const started = await process.startAuthorization(command, connectorId, {
    owner: projectOwner,
    slot: "default",
    redirectUri: callbackUrl,
  })
  const { authorizationId } = await process.completeAuthorization(command, connectorId, {
    state: new URL(started.authorizationUrl).searchParams.get("state")!,
    code: "authorization-code",
    redirectUri: callbackUrl,
  })
  await process.selectAccount(command, connectorId, {
    authorizationId,
    accountId: "account-b",
    owner: projectOwner,
    slot: "default",
  })
}

describe("personal connections in actions and workflows", () => {
  const projectId = "default"

  /** Ada connects account-a and Ben account-b, each in their own `default` slot. */
  async function personalHost() {
    const harness = createHarness({ owners: ["user"] })
    const dependencies = createTestRuntimeDeps()
    await connectAdaAndBen(harness, dependencies, projectId)

    const host = new SixbHost({
      ontology: [],
      connectors: [harness.connector],
      connectorConnections: { encryptionKey },
      ...dependencies,
    })
    const { executions } = dependencies.storage
    const bind = async (executionId: string, primitive: TrustedPrimitiveRef) => {
      const execution = await executions.getById({ projectId, id: executionId })
      if (!execution) throw new Error(`Expected execution '${executionId}'.`)
      return bindDurablePrimitiveExecution(host, { execution, primitive }).sixb
    }
    let runs = 0

    return {
      host,
      harness,
      storage: dependencies.storage,
      connector: harness.connector,
      /** An action run on behalf of `requestedBy`, or of no one. */
      async action(requestedBy?: AuthorizablePrincipal) {
        const primitive = { kind: "action", id: "categorize", runId: `run-${++runs}` } as const
        const executionId = await createTestActionExecution(executions, {
          projectId,
          actionId: primitive.id,
          runId: primitive.runId,
          ...(requestedBy === undefined ? {} : { requestedBy }),
        })
        return bind(executionId, primitive)
      },
      /** A workflow an event started: no one requested it. */
      async eventWorkflow() {
        const primitive = { kind: "workflow", id: "classify", runId: `run-${++runs}` } as const
        const executionId = await createTestAutomaticWorkflowExecution(executions, {
          projectId,
          workflowId: primitive.id,
          runId: primitive.runId,
        })
        return bind(executionId, primitive)
      },
    }
  }

  const open = (sixb: Sixb, connector: PersonalConnector, userId: User) =>
    // The guard throws before the connection is read; an async wrapper makes both a rejection.
    (async () => sixb.connector(connector, { owner: userOwner(userId), slot: "default" }))()

  test("a person's own run opens their own connection", async () => {
    const { action, connector } = await personalHost()

    const ada = await open(await action(userOwner("user-a")), connector, "user-a")
    const ben = await open(await action(userOwner("user-b")), connector, "user-b")
    expect([ada.accountId, ben.accountId]).toEqual(["account-a", "account-b"])
  })

  test("a run someone else requested can't open a person's connection", async () => {
    // Removal proof: return early from assertPersonalConnectionRequester; Ben opens Ada's account.
    const { action, connector } = await personalHost()

    const others: AuthorizablePrincipal[] = [
      userOwner("user-b"),
      { type: "serviceAccount", id: "service-a" },
    ]
    for (const requestedBy of others) {
      const refused = await rejectionOf(open(await action(requestedBy), connector, "user-a"))
      expect(refused).toBeInstanceOf(AuthorizationError)
      expect((refused as AuthorizationError).grantKey).toBe("connection:connector:social")
    }
  })

  test("a run no one requested picks the owner from its data", async () => {
    const { action, eventWorkflow, connector } = await personalHost()

    expect((await open(await eventWorkflow(), connector, "user-a")).accountId).toBe("account-a")
    expect((await open(await action(), connector, "user-b")).accountId).toBe("account-b")
  })

  // Removal proof: return true from mayUsePersonalConnection; Ada's own run lists Ben's account.
  test("listing connections follows the same rule as opening one", async () => {
    const { action, eventWorkflow, connector } = await personalHost()
    // Listed by connection id, which is random here; sorted by account to compare.
    const listed = async (sixb: Sixb) =>
      (
        await Promise.all(
          (await sixb.connector.connections(connector).list()).map(async (handle) => [
            handle.connection.owner,
            (await handle.client()).accountId,
          ])
        )
      ).sort((left, right) => String(left[1]).localeCompare(String(right[1])))

    expect(await listed(await eventWorkflow())).toEqual([
      [userOwner("user-a"), "account-a"],
      [userOwner("user-b"), "account-b"],
    ])
    expect(await listed(await action(userOwner("user-a")))).toEqual([
      [userOwner("user-a"), "account-a"],
    ])
    expect(await listed(await action({ type: "serviceAccount", id: "service-a" }))).toEqual([])

    const byAccount = await (
      await eventWorkflow()
    ).connector
      .connections(connector)
      .forAccount("account-b")
    expect(byAccount.map(({ connection }) => connection.owner)).toEqual([userOwner("user-b")])
  })

  test("a person without a connection in that slot reads as not found", async () => {
    const { eventWorkflow, connector } = await personalHost()
    const sixb = await eventWorkflow()

    const missing = expectSixbError(
      await rejectionOf(sixb.connector(connector, { owner: userOwner("user-a"), slot: "work" })),
      "connector.not_found"
    )
    expect(missing.message).toContain("user 'user-a' in slot 'work'")
  })

  // Removal proof: return the connected records from `listExecutionConnections` unfiltered.
  test("syncs never read a suspended person's connections", async () => {
    const harness = createHarness({ owners: ["user"] })
    await connectOwn(harness, "user-a")
    const ben = await connectOwn(harness, "user-b")
    // Suspended in storage alone, as if the revocation that follows a suspension never ran.
    await harness.storage.auth.suspendUserAndRevokeSessions({
      projectId: "project",
      userId: "user-a",
      suspendedAt: harness.now(),
    })

    const read = await harness.service.listExecutionConnections(harness.connector)
    expect(read.map(({ id }) => id)).toEqual([ben.id])
  })

  // Removal proof: drop the first `isSuspended` check from `complete`; the exchange runs.
  test("a connection started before a suspension doesn't finish after it", async () => {
    const harness = createHarness({ owners: ["user"], discover: oneAccount })
    const started = await startOwnRun(harness, "user-a")
    await suspend(harness, "user-a")

    await finishOwnRun(harness, started)

    expect(harness.counts().exchangeCount).toBe(0)
    expect(await runStatus(harness, started.runId)).toBe("failed")
    expect(await listConnections(harness)).toEqual([])
  })

  // Removal proof: drop the `revokeIfSuspended` call from `complete`; the new grant stays active.
  test("a suspension during the exchange still revokes the new grant", async () => {
    const harness: ReturnType<typeof createHarness> = createHarness({
      owners: ["user"],
      discover: oneAccount,
      async exchange() {
        await suspend(harness, "user-a")
        return { accessToken: "access", refreshToken: "refresh", scopes: ["accounts.read"] }
      },
    })
    const started = await startOwnRun(harness, "user-a")

    await finishOwnRun(harness, started)

    const [connection] = await listConnections(harness)
    expect(connection?.status).toBe("disconnected")
    expect(harness.counts().revokeCount).toBe(1)
  })

  // Removal proof: drop the `withoutSuspendedOwners` check from `connectConnection`.
  test("actions never open a suspended person's connection", async () => {
    const harness = createHarness({ owners: ["user"] })
    await connectOwn(harness, "user-a")
    await connectOwn(harness, "user-b")
    // Suspended in storage alone, as if the provider had refused the revocation.
    await harness.storage.auth.suspendUserAndRevokeSessions({
      projectId: "project",
      userId: "user-a",
      suspendedAt: harness.now(),
    })
    const open = (userId: User) =>
      harness.service.connectConnection(harness.connector, {
        owner: userOwner(userId),
        slot: "default",
      })

    const refused = expectSixbError(
      await rejectionOf(open("user-a")),
      "connector.authorization_invalid"
    )
    expect(refused.message).toContain("suspended member")
    expect((await open("user-b")).accountId).toBe("account-a")
  })

  // A sandbox may work as the project's bot for a member without a connection. Removal proof: check
  // the connection before its owner in `requireReadableConnection`; the first two read as not found.
  test("a suspended or unknown member, or an unregistered connector, never reads as not connected", async () => {
    const harness = createHarness({ owners: ["user"] })
    await suspend(harness, "user-a")
    const selector = { owner: userOwner("user-a"), slot: "default" }

    expectSixbError(
      await rejectionOf(harness.service.connectConnection(harness.connector, selector)),
      "connector.authorization_invalid"
    )

    // An ID gone stale or mistyped, which restoring a member would not fix.
    const unknown = expectSixbError(
      await rejectionOf(
        harness.service.connectConnection(harness.connector, {
          owner: { type: "user", id: "user-gone" },
          slot: "default",
        })
      ),
      "connector.authorization_invalid"
    )
    expect(unknown.message).toContain("user 'user-gone': the project has no such member")

    const unregistered = defineConnector("elsewhere", harness.connector.adapter, {
      owners: ["user"],
    })
    const refused = expectSixbError(
      await rejectionOf(harness.service.connectConnection(unregistered, selector)),
      "connector.configuration_invalid"
    )
    expect(refused.message).toContain("'elsewhere' is not registered in this project")
  })

  test("a suspension revokes the person's own grants and nobody else's", async () => {
    const harness = createHarness({ owners: ["project", "user"] })
    const ada = await connectOwn(harness, "user-a")
    const ben = await connectOwn(harness, "user-b")
    // user-a authorized the project's connection too; it stays, since the project owns it.
    const { connection: project } = await connectAccount(harness)

    await harness.service.revokeUserConnections("user-a")
    // Again, as a retried suspension would: an already revoked grant is not revoked twice.
    await harness.service.revokeUserConnections("user-a")

    expect(harness.counts().revokeCount).toBe(1)
    const statuses = Object.fromEntries(
      (await harness.process.listConnections(manager(), connectorId)).map((connection) => [
        connection.id,
        connection.status,
      ])
    )
    expect(statuses[ben.id]).toBe("connected")
    expect(statuses[project.id]).toBe("connected")
    expect(statuses[ada.id]).not.toBe("connected")
    expect(
      (await harness.service.listExecutionConnections(harness.connector)).map(({ id }) => id)
    ).toEqual([ben.id, project.id].sort())
  })

  test("a grant the provider won't revoke fails the call, for the suspension to log", async () => {
    const harness = createHarness({ owners: ["user"] })
    await connectOwn(harness, "user-a")
    harness.setRevokeError(new Error("provider unreachable"))

    const error = await rejectionOf(harness.service.revokeUserConnections("user-a"))
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).message).toBe(
      "[Sixb] 1 connector grants of user 'user-a' could not be revoked."
    )
  })

  test("sandbox connection token access enforces personal ownership, suspension, and revision invalidation", async () => {
    // Removal proof: skip assertPersonalConnectionRequester in registerSandboxConnectionTokenAccess,
    // or create a fresh ConnectorTokenSource per get() so invalidate() loses its rejected revision.
    const { host, harness, storage, connector } = await personalHost()
    const tokens = getSandboxConnectionTokenAccess(host)!

    for (const requestedBy of [
      userOwner("user-b"),
      { type: "serviceAccount", id: "service-a" } as const,
    ]) {
      expect(() =>
        tokens({
          connector,
          selector: { owner: userOwner("user-a"), slot: "default" },
          requestedBy,
        })
      ).toThrow(AuthorizationError)
    }

    const adaSource = tokens({
      connector,
      selector: { owner: userOwner("user-a"), slot: "default" },
      requestedBy: userOwner("user-a"),
    })
    const first = await adaSource.get()
    expect(first.accessToken).toContain("access")
    const refreshesAfterInitialRead = harness.counts().refreshCount

    first.invalidate()
    const refreshed = await adaSource.get()
    expect(harness.counts().refreshCount).toBe(refreshesAfterInitialRead + 1)
    expect(refreshed.accessToken).not.toBe(first.accessToken)

    await storage.auth.suspendUserAndRevokeSessions({
      projectId,
      userId: "user-a",
      suspendedAt: harness.now(),
    })
    const suspended = expectSixbError(
      await rejectionOf(adaSource.get()),
      "connector.authorization_invalid"
    )
    expect(suspended.message).toContain("suspended member")
  })
})

describe("sync runs people request", () => {
  const projectId = "default"
  const rows = defineDataset("raw.social.rows", { schema: [col("id", "string")] })
  const members = defineGroup("members")
  const managers = defineGroup("managers")

  async function syncHost(
    options: { readonly projectConnection?: boolean; readonly noAccount?: boolean } = {}
  ) {
    const harness = createHarness({
      owners: options.projectConnection ? ["project", "user"] : ["user"],
    })
    const dependencies = createTestRuntimeDeps()
    if (options.noAccount) {
      await seedConnectorActors(
        dependencies.storage,
        projectId,
        new Date("2026-08-19T12:00:00.000Z")
      )
    } else {
      await connectAdaAndBen(harness, dependencies, projectId)
    }
    if (options.projectConnection) await connectProjectAccount(harness, dependencies, projectId)
    const inbox = defineSync("inbox", { mode: "append" })
      .from(harness.connector)
      .read(() => [])
      .intoDataset(rows)
    const host = new SixbHost({
      ontology: [],
      datasets: [rows],
      connectors: [harness.connector],
      syncs: [inbox],
      groups: [members, managers],
      roles: [
        defineRole("inbox.runner", { grantedTo: [members, managers], grants: [can.run(inbox)] }),
        defineRole("social.manager", {
          grantedTo: [managers],
          grants: [can.manage(harness.connector)],
        }),
      ],
      connectorConnections: { encryptionKey },
      ...dependencies,
    })
    const connections = await dependencies.storage.connectorConnections.listConnections({
      projectId,
      connectorId,
    })
    const connectionOf = (userId: User | "project") => {
      const found = connections.find(({ owner }) =>
        userId === "project"
          ? owner.type === "project"
          : owner.type === "user" && owner.id === userId
      )
      if (!found) throw new Error(`Expected ${userId}'s connection.`)
      return found.id
    }
    const sixbAs = (userId: User, group: typeof members | typeof managers) =>
      createTestSixb(host, {
        authorization: resolveAuthorizationContext({
          principal: { type: "user", id: userId },
          groupIds: [group.id],
          roles: host.definitions.security.listResolvedRoles(),
        }),
      })
    const as = (userId: User, group: typeof members | typeof managers) =>
      sixbAs(userId, group).syncs
    return { host, inbox, as, sixbAs, connectionOf, storage: dependencies.storage }
  }

  /** One run of each kind, Ben's the latest: the project's, one that reads none, Ada's, Ben's. */
  async function runHistory() {
    const host = await syncHost({ projectConnection: true })
    const queue = (id: string, minute: number, owner?: User | "project") =>
      queueTestSyncRun(host.storage, {
        id,
        projectId,
        syncId: host.inbox.id,
        ...(owner === undefined ? {} : { connectionId: host.connectionOf(owner) }),
        datasetId: rows.id,
        mode: "append",
        queuedAt: new Date(`2026-08-19T13:0${minute}:00.000Z`),
      })

    await queue("project-run", 1, "project")
    await queue("whole-run", 2)
    await queue("ada-run", 3, "user-a")
    await queue("ben-run", 4, "user-b")

    return {
      ...host,
      ada: host.as("user-a", members).runs,
      manager: host.as("user-a", managers).runs,
    }
  }

  const runIds = (result: { readonly runs: readonly { id: string }[] }) =>
    result.runs.map(({ id }) => id)

  const runConnections = (result: { readonly runs: readonly { connectionId?: string }[] }) =>
    result.runs.map(({ connectionId }) => connectionId).sort()

  // Removal proof: return true from mayRequestConnectionRun; Ada's request runs Ben's account too.
  test("a member runs their own connection, and a manager runs everyone's", async () => {
    const { inbox, as, connectionOf } = await syncHost()

    expect(runConnections(await as("user-a", members).request({ syncId: inbox.id }))).toEqual([
      connectionOf("user-a"),
    ])
    expect(runConnections(await as("user-a", managers).request({ syncId: inbox.id }))).toEqual(
      [connectionOf("user-a"), connectionOf("user-b")].sort()
    )
  })

  test("a member can't name someone else's connection", async () => {
    const { inbox, as, connectionOf } = await syncHost()
    const ada = as("user-a", members)

    const refused = await rejectionOf(
      ada.request({ syncId: inbox.id, connectionId: connectionOf("user-b") })
    )
    expect(String(refused)).toContain("has no connection")
    expect(
      runConnections(await ada.request({ syncId: inbox.id, connectionId: connectionOf("user-a") }))
    ).toEqual([connectionOf("user-a")])
  })

  // Removal proof: drop the no-account branch from requestSyncRun; the request queues nothing,
  // and the dataset pipelines read is never created.
  test("with no account connected, a request runs once, reading none", async () => {
    const { inbox, as } = await syncHost({ noAccount: true })

    const { runs } = await as("user-a", members).request({ syncId: inbox.id })

    expect(runs).toMatchObject([{ syncId: inbox.id, created: true }])
    expect(runs[0]?.connectionId).toBeUndefined()
  })

  // Removal proof: drop `joinQueuedRun` from requestSyncRun; each request queues its own run.
  test("requests for one connection join its queued run", async () => {
    const { inbox, as, connectionOf } = await syncHost()
    const ada = as("user-a", members)
    const request = () => ada.request({ syncId: inbox.id, connectionId: connectionOf("user-a") })

    const [first, second] = [await request(), await request()]
    expect(second.runs[0]?.runId).toBe(first.runs[0]?.runId)
    expect(second.runs[0]?.created).toBe(false)
  })

  // Removal proof: make `findRequestedRun` (src/workers/run-admission.ts) ignore a join. The
  // retry then finds no run under its id and nothing queued, and queues a second run.
  test("a request retried after the run it joined started gets that run back", async () => {
    const { inbox, as, connectionOf, storage } = await syncHost()
    const ada = as("user-a", members)
    const request = (runId: string, commitMessage?: string) =>
      ada.request({ syncId: inbox.id, connectionId: connectionOf("user-a"), runId, commitMessage })

    await request("import-1")
    expect((await request("import-2")).runs).toMatchObject([{ runId: "import-1", created: false }])
    await startTestRun(storage.syncRuns, { projectId, id: "import-1" })

    expect((await request("import-2")).runs).toMatchObject([{ runId: "import-1", created: false }])
    expect((await storage.syncRuns.list({ projectId })).runs.map(({ id }) => id)).toEqual([
      "import-1",
    ])

    // The run id asked for one run: asked again for something else, it is refused.
    expect(String(await rejectionOf(request("import-2", "another import")))).toContain(
      "Sync run 'import-2' already exists with a different request payload"
    )
  })

  // Removal proof: drop the `mayRunConnection` filter from accounts.list; Ada sees Ben's account.
  test("a connector's accounts list what each person may see, with their latest runs", async () => {
    const { inbox, as, connectionOf } = await syncHost()
    const ada = as("user-a", members)
    const {
      runs: [queued],
    } = await ada.request({ syncId: inbox.id })

    expect(await ada.accounts.list(connectorId)).toMatchObject([
      { connection: { id: connectionOf("user-a") }, latestRuns: [{ id: queued?.runId }] },
    ])
    const everyone = await as("user-a", managers).accounts.list(connectorId)
    expect(everyone.map(({ connection }) => connection.id).sort()).toEqual(
      [connectionOf("user-a"), connectionOf("user-b")].sort()
    )
    expect(everyone.find(({ connection }) => connection.id === connectionOf("user-b"))).toEqual({
      connection: expect.objectContaining({ id: connectionOf("user-b") }),
      latestRuns: [],
    })
  })

  // Removal proof: leave `accountsRead` out of `runs.day`. Ada's account, which nobody can mend once
  // it is gone, keeps the sync failing for the rest of the day.
  test("a sync fails for the accounts it still reads, not one that was disconnected", async () => {
    const { inbox, sixbAs, connectionOf, storage } = await syncHost()
    const { syncs, runs } = sixbAs("user-a", managers)
    for (const id of ["user-a", "user-b"] as const) {
      await syncs.request({ syncId: inbox.id, connectionId: connectionOf(id), runId: id })
      const { execution } = await claimTestRun(storage.syncRuns, { projectId, id })
      await storage.syncRuns.finish({
        projectId,
        id,
        executionToken: execution.token,
        status: "failed",
        rowsRead: 0,
        error: {
          code: "sync.execution_failed",
          message: "Sync execution failed.",
          retryable: false,
          at: new Date().toISOString(),
        },
      })
    }
    const today = async () => (await runs.day("sync")).definitions[0]
    expect((await today())?.failing).toMatchObject({ inARow: 1 })

    await storage.connectorConnections.disconnectConnection({
      projectId,
      connectorId,
      connectionId: connectionOf("user-a"),
    })
    expect((await today())?.failing).toMatchObject({ runId: "user-b" })
    await storage.auth.suspendUserAndRevokeSessions({
      projectId,
      userId: "user-b",
      suspendedAt: new Date(),
    })

    // Its history still counts them.
    expect(await today()).toMatchObject({ total: 2, failed: 2 })
    expect(await today()).not.toHaveProperty("failing")
  })

  // Removal proof: return true from `seesConnection`; Ada reads Ben's sync status.
  test("a person reads their own connection's sync status, not someone else's", async () => {
    const { inbox, as, connectionOf } = await syncHost()
    const ben = as("user-b", members)
    const {
      runs: [queued],
    } = await ben.request({ syncId: inbox.id })

    expect(await ben.accounts.latestRuns(connectorId, connectionOf("user-b"))).toMatchObject([
      { id: queued?.runId, syncId: inbox.id, status: "queued" },
    ])
    expect(
      await as("user-a", members).accounts.latestRuns(connectorId, connectionOf("user-b"))
    ).toEqual([])
    expect(
      await as("user-a", managers).accounts.latestRuns(connectorId, connectionOf("user-b"))
    ).toHaveLength(1)
  })

  // Removal proof: drop `visibleConnectionIds` from `runs.list`; Ada lists Ben's run.
  test("a member lists the project's runs and their own, not a colleague's", async () => {
    const { inbox, ada, manager } = await runHistory()

    const listed = await ada.list({ syncId: inbox.id })
    expect(runIds(listed)).toEqual(["ada-run", "whole-run", "project-run"])
    expect(listed.total).toBe(3)
    expect(runIds(await ada.list())).toEqual(["ada-run", "whole-run", "project-run"])

    expect(runIds(await manager.list({ syncId: inbox.id }))).toEqual([
      "ben-run",
      "ada-run",
      "whole-run",
      "project-run",
    ])
  })

  // Removal proof: drop the `hidden` check from `runs.getById`; Ada reads Ben's run.
  test("a member can't read a colleague's run by its id", async () => {
    const { ada, manager } = await runHistory()

    expect(await ada.getById("ben-run")).toBeNull()
    expect(await ada.getById("ada-run")).toMatchObject({ id: "ada-run" })
    expect(await ada.getById("project-run")).toMatchObject({ id: "project-run" })
    expect(await ada.getById("whole-run")).toMatchObject({ id: "whole-run" })

    expect(await manager.getById("ben-run")).toMatchObject({ id: "ben-run" })
  })

  // Removal proof: drop `visibleConnectionIds` from `runs.listLatest`; Ada's latest run is Ben's.
  test("a sync's latest run is the latest one the member sees", async () => {
    const { inbox, ada, manager } = await runHistory()

    expect(runIds(await ada.listLatest([inbox.id]))).toEqual(["ada-run"])
    expect(runIds(await manager.listLatest([inbox.id]))).toEqual(["ben-run"])
  })

  // Removal proof: return `events` from `withoutHiddenSyncRuns` unfiltered; Ada reads Ben's failure.
  test("a member reads the run events of the project's connection and their own", async () => {
    const { host, inbox, sixbAs, connectionOf } = await syncHost({ projectConnection: true })
    const finished = (runId: string, owner?: User | "project") => ({
      type: "sync.run.finished" as const,
      payload: {
        syncId: inbox.id,
        runId,
        ...(owner === undefined ? {} : { connectionId: connectionOf(owner) }),
        status: "failed" as const,
        error: {
          code: "sync.execution_failed" as const,
          message: `The provider refused ${runId}.`,
          retryable: false,
          at: "2026-08-19T13:00:00.000Z",
        },
      },
    })

    await host.events.append({
      events: [
        finished("project-run", "project"),
        finished("whole-run"),
        finished("ada-run", "user-a"),
        finished("ben-run", "user-b"),
      ],
    })

    const readBy = async (group: typeof members | typeof managers) => {
      const events = await sixbAs("user-a", group).events.read({ types: ["sync.run.finished"] })
      return events.map((event) => (event.topic === "syncs" ? event.payload.runId : event.type))
    }

    expect(await readBy(members)).toEqual(["project-run", "whole-run", "ada-run"])
    expect(await readBy(managers)).toEqual(["project-run", "whole-run", "ada-run", "ben-run"])
  })
})
