import { describe, expect, setSystemTime, test } from "bun:test"
import type { KernelOperation } from "../execution/types"
import type { AuthStorage } from "../storage/auth"
import type {
  CreateExecutionInput,
  ExecutionRecord,
  ExecutionStorage,
  TrustedPrimitiveKind,
} from "../storage/executions"
import type { ShareGrantStorage } from "../storage/share-grants"
import type { ShareSessionStorage } from "../storage/share-sessions"
import type { Storage } from "../storage/types"
import type { WorkflowRunStorage } from "../storage/workflow-runs"
import { claimTestRun } from "./run-claim"

export type ExecutionStorageContractStorage = Storage & {
  readonly auth: AuthStorage
  readonly executions: ExecutionStorage
  readonly shareGrants: ShareGrantStorage
  readonly shareSessions: ShareSessionStorage
}

export interface ExecutionStorageContractSuiteOptions<
  TStorage extends ExecutionStorageContractStorage = ExecutionStorageContractStorage,
> {
  /** Factory that returns one isolated, migrated storage bundle for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "execution-contract"
const createdAt = new Date("2026-06-01T12:00:00.000Z")
const expiresAt = new Date("2027-06-01T12:00:00.000Z")

/** Runs the immutable execution-ledger contract against one complete storage provider. */
export function runExecutionStorageContractSuite<TStorage extends ExecutionStorageContractStorage>(
  label: string,
  options: ExecutionStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("captures memberships once and inherits them independently of current authority", async () => {
      // Removal proof: skip prepareExecutionRecord's membership capture or parent inheritance.
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        for (const groupId of ["support", "finance"]) {
          await storage.auth.groupMemberships.upsert({
            projectId,
            userId: "user-one",
            groupId,
            source: "manual",
          })
        }
        const parent = await storage.executions.create({
          ...principalRequest({ id: "parent" }),
          requesterGroupIds: undefined,
        })
        expect(parent.requesterGroupIds).toEqual(["finance", "support"])
        await storage.auth.groupMemberships.remove({
          projectId,
          userId: "user-one",
          groupId: "finance",
        })
        const childInput = trustedPrimitive("child", {
          source: { type: "execution", executionId: parent.id },
          correlationId: parent.correlationId,
        })
        const child = await storage.executions.create({
          ...childInput,
          requesterGroupIds: undefined,
        })
        expect(child.requesterGroupIds).toEqual(["finance", "support"])
        ;(child.requesterGroupIds as string[]).push("mutated")
        await expect(
          storage.executions.getById({ projectId, id: child.id })
        ).resolves.toMatchObject({ requesterGroupIds: ["finance", "support"] })
        await expect(
          storage.executions.create({
            ...childInput,
            id: "wrong-groups",
            requesterGroupIds: ["support"],
          })
        ).rejects.toMatchObject({ code: "invalid_parent_execution" })
        const next = await storage.executions.create({
          ...principalRequest({ id: "next" }),
          requesterGroupIds: undefined,
        })
        expect(next.requesterGroupIds).toEqual(["support"])
      })
    })

    test("creates a batch as one create each would, and refuses one already there", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        const parent = await storage.executions.create(principalRequest({ id: "batch-parent" }))
        const inputs = ["batch-1", "batch-2", "batch-3"].map((id) =>
          trustedPrimitive(id, {
            source: { type: "execution", executionId: parent.id },
            correlationId: parent.correlationId,
          })
        )

        const created = await storage.executions.createMany(inputs)
        expect(created.map((execution) => execution.id)).toEqual(["batch-1", "batch-2", "batch-3"])
        for (const execution of created) {
          expect(await storage.executions.getById({ projectId, id: execution.id })).toMatchObject({
            requesterGroupIds: parent.requesterGroupIds,
            source: { type: "execution", executionId: parent.id },
          })
        }

        const again = await storage.executions
          .createMany([inputs[0] as (typeof inputs)[number]])
          .catch((error: unknown) => error)
        expect(again).toBeInstanceOf(Error)
      })
    })

    test("round-trips every durable executor and authority shape", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        await seedSharedSession(storage)

        const records = [
          principalRequest({
            id: "principal-request",
            credential: { type: "session", id: "session-user" },
          }),
          principalRequest({
            id: "service-request",
            principal: { type: "serviceAccount", id: "service-one" },
            credential: { type: "accessToken", id: "token-service" },
          }),
          disabledRequest("disabled-request"),
          delegatedRequest("delegated-request"),
          ...trustedPrimitiveKinds.map((kind) => trustedPrimitive(`${kind}-execution`, {}, kind)),
          agentExecution("agent-execution"),
          kernelExecution("kernel-execution"),
          // Reproduce by leaving `artifacts.transcribeMedia` out of a provider's migration.
          kernelExecution("media-execution", {
            type: "artifacts.transcribeMedia",
            digest: `sha256:${"a".repeat(64)}`,
          }),
          // Reproduce by leaving `agents.indexTurns` out of a provider's migration.
          kernelExecution("turns-execution", { type: "agents.indexTurns", threadId: "thr_1" }),
          // Reproduce by leaving `storage.createBranch` out of a provider's migration.
          kernelExecution("branch-execution", { type: "storage.createBranch", copyId: "copy_1" }),
          // Reproduce by leaving `ontology.migrate` out of a provider's migration.
          kernelExecution("migrate-execution", { type: "ontology.migrate", runId: "run-1" }),
          scriptExecution("script-execution"),
        ] as const

        for (const input of records) {
          const creationStartedAt = new Date()
          const created = await storage.executions.create(input)
          const { createdAt: persistedAt, ...persistedInput } = created
          expect(persistedInput).toEqual({
            ...input,
            requesterGroupIds: input.requesterGroupIds ?? [],
          })
          expect(Number.isFinite(persistedAt.getTime())).toBe(true)
          expect(persistedAt.getTime()).toBeGreaterThanOrEqual(creationStartedAt.getTime())
          expect(
            await storage.executions.getById({ projectId: input.projectId, id: input.id })
          ).toEqual(created)
        }

        const first = await storage.executions.getById({ projectId, id: "principal-request" })
        if (!first || first.authorizationRef.type !== "principal") {
          throw new Error("Expected principal execution fixture")
        }
        const persisted = structuredClone(first)
        ;(first.authorizationRef.principal as { id: string }).id = "mutated"
        first.createdAt.setUTCFullYear(2000)
        expect(await storage.executions.getById({ projectId, id: first.id })).toEqual(persisted)
      })
    })

    test("keeps execution identity immutable and project-scoped", async () => {
      await withStorage(async (storage) => {
        const first = disabledRequest("shared-id")
        await storage.executions.create(first)

        await expect(storage.executions.create(first)).rejects.toMatchObject({
          code: "duplicate_execution",
        })

        const otherProject = disabledRequest("shared-id", "execution-contract-other")
        await expect(storage.executions.create(otherProject)).resolves.toMatchObject({
          projectId: otherProject.projectId,
        })
        expect(
          await storage.executions.getById({ projectId: "missing-project", id: first.id })
        ).toBeNull()

        const backdated = await storage.executions.create({
          ...disabledRequest("caller-timestamp"),
          createdAt: new Date("2000-01-01T00:00:00.000Z"),
        } as CreateExecutionInput)
        expect(backdated.createdAt.getUTCFullYear()).not.toBe(2000)
      })
    })

    test("admits exactly one concurrent create for an execution id", async () => {
      await withStorage(async (storage) => {
        const input = disabledRequest("concurrent-id")
        const results = await Promise.allSettled([
          storage.executions.create(input),
          storage.executions.create(input),
        ])

        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
        const [rejected] = results.filter((result) => result.status === "rejected")
        expect(rejected?.reason).toMatchObject({ code: "duplicate_execution" })
      })
    })

    test("rejects non-durable sources and executor-authority mismatches", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)

        const invalidInputs: readonly CreateExecutionInput[] = [
          {
            ...disabledRequest("queue-source"),
            source: { type: "queue", queue: "actions", jobId: "job-1" },
          } as unknown as CreateExecutionInput,
          {
            ...disabledRequest("wrong-request-source"),
            source: { type: "http", requestId: "different-request" },
          },
          {
            ...disabledRequest("principal-missing-requester"),
            authorizationRef: {
              type: "principal",
              principal: { type: "user", id: "user-one" },
            },
          },
          {
            ...trustedPrimitive("untrusted-primitive"),
            authorizationRef: { type: "disabled" },
          },
          {
            ...agentExecution("user-agent"),
            authorizationRef: {
              type: "principal",
              principal: { type: "user", id: "user-one" },
            },
          },
          {
            ...kernelExecution("requested-kernel"),
            requestedBy: { type: "user", id: "user-one" },
          },
          {
            ...scriptExecution("requested-script"),
            requestedBy: { type: "user", id: "user-one" },
          },
          {
            ...scriptExecution("other-run-script"),
            authorizationRef: { type: "script", runId: "script-another-run" },
          },
          {
            ...scriptExecution("http-script"),
            source: { type: "http", requestId: "request-http-script" },
          },
          { ...scriptExecution("escaping-script"), source: { type: "script", path: "../x.ts" } },
          { ...scriptExecution("absolute-script"), source: { type: "script", path: "/x.ts" } },
          {
            ...trustedPrimitive("script-sourced-primitive"),
            source: { type: "script", path: "scripts/fix.ts" },
          },
        ]

        for (const input of invalidInputs) {
          await expect(storage.executions.create(input)).rejects.toMatchObject({
            code: "invalid_input",
          })
        }
      })
    })

    test("requires every principal and verifies credential ownership", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        await seedSharedSession(storage)

        await expect(
          storage.executions.create(
            principalRequest({
              id: "missing-principal",
              principal: { type: "user", id: "unknown-user" },
            })
          )
        ).rejects.toMatchObject({ code: "missing_principal" })

        await expect(
          storage.executions.create({
            ...delegatedRequest("missing-shared-session"),
            authorizationRef: {
              type: "delegated",
              delegation: {
                kind: "share",
                grantId: "grant-one",
                sessionId: "missing-shared-session",
              },
            },
          })
        ).rejects.toMatchObject({ code: "missing_credential" })

        await expect(
          storage.executions.create({
            ...delegatedRequest("wrong-shared-grant"),
            authorizationRef: {
              type: "delegated",
              delegation: {
                kind: "share",
                grantId: "grant-two",
                sessionId: "share-session-one",
              },
            },
          })
        ).rejects.toMatchObject({ code: "invalid_credential" })

        await expect(
          storage.executions.create(
            principalRequest({
              id: "missing-session",
              credential: { type: "session", id: "missing-session" },
            })
          )
        ).rejects.toMatchObject({ code: "missing_credential" })

        await expect(
          storage.executions.create(
            principalRequest({
              id: "wrong-session-owner",
              credential: { type: "session", id: "session-other" },
            })
          )
        ).rejects.toMatchObject({ code: "invalid_credential" })

        await expect(
          storage.executions.create({
            ...trustedPrimitive("missing-requester"),
            requestedBy: { type: "user", id: "unknown-user" },
          })
        ).rejects.toMatchObject({ code: "missing_principal" })
      })
    })

    test("requires children to preserve direct parent provenance", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        await storage.executions.create(principalRequest({ id: "parent" }))

        const validChild = trustedPrimitive("valid-child", {
          correlationId: "correlation-parent",
          source: { type: "execution", executionId: "parent" },
        })
        const storedChild = await storage.executions.create(validChild)
        expect(storedChild).toMatchObject({
          source: { type: "execution", executionId: "parent" },
        })
        expect(storedChild).not.toHaveProperty("parentExecutionId")

        const invalidChildren: readonly [CreateExecutionInput, string][] = [
          [
            trustedPrimitive("missing-parent", {
              source: { type: "execution", executionId: "unknown-parent" },
            }),
            "missing_parent_execution",
          ],
          [
            trustedPrimitive("wrong-correlation", {
              correlationId: "different-correlation",
              source: { type: "execution", executionId: "parent" },
            }),
            "invalid_parent_execution",
          ],
          [
            trustedPrimitive("wrong-requester", {
              requestedBy: { type: "user", id: "user-other" },
              source: { type: "execution", executionId: "parent" },
            }),
            "invalid_parent_execution",
          ],
        ]

        for (const [input, code] of invalidChildren) {
          await expect(storage.executions.create(input)).rejects.toMatchObject({ code })
        }
      })
    })

    test("lists a session's roots in a window and everything they caused", async () => {
      // Removal proof: drop `parent_execution_id IS NULL` from a provider's root read; the Agent
      // execution, which copies the session, is listed twice.
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)
        await seedSharedSession(storage)

        const userRequest = (id: string) =>
          principalRequest({ id, credential: { type: "session", id: "session-user" } })

        await createAt(storage, -60_000, userRequest("before"))
        const root = await createAt(storage, 0, userRequest("root"))
        await createAt(storage, 1_000, childOf(root, trustedPrimitive("root-action")))
        await createAt(
          storage,
          2_000,
          principalRequest({
            id: "other-user",
            principal: { type: "user", id: "user-other" },
            credential: { type: "session", id: "session-other" },
          })
        )
        await createAt(storage, 3_000, delegatedRequest("shared"))
        await createAt(storage, 4_000, {
          ...childOf(root, agentExecution("root-agent")),
          authorizationRef: root.authorizationRef,
        })
        await createAt(storage, 10 * 60_000, userRequest("after"))
        // A descendant counts whenever it was created, after the window too.
        await createAt(
          storage,
          11 * 60_000,
          childOf(
            { id: "root-action", correlationId: root.correlationId },
            trustedPrimitive("late-workflow", {}, "workflow")
          )
        )

        const window = {
          projectId,
          from: new Date(createdAt.getTime() - 1_000),
          to: new Date(createdAt.getTime() + 5 * 60_000),
          limit: 10,
        }

        const user = await storage.executions.listBySession({
          ...window,
          session: { type: "user", id: "session-user" },
        })
        expect(user.truncated).toBe(false)
        expect(user.executions.map((execution) => execution.id)).toEqual([
          "root",
          "root-action",
          "root-agent",
          "late-workflow",
        ])
        expect(user.executions[0]).toEqual(root)

        const shared = await storage.executions.listBySession({
          ...window,
          session: { type: "share", id: "share-session-one" },
        })
        expect(shared.executions.map((execution) => execution.id)).toEqual(["shared"])

        // The session id is not a credential of any other kind.
        await expect(
          storage.executions.listBySession({
            ...window,
            session: { type: "share", id: "session-user" },
          })
        ).resolves.toEqual({ executions: [], truncated: false })
      })
    })

    test("bounds a session's executions, keeping roots and the earliest first", async () => {
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)

        for (const [index, id] of ["first", "second", "third"].entries()) {
          const root = await createAt(
            storage,
            index * 1_000,
            principalRequest({ id, credential: { type: "session", id: "session-user" } })
          )
          await createAt(storage, index * 1_000 + 500, childOf(root, trustedPrimitive(`${id}-run`)))
        }

        const list = (limit: number) =>
          storage.executions.listBySession({
            projectId,
            session: { type: "user", id: "session-user" },
            from: createdAt,
            to: new Date(createdAt.getTime() + 60_000),
            limit,
          })

        const roots = await list(2)
        expect(roots.truncated).toBe(true)
        expect(roots.executions.map((execution) => execution.id)).toEqual(["first", "second"])

        const partial = await list(4)
        expect(partial.truncated).toBe(true)
        expect(partial.executions).toHaveLength(4)
        expect(partial.executions.map((execution) => execution.id)).toEqual(
          expect.arrayContaining(["first", "second", "third"])
        )

        const all = await list(6)
        expect(all.truncated).toBe(false)
        expect(all.executions.map((execution) => execution.id)).toEqual([
          "first",
          "first-run",
          "second",
          "second-run",
          "third",
          "third-run",
        ])
      })
    })

    test("leaves out the runs a workflow node started, and what they caused, when asked", async () => {
      // Removal proof: drop the child-run condition from a provider's walk; the children fill the
      // limit, and the list is truncated.
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)

        const root = await createAt(storage, 0, sessionRequest("root"))
        const parent = await createAt(storage, 100, childOf(root, workflow("parent")))
        const children: ExecutionRecord[] = []
        for (const index of [1, 2, 3]) {
          const child = await createAt(
            storage,
            200 + index,
            childOf(parent, workflow(`child-${index}`))
          )
          await createAt(
            storage,
            300 + index,
            childOf(child, trustedPrimitive(`child-${index}-run`))
          )
          children.push(child)
        }
        await queueChildRuns(storage, parent, children)

        // What the workflow ran otherwise stays, a workflow its action started included.
        const action = await createAt(storage, 400, childOf(parent, trustedPrimitive("action")))
        await queueRun(storage, await createAt(storage, 500, childOf(action, workflow("nested"))))

        const later = await createAt(storage, 1_000, sessionRequest("later"))
        await queueRun(
          storage,
          await createAt(storage, 1_100, childOf(later, workflow("later-run")))
        )

        const withoutChildren = await listSession(storage, {
          limit: 6,
          excludeWorkflowChildren: true,
        })
        expect(withoutChildren.truncated).toBe(false)
        expect(withoutChildren.executions.map((execution) => execution.id)).toEqual([
          "root",
          "parent",
          "action",
          "nested",
          "later",
          "later-run",
        ])

        // Every other read still counts them.
        expect((await listSession(storage, { limit: 6 })).truncated).toBe(true)
      })
    })

    test("a workflow requested by a workflow's step stays in the session", async () => {
      // A step's `sixb` runs under its run's execution, so the run it requests sits below that
      // run's, as a child does, with no parent run. Removal proof: leave out every workflow under
      // a workflow's execution, as the first version of the option did; `requested` and what it
      // ran go missing.
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)

        const root = await createAt(storage, 0, sessionRequest("root"))
        const parent = await createAt(storage, 100, childOf(root, workflow("parent")))
        await queueRun(storage, parent)
        const requested = await createAt(storage, 200, childOf(parent, workflow("requested")))
        await queueRun(storage, requested)
        await createAt(storage, 300, childOf(requested, trustedPrimitive("requested-action")))

        const list = await listSession(storage, { limit: 10, excludeWorkflowChildren: true })
        expect(list.executions.map((execution) => execution.id)).toEqual([
          "root",
          "parent",
          "requested",
          "requested-action",
        ])
      })
    })

    test("lists everything executions caused, at any depth, each once", async () => {
      // Removal proof: make a provider's walk stop at the first level; `inner`, `inner-action` and
      // `grandchild` go missing. Make it `UNION ALL`; `inner-action` is listed twice.
      await withStorage(async (storage) => {
        await seedAuth(storage.auth)

        const root = await createAt(storage, 0, principalRequest({ id: "root" }))
        const sibling = await createAt(storage, 1_000, principalRequest({ id: "sibling" }))
        const child = await createAt(storage, 2_000, childOf(root, trustedPrimitive("child")))
        const inner = await createAt(storage, 3_000, childOf(child, trustedPrimitive("inner")))
        await createAt(storage, 4_000, childOf(inner, trustedPrimitive("inner-action")))
        await createAt(storage, 5_000, childOf(child, trustedPrimitive("grandchild")))
        await createAt(
          storage,
          6_000,
          childOf(root, trustedPrimitive("late-workflow", {}, "workflow"))
        )
        await createAt(storage, 7_000, childOf(sibling, trustedPrimitive("sibling-action")))

        const ids = async (executionIds: readonly string[]) =>
          (await storage.executions.listDescendants({ projectId, executionIds })).map(
            (execution) => execution.id
          )

        expect(await ids(["root"])).toEqual([
          "child",
          "grandchild",
          "inner",
          "inner-action",
          "late-workflow",
        ])
        // Asked about too, `inner` is not listed, and what it caused is listed once.
        expect(await ids(["root", "inner"])).toEqual([
          "child",
          "grandchild",
          "inner-action",
          "late-workflow",
        ])
        expect(await ids(["sibling", "inner"])).toEqual(["inner-action", "sibling-action"])
        expect(await ids(["grandchild", "unknown"])).toEqual([])
        expect(await ids([])).toEqual([])

        const listed = await storage.executions.listDescendants({
          projectId,
          executionIds: ["inner"],
        })
        expect(listed).toEqual([{ id: "inner-action", parentId: "inner" }])
        expect(
          await storage.executions.listDescendants({ projectId: "other", executionIds: ["root"] })
        ).toEqual([])
      })
    })

    test("participates in storage transactions and rollback", async () => {
      await withStorage(async (storage) => {
        await expect(
          storage.transaction(async (tx) => {
            await tx.executions.create(disabledRequest("rolled-back"))
            throw new Error("rollback")
          })
        ).rejects.toThrow("rollback")
        expect(await storage.executions.getById({ projectId, id: "rolled-back" })).toBeNull()

        await storage.transaction((tx) => tx.executions.create(disabledRequest("committed")))
        expect(await storage.executions.getById({ projectId, id: "committed" })).not.toBeNull()
      })
    })
  })
}

