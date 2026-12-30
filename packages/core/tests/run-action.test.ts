import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import {
  type ActionDefinition,
  type ActionSubject,
  defineAction,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  link,
  type OntologySource,
  param,
  prop,
  type SixbErrorContext,
  SixbHost,
} from "../src"
import { type ActionRunHost, executeActionRun } from "../src/actions/run/execute"
import { translateActionPhaseError } from "../src/actions/run/normalize"
import { runAction } from "../src/actions/run/run-action"
import { ACTION_TIMEOUT_MS, ActionRunSignals } from "../src/actions/run/signals"
import type { ActionRunContext, PendingActionRun } from "../src/actions/run/types"
import { attachSixbErrorReporter, flushSixbErrors } from "../src/error-reporting/internal"
import { bindDurablePrimitiveExecution } from "../src/execution/primitive"
import {
  defineLanguageModel,
  type LanguageModel,
  type LanguageModelStreamEvent,
} from "../src/models"
import {
  type ActionRunParams,
  type ActionRunRecord,
  type StorageTransaction,
  StorageTransactionError,
  type StorageTransactionOptions,
} from "../src/storage"
import { decorateOperationScopedMethodForTesting } from "../src/storage/operation-scope"
import { createTestActionExecution, createTestSixb } from "../src/testing"

const Device = defineObjectType({
  id: "Device",
  name: "Device",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { required: true }),
    prop("status", "string"),
    prop("temperature", "double", {
      mode: "telemetry",
      semanticType: "Temperature",
    }),
  ],
  links: [link.ref("sensor", "Sensor", { cardinality: "one" })],
})

const Sensor = defineObjectType({
  id: "Sensor",
  name: "Sensor",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { required: true }),
  ],
})

interface DeviceObjectSet {
  upsert(input: { properties: Record<string, unknown> }): Promise<unknown>
  get(id: string): Promise<{ properties: Record<string, unknown> } | null>
}

function deviceObjects(sixb: ActionRunContext["sixb"]): DeviceObjectSet {
  return sixb.objects(Device)
}