/** Creates an execution at `offsetMs` after the fixtures' creation time: storage stamps it. */
async function createAt(
  storage: ExecutionStorageContractStorage,
  offsetMs: number,
  input: CreateExecutionInput
): Promise<ExecutionRecord> {
  setSystemTime(new Date(createdAt.getTime() + offsetMs))
  try {
    return await storage.executions.create(input)
  } finally {
    setSystemTime()
  }
}

function sessionRequest(id: string): CreateExecutionInput {
  return principalRequest({ id, credential: { type: "session", id: "session-user" } })
}

function workflow(id: string): CreateExecutionInput {
  return trustedPrimitive(id, {}, "workflow")
}

/** `session-user`'s executions from the fixtures' creation time on. */
function listSession(
  storage: ExecutionStorageContractStorage,
  input: { readonly limit: number; readonly excludeWorkflowChildren?: boolean }
) {
  return storage.executions.listBySession({
    projectId,
    session: { type: "user", id: "session-user" },
    from: createdAt,
    to: new Date(createdAt.getTime() + 60_000),
    ...input,
  })
}

function requireWorkflowRuns(storage: ExecutionStorageContractStorage): WorkflowRunStorage {
  if (!storage.workflowRuns) {
    throw new Error("[Test] Workflow run storage is not configured for this suite.")
  }
  return storage.workflowRuns
}