function createSixb(
  actions: readonly ActionDefinition[],
  ontology: readonly OntologySource[] = [Device]
) {
  const host = new SixbHost({
    id: "action-run-tests",
    ontology,
    actions,
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  return { host, sixb: createTestSixb(host) }
}

async function createContext(
  host: ActionRunHost,
  run: PendingActionRun
): Promise<ActionRunContext> {
  const durableExecution = await host.storage.executions.getById({
    projectId: host.id,
    id: run.executionId,
  })
  if (!durableExecution) {
    throw new Error(`Action run '${run.id}' references missing execution '${run.executionId}'.`)
  }
  const primitive = {
    kind: "action" as const,
    id: run.actionId,
    runId: run.id,
  }
  const execution = bindDurablePrimitiveExecution(host, {
    execution: durableExecution,
    primitive,
  })
  return {
    id: host.id,
    branch: null,
    errorReporterHost: host,
    storage: host.storage,
    actionRunsStorage: host.storage.actionRuns!,
    ontologyMutations: execution.ontologyMutations,
    sixb: {
      models: execution.sixb.models,
      objects: execution.sixb.objects,
      actions: execution.sixb.actions,
      connector: execution.sixb.connector,
      blobs: execution.sixb.blobs,
      users: execution.sixb.users,
      shares: execution.sixb.shares,
    },
    actions: host.definitions.actions,
    user: null,
    requestedBy: execution.sixb.execution.requestedBy,
    artifactsAsRequester: execution.sixb.artifacts,
    client: undefined,
  }
}

/** The runs prepared on each host, as the request that created their execution holds them. */
const preparedRuns = new WeakMap<ActionRunHost, Map<string, PendingActionRun>>()

/** Create a run's execution, as the request that executes the run does first. */
async function prepareActionRun(
  host: ActionRunHost,
  input: {
    readonly id: string
    readonly actionId: string
    readonly subject: ActionSubject
    readonly params: ActionRunParams
  }
): Promise<PendingActionRun> {
  const run: PendingActionRun = {
    ...input,
    projectId: host.id,
    executionId: await createTestActionExecution(host.storage.executions, {
      projectId: host.id,
      actionId: input.actionId,
      runId: input.id,
    }),
    idempotencyKey: `action:${host.id}:${input.id}`,
  }
  const runs = preparedRuns.get(host) ?? new Map<string, PendingActionRun>()
  runs.set(run.id, run)
  preparedRuns.set(host, runs)
  return run
}

/**
 * Execute a prepared run as its request would, then run its effects to their end, and return the
 * run's stored record.
 */
async function executePreparedRun(input: {
  readonly host: ActionRunHost
  readonly runId: string
  readonly signal?: AbortSignal
}): Promise<ActionRunRecord> {
  const { host } = input
  const run = preparedRuns.get(host)?.get(input.runId)
  if (!run) throw new Error(`Action run '${input.runId}' was not prepared.`)
  const execution = await host.storage.executions.getById({
    projectId: host.id,
    id: run.executionId,
  })
  if (!execution) throw new Error(`Action run '${run.id}' has no execution.`)

  // Requested by trusted code, as a workflow requests a run: it reaches artifacts as the run does.
  const { sixb } = bindDurablePrimitiveExecution(host, {
    execution,
    primitive: { kind: "action", id: run.actionId, runId: run.id },
  })
  const outcome = await executeActionRun(host, {
    run,
    execution,
    signal: input.signal,
    user: null,
    artifactsAsRequester: sixb.artifacts,
  })
  await outcome.effects?.()
  const stored = await host.storage.actionRuns?.getById({ projectId: host.id, id: run.id })
  if (!stored) throw new Error(`Action run '${run.id}' was not recorded.`)
  return stored
}

/** The edit commit a run produced, or `null` when it committed nothing. */
async function findEditCommit(host: ActionRunHost, runId: string) {
  const commit = await host.storage.ontology.commits.getByOrigin({
    projectId: host.id,
    origin: { kind: "action", actionRunId: runId },
  })
  const result = commit?.result
  if (!result) return null
  if (result.kind !== "edit") {
    throw new Error(`Action run '${runId}' produced a ${result.kind} commit.`)
  }
  return result
}

/** Link `device-1` to `sensor-1`, as state the Action then reads. */
async function linkSensor(sixb: ReturnType<typeof createSixb>["sixb"]) {
  await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
  await sixb.objects.upsert("Sensor", { id: "sensor-1", name: "Sensor 1" })
  await sixb.objects.upsertLink("Device", "device-1", "sensor", {
    targetTypeId: "Sensor",
    targetId: "sensor-1",
  })
}

describe("runAction", () => {
  // Restore core's failure codec from HEAD to verify this stored-message assertion fails.
  test.each(["type", "missing"])(
    "stores a precise %s validation explanation without the rejected value",
    async (kind) => {
      const invalid = defineAction("invalidEdit")
        .params({})
        .edits(({ objects }) => {
          objects(Device).create({
            id: "device-secret",
            ...(kind === "type" ? { name: 42 } : {}),
          } as unknown as { id: string; name: string })
        })
      const { host } = createSixb([invalid])
      await prepareActionRun(host, {
        id: "invalid-edit",
        actionId: invalid.id,
        subject: { kind: "none" },
        params: {},
      })
      await executePreparedRun({ host, runId: "invalid-edit" })
      const run = await host.storage.actionRuns!.getById({ projectId: host.id, id: "invalid-edit" })
      expect(run?.status).toBe("failed")
      expect(run?.error?.message).toBe(
        kind === "type"
          ? "Action execution failed. Property Device.name must be a string."
          : "Action execution failed. Missing required property 'Device.name'."
      )
      expect(JSON.stringify(run?.error)).not.toContain("device-secret")
    }
  )

  test("rejects a durable run from another project", async () => {
    const count = defineAction("count")
      .params({})
      .writeback(() => {})
    const { host } = createSixb([count])
    const run = await prepareActionRun(host, {
      id: "act_stored",
      actionId: "count",
      subject: { kind: "none" },
      params: {},
    })
    const signals = new ActionRunSignals({ actionId: "count", runId: run.id })

    try {
      await expect(
        runAction({
          runtime: await createContext(host, run),
          run: { ...run, projectId: "other-project" },
          signals,
        })
      ).rejects.toMatchObject({
        code: "internal.unexpected",
        message:
          "[Sixb] Action run 'act_stored' belongs to project 'other-project', not 'action-run-tests'.",
        retryable: false,
        details: { actionId: "count", runId: "act_stored", durableProjectId: "other-project" },
      })
    } finally {
      signals.dispose()
    }
  })

  test("commits edits and stores a succeeded run", async () => {
    const setStatus = defineAction("setStatus")
      .on(Device)
      .params({ status: param("string") })
      .edits(({ objects, params, subject, signal }) => {
        expect(signal).toBeInstanceOf(AbortSignal)
        objects(Device).byId(subject.primaryId).update({ status: params.status })
      })

    const { host, sixb } = createSixb([setStatus])
    await sixb.objects.upsert("Device", {
      id: "device-1",
      name: "Device 1",
    })
    await prepareActionRun(host, {
      id: "act_1",
      actionId: "setStatus",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: { status: "ready" },
    })

    const result = await executePreparedRun({
      host,
      runId: "act_1",
    })

    expect(result.status).toBe("succeeded")
    const run = await host.storage.actionRuns!.getById({ projectId: host.id, id: "act_1" })
    expect(run?.status).toBe("succeeded")
    expect(run?.phase).toBe("commit")
    const commit = await findEditCommit(host, "act_1")
    expect(commit?.changes.objects.map((change) => [change.kind, change.ref.primaryId])).toEqual([
      ["updated", "device-1"],
    ])
    expect(Object.keys(commit?.changes.objects[0]?.propertyChanges ?? {})).toEqual(["status"])

    const updated = await deviceObjects(sixb).get("device-1")
    expect(updated?.properties.status).toBe("ready")
  })

  test("fails a run whose writeback throws before its edits commit, and reports it once", async () => {
    const originalError = new Error("external API failed")
    const failWriteback = defineAction("failWriteback")
      .on(Device)
      .params({})
      .writeback(() => {
        throw originalError
      })
      .edits(({ objects, subject }) => {
        objects(Device).byId(subject.primaryId).update({ status: "should-not-commit" })
      })
    const { host, sixb } = createSixb([failWriteback])
    const reports: Array<{ error: Error; context: SixbErrorContext }> = []
    const reporter = attachSixbErrorReporter(
      host,
      (error, context) => {
        reports.push({ error, context })
      },
      null
    )
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1", status: "old" })
    await prepareActionRun(host, {
      id: "act_fail",
      actionId: "failWriteback",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_fail" })
    await reporter.flush()

    if (result.status !== "failed") throw new Error(`Expected a failed run, got ${result.status}.`)
    expect(result.error).toMatchObject({
      code: "action.phase_failed",
      message: "Action execution failed.",
      retryable: false,
      details: { actionId: "failWriteback", runId: "act_fail", phase: "writeback" },
    })
    expect(result.writeback?.status).toBe("failed")
    expect(await findEditCommit(host, "act_fail")).toBeNull()
    expect((await deviceObjects(sixb).get("device-1"))?.properties.status).toBe("old")
    expect(reports).toHaveLength(1)
    expect(reports[0]?.error).toBe(originalError)
    expect(reports[0]?.context).toEqual({
      type: "run.failed",
      notificationId: `project:${host.id}:run:action:act_fail:failed:${result.error.at}`,
      projectId: host.id,
      occurredAt: result.error.at,
      runKind: "action",
      run: { runId: "act_fail", actionId: "failWriteback" },
      failure: result.error,
    })
  })

  test("exposes immutable blob operations inside action writeback", async () => {
    const persistPayload = defineAction("persistPayload")
      .params({})
      .writeback(async ({ sixb, signal }) => {
        const fileRef = await sixb.blobs.put({
          body: new TextEncoder().encode("action payload"),
          expectedSizeBytes: 14,
          signal,
          fileName: "payload.txt",
          mediaType: "text/plain",
        })
        const stat = await sixb.blobs.stat(fileRef.blobId)
        const content = await new Response(await sixb.blobs.open(fileRef.blobId)).text()

        return { fileRef, stat, content }
      })

    const { host } = createSixb([persistPayload])
    await prepareActionRun(host, {
      id: "act_blob",
      actionId: "persistPayload",
      subject: { kind: "none" },
      params: {},
    })

    const result = await executePreparedRun({
      host,
      runId: "act_blob",
    })

    expect(result.status).toBe("succeeded")
    const run = await host.storage.actionRuns!.getById({
      projectId: host.id,
      id: "act_blob",
    })
    expect(run?.writeback?.result).toMatchObject({
      content: "action payload",
      fileRef: {
        fileName: "payload.txt",
        mediaType: "text/plain",
        sizeBytes: 14,
      },
      stat: {
        sizeBytes: 14,
      },
    })
  })

  test("separates an independent create from a later managed patch", async () => {
    const createDevice = defineAction("createDevice")
      .params({ id: param("string"), name: param("string") })
      .edits(({ objects, params }) => {
        objects(Device).create({ id: params.id, name: params.name, status: "created" })
      })
    const renameDevice = defineAction("renameDevice")
      .params({ id: param("string"), name: param("string") })
      .edits(({ objects, params }) => {
        objects(Device).byId(params.id).update({ name: params.name, status: "updated" })
      })
    const { host, sixb } = createSixb([
      createDevice as ActionDefinition,
      renameDevice as ActionDefinition,
    ])

    await prepareActionRun(host, {
      id: "act_create",
      actionId: "createDevice",
      subject: { kind: "none" },
      params: { id: "device-1", name: "Device 1" },
    })
    const created = await executePreparedRun({
      host,
      runId: "act_create",
    })

    await prepareActionRun(host, {
      id: "act_rename",
      actionId: "renameDevice",
      subject: { kind: "none" },
      params: { id: "device-1", name: "Renamed Device" },
    })
    const updated = await executePreparedRun({
      host,
      runId: "act_rename",
    })

    expect(created.status).toBe("succeeded")
    expect(updated.status).toBe("succeeded")
    const commits = await Promise.all(
      ["act_create", "act_rename"].map((runId) => findEditCommit(host, runId))
    )
    expect(commits.map((commit) => commit?.changes.objects[0]?.kind)).toEqual([
      "created",
      "updated",
    ])
    expect((await deviceObjects(sixb).get("device-1"))?.properties).toMatchObject({
      id: "device-1",
      name: "Renamed Device",
      status: "updated",
    })

    const mutationEvents = await host.events.read({
      types: ["object.created", "object.updated"],
    })
    expect(mutationEvents.map((event) => event.type)).toEqual(["object.created", "object.updated"])
  })

  test("reassigns and clears a cardinality-one link from observed state", async () => {
    const observed: unknown[] = []
    const assignSensor = defineAction("assignSensor")
      .on(Device)
      .params({ sensorId: param("string") })
      .edits(async ({ objects, read, params, subject }) => {
        const device = objects(Device).byId(subject.primaryId)
        const current = await read
          .objects(Device)
          .byId(subject.primaryId)
          .listLinks(Device.l.sensor)
        observed.push(...current)
        for (const linkRow of current) {
          device.unlink(Device.l.sensor, {
            objectTypeId: Sensor.id,
            primaryId: linkRow.targetId,
          })
        }
        device.link(Device.l.sensor, { objectTypeId: Sensor.id, primaryId: params.sensorId })
      })
    const clearSensor = defineAction("clearSensor")
      .on(Device)
      .params({})
      .edits(async ({ objects, read, subject }) => {
        const device = objects(Device).byId(subject.primaryId)
        for (const linkRow of await read
          .objects(Device)
          .byId(subject.primaryId)
          .listLinks(Device.l.sensor)) {
          device.unlink(Device.l.sensor, {
            objectTypeId: Sensor.id,
            primaryId: linkRow.targetId,
          })
        }
      })
    const { host, sixb } = createSixb(
      [assignSensor as ActionDefinition, clearSensor as ActionDefinition],
      [Device, Sensor]
    )
    await linkSensor(sixb)
    await sixb.objects.upsert("Sensor", { id: "sensor-2", name: "Sensor 2" })

    await prepareActionRun(host, {
      id: "act_assign_sensor",
      actionId: "assignSensor",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: { sensorId: "sensor-2" },
    })
    expect(
      (
        await executePreparedRun({
          host,
          runId: "act_assign_sensor",
        })
      ).status
    ).toBe("succeeded")
    expect(observed).toMatchObject([
      { linkId: "sensor", targetTypeId: "Sensor", targetId: "sensor-1" },
    ])
    let links = await host.storage.objects.listLinks({
      projectId: host.id,
      objectTypeId: "Device",
      objectId: "device-1",
      linkId: "sensor",
    })
    expect(links).toHaveLength(1)
    expect(links[0]?.targetId).toBe("sensor-2")

    const assignmentEvents = await host.events.read({
      types: ["link.created", "link.deleted"],
    })
    expect(assignmentEvents.slice(-2).map((event) => event.type)).toEqual([
      "link.created",
      "link.deleted",
    ])

    await prepareActionRun(host, {
      id: "act_clear_sensor",
      actionId: "clearSensor",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })
    expect(
      (
        await executePreparedRun({
          host,
          runId: "act_clear_sensor",
        })
      ).status
    ).toBe("succeeded")
    links = await host.storage.objects.listLinks({
      projectId: host.id,
      objectTypeId: "Device",
      objectId: "device-1",
      linkId: "sensor",
    })
    expect(links).toEqual([])
  })

  test("reads typed telemetry histories in one action batch", async () => {
    const generateReport = defineAction("generateReport")
      .on(Device)
      .params({})
      .writeback(async ({ read, run, target }) => {
        const histories = await read.telemetry.historyBatch({
          series: [
            { objectId: "device-2", property: Device.p.temperature },
            { objectId: target.primaryId, property: Device.p.temperature },
            { objectId: "device-2", property: Device.p.temperature },
          ],
          from: new Date("2026-04-01T00:00:00.000Z"),
          to: run.startedAt,
          limitPerSeries: 2,
          order: "desc",
        })

        return {
          series: histories.map((history) => ({
            objectId: history.objectId,
            propertyId: history.property.id,
            values: history.points.map((point) => point.value),
            units: history.points.map((point) => point.unit ?? null),
          })),
        }
      })

    const { host, sixb } = createSixb([generateReport])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await sixb.objects.upsert("Device", { id: "device-2", name: "Device 2" })
    await sixb.objects.appendTelemetry("Device", [
      {
        id: "device-1",
        properties: { temperature: { value: 18, unit: "degreeCelsius" } },
        at: new Date("2026-04-02T08:00:00.000Z"),
      },
      {
        id: "device-1",
        properties: { temperature: { value: 19, unit: "degreeCelsius" } },
        at: new Date("2026-04-03T08:00:00.000Z"),
      },
      {
        id: "device-2",
        properties: { temperature: { value: 20, unit: "degreeCelsius" } },
        at: new Date("2026-04-02T08:00:00.000Z"),
      },
      {
        id: "device-2",
        properties: { temperature: { value: 21, unit: "degreeCelsius" } },
        at: new Date("2026-04-03T08:00:00.000Z"),
      },
      {
        id: "device-2",
        properties: { temperature: { value: 22, unit: "degreeCelsius" } },
        at: new Date("2026-04-04T08:00:00.000Z"),
      },
      {
        id: "device-2",
        properties: { temperature: { value: 99, unit: "degreeCelsius" } },
        at: new Date("2099-05-01T08:00:00.000Z"),
      },
    ])
    await prepareActionRun(host, {
      id: "act_report",
      actionId: "generateReport",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({
      host,
      runId: "act_report",
    })

    expect(result.status).toBe("succeeded")
    expect(result.writeback?.result).toEqual({
      series: [
        {
          objectId: "device-2",
          propertyId: "temperature",
          values: [22, 21],
          units: ["degreeCelsius", "degreeCelsius"],
        },
        {
          objectId: "device-1",
          propertyId: "temperature",
          values: [19, 18],
          units: ["degreeCelsius", "degreeCelsius"],
        },
        {
          objectId: "device-2",
          propertyId: "temperature",
          values: [22, 21],
          units: ["degreeCelsius", "degreeCelsius"],
        },
      ],
    })
  })

  // A writeback reads related objects to enrich its external payload, and a writeback that read
  // state and then called an external system cannot run again. When that state changed before the
  // commit, only edits and commit replay, with the same writeback value and a fresh read of current
  // state. Guard proof: in `commitOnce` (`actions/run/phases.ts`), compute `replayingEdits` as
  // `false` and validation runs again; create its `ActionReadRecorder` once for every attempt and
  // the replay conflicts on the same stale read until the run fails.
  test("replays only edits and commit when a writeback read changed before the commit", async () => {
    let validations = 0
    let writebacks = 0
    let edits = 0
    let duringExternalCall: (() => Promise<void>) | null = null
    const captureSensorName = defineAction("captureSensorName")
      .on(Device)
      .params({})
      .validate(() => {
        validations += 1
      })
      .writeback(async ({ read, target }) => {
        writebacks += 1
        const links = await read.objects(Device).byId(target.primaryId).listLinks(Device.l.sensor)
        const sensor = await read.objects(Sensor).byId(links[0].targetId).get()
        await duringExternalCall?.()
        return { sensorName: String(sensor?.properties.name ?? "unknown") }
      })
      .simulate(() => ({ sensorName: "simulated" }))
      .edits(({ objects, subject, writeback }) => {
        edits += 1
        objects(Device).byId(subject.primaryId).update({ status: writeback.sensorName })
      })

    const { host, sixb } = createSixb([captureSensorName], [Device, Sensor])
    await linkSensor(sixb)

    duringExternalCall = async () => {
      await sixb.objects.upsert("Sensor", { id: "sensor-1", name: "Renamed mid-run" })
    }

    await prepareActionRun(host, {
      id: "act_1",
      actionId: "captureSensorName",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_1" })

    expect(result.status).toBe("succeeded")
    expect(validations).toBe(1)
    expect(writebacks).toBe(1)
    expect(edits).toBe(2)
    const updated = await deviceObjects(sixb).get("device-1")
    expect(updated?.properties.status).toBe("Sensor 1")
  })

  // Returning `objectSet.query()` unwrapped from the core read facade commits the stale name in a
  // single attempt. Guard proof for the restart: rethrow every conflict from `commitWithReplay`
  // (`actions/run/phases.ts`) and the run fails with `action.read_conflict`.
  test("restarts from validation when a read conflict comes before the boundary", async () => {
    let validations = 0
    let edits = 0
    let beforeCommit: (() => Promise<void>) | null = null
    const summarize = defineAction("summarize")
      .params({})
      .validate(() => {
        validations += 1
      })
      .edits(async ({ objects, read }) => {
        edits += 1
        const { objects: devices } = await read.objects(Device).query().list()
        await beforeCommit?.()
        objects(Sensor).create({
          id: "summary",
          name: devices.map((device) => device.properties.name).join(", "),
        })
      })

    const { host, sixb } = createSixb([summarize], [Device, Sensor])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    beforeCommit = async () => {
      beforeCommit = null
      await sixb.objects.upsert("Device", { id: "device-1", name: "Renamed mid-run" })
    }

    await prepareActionRun(host, {
      id: "act_1",
      actionId: "summarize",
      subject: { kind: "none" },
      params: {},
    })
    const result = await executePreparedRun({ host, runId: "act_1" })

    expect(result.status).toBe("succeeded")
    expect(validations).toBe(2)
    expect(edits).toBe(2)
    expect((await sixb.objects(Sensor).get("summary"))?.properties.name).toBe("Renamed mid-run")
  })

  // Guard proof: drop the `state.enter(...)` that opens `commitOnce` (`actions/run/phases.ts`), and
  // the replay fails in `commit`, the phase the conflicting attempt reached, not in the validation
  // it started over from.
  test("fails a replay in the phase it started over from", async () => {
    const retire = defineAction("retire")
      .on(Device)
      .params({})
      .edits(async ({ objects, subject }) => {
        await sixb.objects(Device).byId(subject.primaryId).delete()
        objects(Device).byId(subject.primaryId).update({ status: "retired" })
      })
    const { host, sixb } = createSixb([retire])
    attachSixbErrorReporter(host, () => {}, null)
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_retire",
      actionId: "retire",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_retire" })

    expect(result).toMatchObject({
      status: "failed",
      phase: "validation",
      error: { code: "action.phase_failed", details: { phase: "validation" } },
    })
  })

  // Guard proof: raise `MAX_COMMIT_ATTEMPTS` in `actions/run/phases.ts` and the edits count follows.
  test("fails with action.read_conflict after three conflicting commits", async () => {
    let edits = 0
    const contested = defineAction("contested")
      .params({})
      .edits(async ({ objects, read }) => {
        edits += 1
        await read.objects(Device).byId("device-1").get()
        await sixb.objects.upsert("Device", { id: "device-1", name: `Renamed ${edits}` })
        objects(Sensor).create({ id: "summary", name: "never committed" })
      })

    const { host, sixb } = createSixb([contested], [Device, Sensor])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_1",
      actionId: "contested",
      subject: { kind: "none" },
      params: {},
    })
    const result = await executePreparedRun({ host, runId: "act_1" })

    expect(result.status).toBe("failed")
    if (result.status === "failed") {
      expect(result.error).toMatchObject({
        code: "action.read_conflict",
        message: "Data the Action read changed before its commit.",
        retryable: true,
        details: { actionId: "contested", runId: "act_1", phase: "commit" },
      })
    }
    expect(edits).toBe(3)
    expect(await sixb.objects(Sensor).get("summary")).toBeNull()
  })

  // The Materializer runs a commit's transaction three times before its serialization failure
  // reaches the run. Guard proof: drop the serialization branch of `translateActionPhaseError`
  // (`actions/run/normalize.ts`) and the run fails with `action.phase_failed` after one attempt.
  test("replays a commit whose transactions keep failing to serialize", async () => {
    let edits = 0
    const markPaid = defineAction("markPaid")
      .on(Device)
      .params({})
      .edits(({ objects, subject }) => {
        edits += 1
        objects(Device).byId(subject.primaryId).update({ status: "paid" })
      })

    const inner = new InMemoryStorage()
    let failures = 0
    const storage = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== "transaction") return Reflect.get(target, property, receiver)

        return (run: (tx: StorageTransaction) => unknown, options?: StorageTransactionOptions) =>
          target.transaction(async (tx) => {
            const result = await run(tx)
            if (options?.isolation !== "readCommitted" || failures === 0) return result

            failures -= 1
            throw new StorageTransactionError("[Sixb] Forced serialization failure.", {
              code: "serialization_failure",
            })
          }, options)
      },
    })
    const host = new SixbHost({
      id: "action-run-tests",
      ontology: [Device],
      actions: [markPaid],
      broker: new InMemoryBroker(),
      storage,
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
    })
    attachSixbErrorReporter(host, () => {}, null)
    const sixb = createTestSixb(host)
    await sixb.objects(Device).upsert({ properties: { id: "device-1", name: "Device 1" } })

    // Every transaction of the first attempt, and then of the second, fails.
    failures = 6
    const replayed = await sixb
      .objects(Device)
      .byId("device-1")
      .requestAction({ action: markPaid, params: {} })

    expect(replayed.status).toBe("succeeded")
    expect(edits).toBe(3)
    expect((await sixb.objects(Device).get("device-1"))?.properties.status).toBe("paid")

    // Every transaction of all three attempts fails: nothing is committed.
    edits = 0
    failures = Number.POSITIVE_INFINITY
    const exhausted = await sixb
      .objects(Device)
      .byId("device-1")
      .requestAction({ action: markPaid, params: {} })

    expect(exhausted).toMatchObject({
      status: "failed",
      error: { code: "action.read_conflict", retryable: true, details: { phase: "commit" } },
    })
    expect(edits).toBe(3)
  })

  // Only a commit's serialization failure is a conflict with other commits: a phase before it
  // writes nothing, and a transaction that is no longer active did not conflict with anything.
  // Guard proof: drop the serialization branch of `translateActionPhaseError` and the commit's
  // failure becomes `action.phase_failed`.
  test("treats only a commit's serialization failure as a read conflict", () => {
    const ids = { actionId: "markPaid", runId: "act_1" }
    const serialization = new StorageTransactionError("[Sixb] Forced serialization failure.", {
      code: "serialization_failure",
    })
    const inactive = new StorageTransactionError("[Sixb] Forced inactive transaction.", {
      code: "transaction_inactive",
    })

    const codeOf = (error: unknown, phase: "edits" | "commit") =>
      (translateActionPhaseError(error, phase, ids) as { code?: string }).code

    expect(codeOf(serialization, "commit")).toBe("action.read_conflict")
    expect(codeOf(serialization, "edits")).toBe("action.phase_failed")
    expect(codeOf(inactive, "commit")).toBe("action.phase_failed")
  })

  test("records a failed run when the action definition is missing", async () => {
    const { host } = createSixb([])
    await prepareActionRun(host, {
      id: "act_1",
      actionId: "missingAction",
      subject: { kind: "none" },
      params: {},
    })

    const result = await executePreparedRun({
      host,
      runId: "act_1",
    })

    expect(result.status).toBe("failed")
    if (result.status === "failed") {
      expect(result.error).toMatchObject({
        code: "internal.unexpected",
        message: "An unexpected internal error occurred.",
        retryable: false,
        details: { actionId: "missingAction", runId: "act_1", phase: "validation" },
      })
    }
    const run = await host.storage.actionRuns!.getById({ projectId: host.id, id: "act_1" })
    expect(run?.status).toBe("failed")
    expect(run?.phase).toBe("validation")
  })

  test("records a run its caller cancelled as failed, without reporting it", async () => {
    let enteredWriteback: (() => void) | undefined
    const entered = new Promise<void>((resolve) => {
      enteredWriteback = resolve
    })
    const waitForCancel = defineAction("waitForCancel")
      .params({})
      .writeback(
        ({ signal }) =>
          new Promise<never>((_resolve, reject) => {
            enteredWriteback?.()
            signal.addEventListener(
              "abort",
              () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true }
            )
          })
      )
    const { host, sixb } = createSixb([waitForCancel])
    let reportCount = 0
    const reporter = attachSixbErrorReporter(
      sixb,
      () => {
        reportCount += 1
      },
      null
    )
    await prepareActionRun(host, {
      id: "act_cancelled",
      actionId: "waitForCancel",
      subject: { kind: "none" },
      params: {},
    })
    const controller = new AbortController()

    const execution = executePreparedRun({
      host,
      runId: "act_cancelled",
      signal: controller.signal,
    })
    await entered
    controller.abort(new Error("caller went away"))
    const result = await execution

    expect(result).toMatchObject({
      status: "failed",
      phase: "writeback",
      error: {
        code: "runtime.cancelled",
        message: "Execution was cancelled.",
        retryable: false,
        details: { actionId: "waitForCancel", runId: "act_cancelled", phase: "writeback" },
      },
    })
    await reporter.flush()
    expect(reportCount).toBe(0)
  })

  test("rejects forged object subjects outside the action target hierarchy", async () => {
    let invoked = 0
    const setStatus = defineAction("setStatus")
      .on(Device)
      .params({})
      .writeback(() => {
        invoked += 1
      })

    const { host, sixb } = createSixb([setStatus], [Device, Sensor])
    await sixb.objects.upsert("Sensor", {
      id: "sensor-1",
      name: "Sensor 1",
    })
    await prepareActionRun(host, {
      id: "act_1",
      actionId: "setStatus",
      subject: { kind: "object", objectTypeId: "Sensor", primaryId: "sensor-1" },
      params: {},
    })

    const result = await executePreparedRun({
      host,
      runId: "act_1",
    })

    expect(result.status).toBe("failed")
    if (result.status === "failed") {
      expect(result.error).toMatchObject({
        code: "internal.unexpected",
        message: "An unexpected internal error occurred.",
        retryable: false,
        details: { actionId: "setStatus", runId: "act_1", phase: "validation" },
      })
    }
    expect(invoked).toBe(0)
  })

  test("keeps what a run logs", async () => {
    const noteStatus = defineAction("noteStatus")
      .on(Device)
      .params({ status: param("string") })
      .writeback((ctx) => {
        ctx.logger.info("Applying status", { status: ctx.params.status })
      })
    const { host, sixb } = createSixb([noteStatus])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_log",
      actionId: "noteStatus",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: { status: "active" },
    })

    await executePreparedRun({ host, runId: "act_log" })

    const { lines } = await host.storage.logs.read({
      projectId: host.id,
      run: { kind: "action", id: "act_log" },
      limit: 10,
    })
    const line = lines.find(({ message }) => message === "Applying status")
    expect(line).toMatchObject({
      level: "info",
      fields: { status: "active" },
      context: {
        phase: "writeback",
        run: { kind: "action", id: "act_log", definitionId: "noteStatus" },
      },
    })
  })

  test("logs why a run failed after what its phases logged", async () => {
    const sendInvoice = defineAction("sendInvoice")
      .params({})
      .writeback(({ logger }) => {
        logger.info("Sending")
        throw new Error("mail refused")
      })
    const { host } = createSixb([sendInvoice])
    await prepareActionRun(host, {
      id: "act_failed",
      actionId: "sendInvoice",
      subject: { kind: "none" },
      params: {},
    })

    await executePreparedRun({ host, runId: "act_failed" })
    await flushSixbErrors(host)

    const { lines } = await host.storage.logs.read({
      projectId: host.id,
      run: { kind: "action", id: "act_failed" },
      limit: 10,
    })
    expect(lines.map(({ level, message }) => [level, message])).toEqual([
      ["info", "Sending"],
      ["error", "mail refused"],
    ])
  })

  test("hands stored date and timestamp params to handlers as Dates, and null as null", async () => {
    const observed: { dueDate: unknown; day: unknown; reviewedAt: unknown }[] = []
    const setDue = defineAction("setDue")
      .on(Device)
      .params({
        dueDate: param("timestamp"),
        day: param("date"),
        reviewedAt: param("timestamp", { nullable: true }),
      })
      .writeback((ctx) => {
        observed.push({ ...ctx.params })
        // Typed as Date, so this must not throw at runtime.
        return { iso: ctx.params.dueDate.toISOString() }
      })
    const { host, sixb } = createSixb([setDue])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    // Stored params are JSON, as a request normalized them.
    await prepareActionRun(host, {
      id: "act_due",
      actionId: "setDue",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: { dueDate: "2026-06-20T12:34:56.000Z", day: "2026-06-20", reviewedAt: null },
    })

    const result = await executePreparedRun({ host, runId: "act_due" })

    expect(result.status).toBe("succeeded")
    const seen = observed[0]
    expect(seen?.dueDate).toBeInstanceOf(Date)
    expect(seen?.day).toBeInstanceOf(Date)
    expect((seen?.dueDate as Date).toISOString()).toBe("2026-06-20T12:34:56.000Z")
    expect(seen?.reviewedAt).toBeNull()
  })

  // Reverting the coercion in `toActionTargetObject` hands both phases the stored strings, and
  // `toISOString()` throws.
  test("hands the target's stored date and timestamp properties to every phase as Dates", async () => {
    const Quote = defineObjectType({
      id: "Quote",
      name: "Quote",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("validUntil", "date", { required: true }),
        prop("sentAt", "timestamp"),
        prop("acceptedAt", "timestamp", { nullable: true }),
      ],
    })
    const observed: string[] = []
    const recordDecision = defineAction("recordDecision")
      .on(Quote)
      .params({})
      .validate(({ target }) => {
        observed.push(`validate ${target.properties.validUntil.toISOString()}`)
      })
      .writeback(({ target }) => {
        observed.push(`writeback ${target.properties.sentAt?.toISOString()}`)
        observed.push(`writeback ${target.properties.acceptedAt}`)
      })
    const { host, sixb } = createSixb([recordDecision], [Quote])
    await sixb.objects.upsert("Quote", {
      id: "quote-1",
      validUntil: "2026-03-01",
      sentAt: "2026-02-01T09:30:00.000Z",
      acceptedAt: null,
    })
    await prepareActionRun(host, {
      id: "act_quote",
      actionId: "recordDecision",
      subject: { kind: "object", objectTypeId: "Quote", primaryId: "quote-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_quote" })

    expect(result.status).toBe("succeeded")
    expect(observed).toEqual([
      "validate 2026-03-01T00:00:00.000Z",
      "writeback 2026-02-01T09:30:00.000Z",
      "writeback null",
    ])
  })
})