function runIdOf(execution: ExecutionRecord): string {
  if (execution.executor.type !== "primitive") {
    throw new Error(`[Test] Execution '${execution.id}' runs no primitive.`)
  }
  return execution.executor.runId
}

/** Queues the run a workflow execution runs, as a request does: without a parent. */
async function queueRun(storage: ExecutionStorageContractStorage, execution: ExecutionRecord) {
  await requireWorkflowRuns(storage).queue({
    projectId,
    id: runIdOf(execution),
    executionId: execution.id,
    workflowId: "contract.workflow",
    input: {},
  })
}

/** Starts `parent`'s run, and queues `children` as the runs its node 1 started. */
async function queueChildRuns(
  storage: ExecutionStorageContractStorage,
  parent: ExecutionRecord,
  children: readonly ExecutionRecord[]
) {
  const runs = requireWorkflowRuns(storage)
  const parentRunId = runIdOf(parent)
  const parentNodeRunId = `${parentRunId}:node:1`

  await queueRun(storage, parent)
  const { execution } = await claimTestRun(runs, {
    projectId,
    id: parentRunId,
    definitionHashes: new Map([["contract.workflow", "contract-shape"]]),
  })
  await runs.nodes.start({
    projectId,
    id: parentNodeRunId,
    workflowRunId: parentRunId,
    workflowId: "contract.workflow",
    nodeIndex: 1,
    nodeType: "workflow",
    nodeId: "child",
    nodeKey: "child",
    input: {},
    executionToken: execution.token,
  })
  await runs.children.queue({
    projectId,
    parentRunId,
    parentNodeRunId,
    executionToken: execution.token,
    runs: children.map((child) => ({
      id: runIdOf(child),
      executionId: child.id,
      workflowId: "contract.workflow",
      input: {},
    })),
  })
}

function childOf(
  parent: Pick<ExecutionRecord, "id" | "correlationId">,
  input: CreateExecutionInput
): CreateExecutionInput {
  return {
    ...input,
    source: { type: "execution", executionId: parent.id },
    correlationId: parent.correlationId,
  }
}

async function seedAuth(auth: AuthStorage): Promise<void> {
  await auth.users.create({
    id: "user-one",
    projectId,
    email: "one@example.com",
    createdAt,
    updatedAt: createdAt,
  })
  await auth.users.create({
    id: "user-other",
    projectId,
    email: "other@example.com",
    createdAt,
    updatedAt: createdAt,
  })
  await auth.serviceAccounts.create({
    id: "service-one",
    projectId,
    name: "Service one",
    createdAt,
    updatedAt: createdAt,
  })
  await auth.sessions.create({
    id: "session-user",
    projectId,
    userId: "user-one",
    strategyId: "contract",
    tokenHash: "session-user-hash",
    createdAt,
    expiresAt,
  })
  await auth.sessions.create({
    id: "session-other",
    projectId,
    userId: "user-other",
    strategyId: "contract",
    tokenHash: "session-other-hash",
    createdAt,
    expiresAt,
  })
  await auth.accessTokens.create({
    id: "token-service",
    projectId,
    name: "Service token",
    kind: "serviceAccount",
    subject: { type: "serviceAccount", id: "service-one" },
    tokenHash: "service-token-hash",
    createdAt,
    expiresAt,
  })
}