describe("runAction model accounting", () => {
  // Decision and language accounting are the models' own contract (`decision-models.test.ts`,
  // `language-generation.test.ts`); what an Action adds is the attempt its calls account under.
  test("accounts for direct generation in writeback before persisting the result", async () => {
    // Removal proof: remove models from the Action facade or the run's attempt binding.
    const model: LanguageModel = {
      providerId: "test",
      modelId: "extract",
      definition: defineLanguageModel({
        kind: "language",
        providerId: "test",
        modelId: "extract",
        capabilities: { nativeStructuredOutput: true },
      }),
      async stream() {
        return {
          events: (async function* (): AsyncIterable<LanguageModelStreamEvent> {
            yield { type: "stream-start" }
            yield { type: "text-start", id: "text" }
            yield { type: "text-delta", id: "text", delta: '{"status":"ready"}' }
            yield { type: "text-end", id: "text" }
            yield {
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 5, outputTokens: 3 },
            }
          })(),
        }
      },
    }
    const extractStatus = defineAction("extract-status")
      .on(Device)
      .params({})
      .writeback(async ({ sixb }) => {
        const result = await sixb.models.language.generate({
          model,
          prompt: "Extract status",
          output: { status: "string" },
        })
        return result.output
      })
      .simulate(() => ({ status: "simulated" }))
      .edits(({ objects, subject, writeback }) => {
        objects(Device).byId(subject.primaryId).update({ status: writeback.status })
      })
    const { host, sixb } = createSixb([extractStatus])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device" })
    await prepareActionRun(host, {
      id: "act_extract",
      actionId: extractStatus.id,
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const run = await executePreparedRun({ host, runId: "act_extract" })

    expect(run.status).toBe("succeeded")
    expect(run.writeback).toMatchObject({ status: "succeeded", result: { status: "ready" } })
    expect(
      await host.storage.aiUsage?.getLatestForExecution({
        projectId: host.id,
        executionId: run.executionId,
      })
    ).toMatchObject({ attempt: 1, requesterGroupIds: [], usage: { totalTokens: 8 } })
  })
})

describe("runAction deadline and boundary", () => {
  // Deadlines run on fake timers. A handler that outlasts one moves time past it from where it is
  // (`passDeadline`), so each test decides exactly which phase the deadline passes in.
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  /** Move time past the 30-second deadline: its timer fires, and the signal it guards aborts. */
  function passDeadline(): void {
    jest.advanceTimersByTime(ACTION_TIMEOUT_MS)
  }

  // Guard proof: return the handler's error unchanged from `translateActionPhaseError`
  // (`actions/run/normalize.ts`) when its signal aborted, and the run fails `internal.unexpected`.
  test("fails with action.timeout when the deadline passes before the boundary", async () => {
    let edits = 0
    const slowWriteback = defineAction("slowWriteback")
      .on(Device)
      .params({})
      .writeback(() => {
        passDeadline()
        // What an aborted `fetch` throws: the handler's own error, not the deadline's reason.
        throw new DOMException("The operation was aborted.", "AbortError")
      })
      .edits(({ objects, subject }) => {
        edits += 1
        objects(Device).byId(subject.primaryId).update({ status: "never committed" })
      })
    const { host, sixb } = createSixb([slowWriteback])
    const reports: SixbErrorContext[] = []
    const reporter = attachSixbErrorReporter(
      host,
      (_error, context) => {
        reports.push(context)
      },
      null
    )
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1", status: "old" })
    await prepareActionRun(host, {
      id: "act_slow",
      actionId: "slowWriteback",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_slow" })

    expect(result.status).toBe("failed")
    if (result.status === "failed") {
      expect(result.error).toMatchObject({
        code: "action.timeout",
        message: "The Action exceeded its 30-second time limit.",
        retryable: false,
        details: { actionId: "slowWriteback", runId: "act_slow", phase: "writeback" },
      })
    }
    expect(result.writeback).toMatchObject({
      status: "failed",
      error: { code: "action.timeout" },
    })
    expect(edits).toBe(0)
    expect((await deviceObjects(sixb).get("device-1"))?.properties.status).toBe("old")
    await reporter.flush()
    expect(reports).toMatchObject([{ type: "run.failed", failure: { code: "action.timeout" } }])
  })

  // The commit is never interrupted, so a deadline that passes during it lets it end; the conflict
  // it then reports stands. Guard proof: drop the deadline check from `commitWithReplay`
  // (`actions/run/phases.ts`), and the restart stops at the deadline as `action.timeout` instead.
  test("does not restart a conflicting commit once the deadline has passed", async () => {
    let edits = 0
    const contested = defineAction("contested")
      .params({})
      .edits(async ({ objects, read }) => {
        edits += 1
        await read.objects(Device).byId("device-1").get()
        await sixb.objects.upsert("Device", { id: "device-1", name: `Renamed ${edits}` })
        objects(Sensor).create({ id: "summary", name: "never committed" })
      })

    const { host, sixb } = createSixb([contested], [Device, Sensor])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_1",
      actionId: "contested",
      subject: { kind: "none" },
      params: {},
    })
    // The commit records the run first: the deadline passes there.
    const restore = decorateOperationScopedMethodForTesting(
      host.storage.actionRuns!,
      "record",
      (record) => async (input) => {
        passDeadline()
        return record(input)
      }
    )

    try {
      const result = await executePreparedRun({ host, runId: "act_1" })

      expect(result.status).toBe("failed")
      if (result.status === "failed") expect(result.error.code).toBe("action.read_conflict")
      expect(edits).toBe(1)
    } finally {
      restore()
    }
  })

  // Guard proof: in `commitOnce` (`actions/run/phases.ts`), check `signal` instead of `editsSignal`
  // right after the writeback, and this run fails although its external change happened.
  test("commits a writeback that succeeds after the deadline passed", async () => {
    const lateWriteback = defineAction("lateWriteback")
      .on(Device)
      .params({})
      .writeback(() => {
        passDeadline()
        return { status: "written late" }
      })
      .simulate(() => ({ status: "written late" }))
      .edits(({ objects, subject, writeback }) => {
        objects(Device).byId(subject.primaryId).update({ status: writeback.status })
      })
    const { host, sixb } = createSixb([lateWriteback])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_late",
      actionId: "lateWriteback",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_late" })

    expect(result.status).toBe("succeeded")
    expect((await deviceObjects(sixb).get("device-1"))?.properties.status).toBe("written late")
  })

  // The deadline and the caller abort the same signal before the boundary; past it, edits run under
  // one that neither aborts. Guard proof: in `commitOnce` (`actions/run/phases.ts`), run edits
  // under `signal` even after a succeeded writeback, and the caller's abort fails the run after its
  // external change.
  test("ignores its caller's abort once past the boundary", async () => {
    const controller = new AbortController()
    let editsSignalAborted: boolean | undefined
    const abortedByCaller = defineAction("abortedByCaller")
      .on(Device)
      .params({})
      .writeback(() => ({ status: "written" }))
      .simulate(() => ({ status: "written" }))
      .edits(({ objects, subject, writeback, signal }) => {
        controller.abort(new Error("caller went away"))
        editsSignalAborted = signal.aborted
        objects(Device).byId(subject.primaryId).update({ status: writeback.status })
      })
    const { host, sixb } = createSixb([abortedByCaller])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_abandoned",
      actionId: "abortedByCaller",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({
      host,
      runId: "act_abandoned",
      signal: controller.signal,
    })

    expect(result.status).toBe("succeeded")
    expect(editsSignalAborted).toBe(false)
    expect((await deviceObjects(sixb).get("device-1"))?.properties.status).toBe("written")
  })

  // Guard proof: share one signal between runs in `ActionRunSignals` (`actions/run/signals.ts`),
  // and every run hands its edits the same signal, whose listeners then live as long as the
  // process.
  test("gives each run its own signal past the boundary", async () => {
    const editsSignals: AbortSignal[] = []
    const written = defineAction("written")
      .on(Device)
      .params({})
      .writeback(() => ({ status: "written" }))
      .simulate(() => ({ status: "written" }))
      .edits(({ objects, subject, writeback, signal }) => {
        editsSignals.push(signal)
        objects(Device).byId(subject.primaryId).update({ status: writeback.status })
      })
    const { host, sixb } = createSixb([written])
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    for (const id of ["act_first", "act_second"]) {
      await prepareActionRun(host, {
        id,
        actionId: "written",
        subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
        params: {},
      })
      expect((await executePreparedRun({ host, runId: id })).status).toBe("succeeded")
    }

    expect(editsSignals).toHaveLength(2)
    expect(editsSignals[0]).not.toBe(editsSignals[1])
    expect(editsSignals.map((signal) => signal.aborted)).toEqual([false, false])
  })

  // A handler that never forwards its `signal` cannot be stopped, but before the boundary the run
  // can stop waiting for it, and what it recorded never commits. Guard proof: await the validators
  // or the edits handler directly, not through `untilAborted` (`actions/run/normalize.ts`), in
  // `commitOnce` (`actions/run/phases.ts`) or `runEditsAndCommitPhase`
  // (`actions/run/edits-commit.ts`), and the matching run never ends: this test times out.
  test("stops waiting at the deadline for a handler that ignores its signal", async () => {
    const stuck = () => {
      passDeadline()
      return new Promise<never>(() => {})
    }
    const stuckValidation = defineAction("stuckValidation")
      .params({})
      .validate(stuck)
      .edits(() => {})
    const stuckEdits = defineAction("stuckEdits")
      .params({})
      .edits(({ objects }) => {
        objects(Device).create({ id: "too-late", name: "Too late" })
        return stuck()
      })
    const { host, sixb } = createSixb([stuckValidation, stuckEdits])
    attachSixbErrorReporter(host, () => {}, null)

    for (const [actionId, phase] of [
      ["stuckValidation", "validation"],
      ["stuckEdits", "edits"],
    ] as const) {
      const runId = `act_${actionId}`
      await prepareActionRun(host, { id: runId, actionId, subject: { kind: "none" }, params: {} })
      const result = await executePreparedRun({ host, runId })

      expect(result).toMatchObject({
        status: "failed",
        phase,
        error: { code: "action.timeout", details: { phase } },
      })
      expect(await findEditCommit(host, runId)).toBeNull()
    }
    expect(await deviceObjects(sixb).get("too-late")).toBeNull()
  })

  // Effects run under a deadline of their own. Guard proof: run them under
  // `signals.uninterruptible` in `runActionEffects` (`actions/run/effects.ts`), or await the
  // handler directly in `callEffects`, and the effects never end: this test times out, as a
  // stopping process would wait for them.
  test("records effects that ignore their signal as timed out", async () => {
    const stuckEffects = defineAction("stuckEffects")
      .on(Device)
      .params({})
      .edits(({ objects, subject }) => {
        objects(Device).byId(subject.primaryId).update({ status: "ready" })
      })
      .effects(() => {
        passDeadline()
        return new Promise<never>(() => {})
      })
    const { host, sixb } = createSixb([stuckEffects])
    attachSixbErrorReporter(host, () => {}, null)
    await sixb.objects.upsert("Device", { id: "device-1", name: "Device 1" })
    await prepareActionRun(host, {
      id: "act_stuck_effects",
      actionId: "stuckEffects",
      subject: { kind: "object", objectTypeId: "Device", primaryId: "device-1" },
      params: {},
    })

    const result = await executePreparedRun({ host, runId: "act_stuck_effects" })

    expect(result.status).toBe("succeeded")
    expect(result.effects).toMatchObject({
      status: "failed",
      error: { code: "action.timeout", details: { phase: "effects" } },
    })
    expect((await deviceObjects(sixb).get("device-1"))?.properties.status).toBe("ready")
  })
})