async function seedSharedSession(storage: ExecutionStorageContractStorage): Promise<void> {
  for (const id of ["grant-one", "grant-two"] as const) {
    await storage.shareGrants.create({
      id,
      projectId,
      definitionId: "contract-share",
      target: { objectTypeId: "ContractObject", primaryId: id },
      issuedBy: { type: "user", id: "user-one" },
      authoritySnapshot: { version: 1, access: { grants: [] } },
      tokenHash: id === "grant-one" ? "a".repeat(64) : "b".repeat(64),
      destinationPath: `/contract/${id}`,
      createdAt,
      expiresAt,
    })
  }
  await storage.shareSessions.create({
    id: "share-session-one",
    projectId,
    grantId: "grant-one",
    tokenHash: "c".repeat(64),
    createdAt,
    expiresAt,
    absoluteExpiresAt: expiresAt,
  })
}

function principalRequest(input: {
  readonly id: string
  readonly principal?: { readonly type: "user" | "serviceAccount"; readonly id: string }
  readonly credential?:
    | { readonly type: "session"; readonly id: string }
    | { readonly type: "accessToken"; readonly id: string }
}): CreateExecutionInput {
  const principal = input.principal ?? ({ type: "user", id: "user-one" } as const)
  return {
    id: input.id,
    projectId,
    requestedBy: principal,
    requesterGroupIds: [],
    executor: { type: "request", requestId: `request-${input.id}` },
    source: { type: "http", requestId: `request-${input.id}` },
    correlationId: input.id === "parent" ? "correlation-parent" : `correlation-${input.id}`,
    authorizationRef: {
      type: "principal",
      principal,
      ...(input.credential === undefined ? {} : { credential: input.credential }),
    },
  }
}

function disabledRequest(id: string, inputProjectId = projectId): CreateExecutionInput {
  return {
    id,
    projectId: inputProjectId,
    requesterGroupIds: [],
    executor: { type: "request", requestId: `request-${id}` },
    source: { type: "http", requestId: `request-${id}` },
    correlationId: `correlation-${id}`,
    authorizationRef: { type: "disabled" },
  }
}

function delegatedRequest(id: string): CreateExecutionInput {
  return {
    id,
    projectId,
    executor: { type: "request", requestId: `request-${id}` },
    source: { type: "http", requestId: `request-${id}` },
    correlationId: `correlation-${id}`,
    authorizationRef: {
      type: "delegated",
      delegation: {
        kind: "share",
        grantId: "grant-one",
        sessionId: "share-session-one",
      },
    },
  }
}

function trustedPrimitive(
  id: string,
  overrides: Partial<Pick<CreateExecutionInput, "correlationId" | "requestedBy" | "source">> = {},
  kind: TrustedPrimitiveKind = "action"
): CreateExecutionInput {
  const runId = `run-${id}`
  return {
    id,
    projectId,
    requestedBy: { type: "user", id: "user-one" },
    requesterGroupIds: [],
    executor: { type: "primitive", kind, runId },
    source: trustedPrimitiveSource(kind, id),
    correlationId: `correlation-${id}`,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind, id: `contract.${kind}`, runId },
    },
    ...overrides,
  }
}

function trustedPrimitiveSource(
  kind: TrustedPrimitiveKind,
  id: string
): CreateExecutionInput["source"] {
  if (kind === "pipeline") {
    return { type: "schedule", eventId: `schedule-event-${id}` }
  }
  if (kind === "projection") {
    return {
      type: "datasetVersion",
      datasetId: "contract-dataset",
      versionId: `version-${id}`,
    }
  }
  if (kind === "webhook") {
    return { type: "webhook", deliveryId: `delivery-${id}` }
  }
  return { type: "event", eventId: `event-${id}` }
}

const trustedPrimitiveKinds = [
  "action",
  "pipeline",
  "projection",
  "sync",
  "webhook",
  "workflow",
] as const satisfies readonly TrustedPrimitiveKind[]

function agentExecution(id: string): CreateExecutionInput {
  return {
    id,
    projectId,
    requestedBy: { type: "user", id: "user-one" },
    requesterGroupIds: [],
    executor: { type: "agent", runId: `run-${id}` },
    source: { type: "execution", executionId: "principal-request" },
    correlationId: "correlation-principal-request",
    authorizationRef: {
      type: "principal",
      principal: { type: "serviceAccount", id: "service-one" },
    },
  }
}

function scriptExecution(id: string): CreateExecutionInput {
  return {
    id,
    projectId,
    executor: { type: "script", runId: `script-${id}` },
    requesterGroupIds: [],
    source: { type: "script", path: "scripts/fix-customers.ts" },
    correlationId: `correlation-${id}`,
    authorizationRef: { type: "script", runId: `script-${id}` },
  }
}

function kernelExecution(
  id: string,
  operation: KernelOperation = { type: "ontology.recover", recoveryId: `recovery-${id}` }
): CreateExecutionInput {
  return {
    id,
    projectId,
    executor: { type: "kernel", operation },
    requesterGroupIds: [],
    source: { type: "event", eventId: `event-${id}` },
    correlationId: `correlation-${id}`,
    authorizationRef: { type: "kernel", operation },
  }
}
