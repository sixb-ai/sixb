import { randomUUID } from "node:crypto"
import { hostBranch, type SixbBranch } from "../branch-mode/mode"
import { ensureExecutionRecord, executionRecordInputFromRuntime } from "../execution/durable"
import { createKernelScope } from "../execution/scopes"
import { sha256Canonical } from "../materialization/identity"
import { createRuntimeIdempotencyKey } from "../materializer/shared/identity"
import { vectorConfiguration } from "../objects/vectors/profile"
import { formulaReads } from "../ontology/formulas/evaluate"
import type { GroupCatalog } from "../ontology/group-ref"
import type { OntologyDefinitionCatalog } from "../ontology/registry"
import { sameShape } from "../ontology/type-shapes"
import type { ObjectType, ObjectVectorSearchProfile } from "../ontology/types"
import { uniquePropertiesOf } from "../ontology/unique-values"
import { computeProjectionOwnership } from "../projections/ownership"
import type { ProjectionDefinitionCatalog } from "../projections/registry"
import { computeOntologyRevision } from "../projections/revision"
import {
  type PendingUniqueRename,
  uniqueValuesMove,
} from "../storage/migrations/prepare-unique-properties"
import type { TypeShapeCheck, TypeShapeTypeCheck } from "../storage/migrations/type-shapes"
import type { OntologyCommitRecord } from "../storage/ontology/commits"
import {
  migrationRunTotals,
  type OntologyMigrationLaneRecord,
  type OntologyMigrationRunPlan,
  type OntologyMigrationRunRecord,
  type OntologyMigrationStorage,
  type OntologyMigrationVectorMove,
} from "../storage/ontology/migrations"
import type { PreparedUniqueProperty } from "../storage/ontology/unique-values"
import type { Storage } from "../storage/types"
import { planValueSteps, type ValuePlanType } from "./plan-values"
import { stepKindOf } from "./steps"
import type { MigrationDefinition, OntologyMigrationStep } from "./types"

/**
 * Objects and edits, or source roots, per batch: each batch is one transaction. Measured on
 * PostgreSQL, 8 CPUs, 1M objects (`.local/bench/ontology-migrations-run`): 1k rows 7.2 s, 5k 6.0 s,
 * 10k 5.8 s, 25k 6.3 s, 50k 6.5 s; larger batches hold their locks and WAL longer for nothing.
 */
export const MIGRATION_BATCH_ROWS = 10_000

/**
 * Applies the migration steps `check` planned, once every check that can fail has passed: the
 * point of no return is `startRun`. The value steps' functions run before it, and what they give
 * is staged: a failure there writes nothing else. From there the run only goes forward, lane by
 * lane, each batch saving where its lane's next one starts; a crash resumes from there with
 * {@link resumeOntologyMigration}. Returns the applied run, or `null` when `check` plans nothing.
 */
export async function applyOntologyMigrations(input: {
  readonly storage: Storage
  readonly projectId: string
  readonly ontology: OntologyDefinitionCatalog
  readonly migrations: readonly MigrationDefinition[]
  readonly check: TypeShapeCheck
  /** The groups the project defines, the only ones a value step may name. None when absent. */
  readonly groups?: Partial<Pick<GroupCatalog, "getGroupById">>
  /** The project's projections: the run names those feeding a property it converted. */
  readonly projections?: Pick<ProjectionDefinitionCatalog, "listObjects">
  readonly batchRows?: number
  /** Called once the run is past its point of no return, before its first batch. */
  readonly onStarted?: (runId: string) => Promise<void> | void
}): Promise<OntologyMigrationRunRecord | null> {
  const { storage, projectId, check } = input
  const prepared = await storage.ontology.uniqueValues.listPrepared({ projectId })
  const planned = runPlan({ ...input, prepared })
  if (!planned) return null

  const { plan, values } = planned
  const migrations = migrationStorage(storage)
  const runId = `migration_${randomUUID()}`
  const startedAt = new Date().toISOString()

  // Until the run starts, a failure leaves nothing but the staging behind, which goes with it.
  const discard = async (error: unknown): Promise<never> => {
    await migrations.values.discardStaged({ projectId, runId })
    throw error
  }
  if (values.length > 0) {
    await planValueSteps({
      storage,
      values: migrations.values,
      parallelism: migrations.parallelism,
      projectId,
      runId,
      startedAt,
      ontology: input.ontology,
      ...(input.groups === undefined ? {} : { groups: input.groups }),
      types: values,
    }).catch(discard)
  }

  // The shapes the check read, every type's and not only the planned ones', are still the stored
  // ones, or another deploy moved them; then the run's execution and the run itself, in one
  // transaction. Another run that started meanwhile moved some shape, and its start dropped this
  // run's staging, so the comparison covers every type.
  const starting = storage.transaction(async (tx) => {
    await tx.ontology.typeShapes.lock({ projectId })
    const current = new Map(
      (await tx.ontology.typeShapes.list({ projectId })).map((row) => [row.objectTypeId, row])
    )

    for (const type of check.types) {
      if (sameShape(current.get(type.objectTypeId)?.shape ?? null, type.stored?.shape ?? null)) {
        continue
      }
      throw new Error(
        `[Sixb] The stored shape of '${type.objectTypeId}' changed while it was being checked. ` +
          "Run the command again."
      )
    }

    const executionId = await createRunExecution(tx, projectId, runId)
    return migrationStorage(tx).startRun({
      projectId,
      id: runId,
      executionId,
      startedAt,
      plan,
      parts: migrations.parallelism,
    })
  })
  const run = await starting.catch(discard)

  const applying =
    plan.migrations.length > 0 ? "Applying migrations to" : "Rewriting computed properties of"
  console.info(
    `[Sixb] ${applying} ${plan.types.map((type) => type.objectTypeId).join(", ")} ` +
      `(run ${runId}). ${resumeHint(hostBranch()).started}`
  )
  await input.onStarted?.(run.id)
  const finished = await finish(migrations, run, input.batchRows)

  reportProjections(input, plan)
  return finished
}

/**
 * Finishes the run a crash or a failure left open, from its stored plan and lanes: the code that
 * resumes it may be another release's. Returns the applied run, or `null` when none is open.
 */
export async function resumeOntologyMigration(input: {
  readonly storage: Storage
  readonly projectId: string
  readonly batchRows?: number
  /** Called before the first batch the resume applies. */
  readonly onStarted?: (runId: string) => Promise<void> | void
}): Promise<OntologyMigrationRunRecord | null> {
  const migrations = input.storage.ontology.migrations
  if (!migrations) return null

  const open = await migrations.getOpenRun({ projectId: input.projectId })
  if (!open) return null

  const left = open.lanes.filter((lane) => lane.cursor !== null).length
  console.info(
    `[Sixb] Resuming migration run ${open.id} from its stored plan: ${left} of ` +
      `${open.lanes.length} lanes left.`
  )
  await input.onStarted?.(open.id)
  return finish(migrations, open, input.batchRows)
}

/**
 * Applies every lane left, `parallelism` of them side by side in the order `startRun` laid them
 * out, then finishes the run. A failure stops every lane at its next batch; every lane's error is
 * reported.
 */
async function finish(
  migrations: OntologyMigrationStorage,
  run: OntologyMigrationRunRecord,
  batchRows = MIGRATION_BATCH_ROWS
): Promise<OntologyMigrationRunRecord> {
  const queue = run.lanes.filter((lane) => lane.cursor !== null)
  const errors: unknown[] = []
  let applied = 0

  const worker = async () => {
    for (let lane = queue.shift(); lane && errors.length === 0; lane = queue.shift()) {
      while (lane.cursor !== null && errors.length === 0) {
        try {
          lane = await migrations.applyBatch({
            projectId: run.projectId,
            runId: run.id,
            ordinal: lane.ordinal,
            batches: lane.batches,
            commit: batchCommit(run, lane),
            batchRows,
          })
          applied += 1
        } catch (error) {
          errors.push(error)
          break
        }
      }
    }
  }
  const width = Math.max(1, Math.min(migrations.parallelism, queue.length))
  await Promise.all(Array.from({ length: width }, worker))

  if (errors.length > 0) {
    const reasons = errors.map((error) => (error instanceof Error ? error.message : String(error)))
    throw new AggregateError(
      errors,
      `[Sixb] Migration run ${run.id} stopped after ${applied} more batches:\n` +
        `${[...new Set(reasons)].map((reason) => `  ${reason}`).join("\n")}\n` +
        `Nothing of a batch in flight was written. ${resumeHint(hostBranch()).stopped}`
    )
  }

  const finished = await migrations.finishRun({
    projectId: run.projectId,
    runId: run.id,
    appliedAt: new Date().toISOString(),
  })
  const { batches, counts } = migrationRunTotals(finished)
  console.info(
    `[Sixb] Migration run ${run.id} applied in ${batches === 1 ? "1 batch" : `${batches} batches`}: ` +
      `${counts.objects} objects, ${counts.edits} edits and ${counts.sources} source rows rewritten.`
  )
  return finished
}

/**
 * What finishes a run that stops, as the run says when it starts and when it stops. A branch's
 * next start resumes it: `sixb db migrate` without the branch doesn't reach it.
 */
export function resumeHint(branch: SixbBranch | null): {
  readonly started: string
  readonly stopped: string
} {
  if (branch) {
    return {
      started: "If it stops, the branch's next start finishes it.",
      stopped: "Start the branch again to resume it.",
    }
  }

  return {
    started: "The deploy only goes forward from here: if it stops, `sixb db migrate` finishes it.",
    stopped: "Run `sixb db migrate` to resume it.",
  }
}

/**
 * The properties `check` runs a fill or a convert of, and those whose computed values it drops, per
 * type: their unique values aren't the ones the stored objects hold.
 */
export function runValueProperties(
  check: Pick<TypeShapeCheck, "types">,
  migrations: readonly MigrationDefinition[]
): { readonly objectTypeId: string; readonly propertyId: string }[] {
  const byId = new Map(migrations.map((migration) => [migration.id, migration]))

  return check.types.flatMap((type) => {
    const { objectTypeId } = type
    const given = type.run.flatMap(({ migrationId, index }) => {
      const step = byId.get(migrationId)?.steps[index]
      if (step?.kind !== "fillProperty" && step?.kind !== "convertProperty") return []
      return [step.propertyId]
    })
    return [...given, ...type.recompute.drop].map((propertyId) => ({ objectTypeId, propertyId }))
  })
}

/** The renames `check` runs, per type: their unique values are the run's to move or drop. */
export function runRenames(
  check: Pick<TypeShapeCheck, "types">,
  migrations: readonly MigrationDefinition[]
): PendingUniqueRename[] {
  const byId = new Map(migrations.map((migration) => [migration.id, migration]))

  return check.types.flatMap((type) =>
    type.run.flatMap(({ migrationId, index }) => {
      const step = byId.get(migrationId)?.steps[index]
      if (step?.kind !== "renameProperty") return []

      const fromShape = type.stored?.shape ?? type.baseline
      const fromUnique = fromShape?.properties[step.from]?.unique === true
      return [{ objectTypeId: type.objectTypeId, from: step.from, to: step.to, fromUnique }]
    })
  )
}

/**
 * What the run applies: the types `check` found steps to run for, and nothing else it found; and
 * the types with value steps or formulas, whose values the plan computes before the run starts.
 */
function runPlan(input: {
  readonly ontology: OntologyDefinitionCatalog
  readonly migrations: readonly MigrationDefinition[]
  readonly check: TypeShapeCheck
  readonly prepared: readonly PreparedUniqueProperty[]
  readonly projections?: Pick<ProjectionDefinitionCatalog, "listObjects">
}): { readonly plan: OntologyMigrationRunPlan; readonly values: ValuePlanType[] } | null {
  const { ontology, check, prepared } = input
  const byId = new Map(input.migrations.map((migration) => [migration.id, migration]))
  const renames = runRenames(check, input.migrations)
  const valueTypes = ontology.getValueTypesById()
  const values: ValuePlanType[] = []

  const types = check.types.flatMap((type) => {
    if (!appliesRun(type) || type.findings.length > 0 || type.next.kind !== "write") return []

    const fromShape = type.stored?.shape ?? type.baseline
    if (!fromShape) return []

    const { objectTypeId } = type
    const objectType = ontology.getObjectTypeById(objectTypeId)!
    const unique = new Map(
      uniquePropertiesOf(objectType, valueTypes).map((property) => [
        property.propertyId,
        property.kind,
      ])
    )
    const uniqueMoves = new Set(
      renames
        .filter((rename) => rename.objectTypeId === objectTypeId)
        .filter((rename) => uniqueValuesMove(prepared, rename, unique.get(rename.to)))
        .map((rename) => rename.from)
    )

    // A value step's unique values follow from their staged keys when, once the renames ran,
    // they are prepared the way the code compares them; otherwise they are built after the run.
    const valueUnique = new Map<string, "update" | "rebuild">()
    for (const { migrationId, index } of type.run) {
      const step = byId.get(migrationId)?.steps[index]
      const kind = step && "propertyId" in step ? unique.get(step.propertyId) : undefined
      if (!step || !kind || !stepKindOf(step).stagesValues) continue

      const to = (step as { readonly propertyId: string }).propertyId
      const from = renames.find(
        (rename) => rename.objectTypeId === objectTypeId && rename.to === to
      )
      // Values under the property's own id that the recorded shape doesn't keep unique were
      // dropped before the run (`applyTypeShapes`): what is left is current.
      const fromUnique = from?.fromUnique ?? true
      const current = { objectTypeId, from: from?.from ?? to, to, fromUnique }
      valueUnique.set(to, uniqueValuesMove(prepared, current, kind) ? "update" : "rebuild")
    }

    const { compute, drop } = type.recompute
    const definitions = type.run.map(({ migrationId, index }) => {
      const step = byId.get(migrationId)?.steps[index]
      if (!step) throw new Error(`[Sixb] Migration '${migrationId}' has no step ${index}.`)
      return step
    })
    const declared = definitions.map((step, position) => ({
      ...stepKindOf(step).storeStep(step, {
        uniqueMoves,
        valueUnique,
        computed: new Set(compute),
      }),
      migrationId: type.run[position]!.migrationId,
    }))

    // What is left under a property a formula takes over goes after the declared steps, which may
    // read it, unless one of them moved or removed it. The values of a formula that is gone go
    // first: a fill may give the property values of its own. The formulas then run over what every
    // step leaves.
    const gone = new Set(
      declared.flatMap((step) => {
        if (step.kind === "renameProperty") return [step.from]
        return step.kind === "removeProperty" ? [step.propertyId] : []
      })
    )
    const remove = (propertyId: string) => ({ kind: "removeProperty" as const, propertyId })
    const outdated = drop.filter((id) => !compute.includes(id)).map(remove)
    const replaced = drop.filter((id) => compute.includes(id) && !gone.has(id)).map(remove)
    const computed = computedAfter(objectType, compute, definitions)
    const steps = [
      ...outdated,
      ...declared,
      ...replaced,
      ...computed.map((propertyId) => ({ kind: "computeProperty" as const, propertyId })),
    ]

    const vectors = vectorMoves(
      objectType.search?.vectors ?? {},
      renames.filter((rename) => rename.objectTypeId === objectTypeId)
    )
    const planned = {
      objectTypeId,
      fromShape,
      toShape: type.next.shape,
      steps,
      settles: type.settles,
      ...(vectors.length > 0 ? { vectors } : {}),
    }
    if (computed.length > 0 || definitions.some((step) => stepKindOf(step).stagesValues)) {
      values.push({
        type: planned,
        // By position, since a step no migration declares has no definition.
        definitions: [
          ...outdated.map(() => null),
          ...definitions,
          ...[...replaced, ...computed].map(() => null),
        ],
        projected: new Set(projectedProperties(input, objectTypeId).keys()),
        everyObject: compute.length > 0,
      })
    }
    return [planned]
  })
  if (types.length === 0) return null

  const ids = [...new Set(check.types.flatMap((type) => type.run.map((step) => step.migrationId)))]

  return {
    plan: {
      ontologyRevision: computeOntologyRevision(ontology),
      migrations: ids.sort().map((id) => ({ id, hash: migrationHash(byId.get(id)!) })),
      types,
    },
    values,
  }
}

/** Whether a deploy rewrites the type's objects: migration steps to run, or formulas. */
export function appliesRun(type: Pick<TypeShapeTypeCheck, "run" | "recompute">): boolean {
  const { compute, drop } = type.recompute
  return type.run.length > 0 || compute.length > 0 || drop.length > 0
}

/**
 * The computed properties whose values a run gives: those whose formula changed, and those that
 * read a property one of its steps fills or converts.
 */
function computedAfter(
  objectType: Pick<ObjectType, "properties">,
  changed: readonly string[],
  steps: readonly OntologyMigrationStep[]
): string[] {
  const given = new Set(
    steps.flatMap((step) =>
      step.kind === "fillProperty" || step.kind === "convertProperty" ? [step.propertyId] : []
    )
  )

  return objectType.properties.flatMap((property) => {
    if (!property.computed) return []
    const reads = formulaReads(property.computed)
    return changed.includes(property.id) || reads.some((id) => given.has(id)) ? [property.id] : []
  })
}

/**
 * Names the projections that feed a property the run converted. Their source values are theirs
 * to rebuild under the new schema, and keep the old one until they run again: until then, a write
 * to one of their objects fails the new schema's validation.
 */
function reportProjections(
  input: {
    readonly ontology: OntologyDefinitionCatalog
    readonly projections?: Pick<ProjectionDefinitionCatalog, "listObjects">
  },
  plan: OntologyMigrationRunPlan
): void {
  for (const type of plan.types) {
    const projected = projectedProperties(input, type.objectTypeId)
    for (const step of type.steps) {
      if (step.kind !== "convertProperty") continue

      for (const projectionId of projected.get(step.propertyId) ?? []) {
        console.warn(
          `[Sixb] Projection '${projectionId}' feeds '${type.objectTypeId}.${step.propertyId}', ` +
            "which this run converted in edits only. Its values keep the old schema until it " +
            "runs again: run it now."
        )
      }
    }
  }
}

/** The properties the code's projections feed on the type, with the projections that do. */
function projectedProperties(
  input: {
    readonly ontology: OntologyDefinitionCatalog
    readonly projections?: Pick<ProjectionDefinitionCatalog, "listObjects">
  },
  objectTypeId: string
): Map<string, string[]> {
  const fed = new Map<string, string[]>()

  for (const projection of input.projections?.listObjects() ?? []) {
    const ownership = computeProjectionOwnership(projection, input.ontology)
    for (const owned of ownership.objects) {
      if (owned.objectTypeId !== objectTypeId) continue
      for (const propertyId of owned.propertyIds) {
        fed.set(propertyId, [...(fed.get(propertyId) ?? []), projection.id])
      }
    }
  }

  return fed
}

/**
 * The code's vector profiles whose source names a renamed property. Their stored vectors were
 * built with the same profile under the old keys, so they keep their embedding; one built with
 * another model or source has another configuration, and goes like a removed key's.
 */
function vectorMoves(
  profiles: Readonly<Record<string, ObjectVectorSearchProfile>>,
  renames: readonly PendingUniqueRename[]
): OntologyMigrationVectorMove[] {
  return Object.entries(profiles).flatMap(([profile, definition]) => {
    const toSource = [...definition.source]
    const fromSource = toSource.map((id) => renames.find((rename) => rename.to === id)?.from ?? id)
    if (fromSource.every((id, index) => id === toSource[index])) return []

    return [
      {
        profile,
        fromConfiguration: vectorConfiguration({ ...definition, source: fromSource }),
        toConfiguration: vectorConfiguration(definition),
        fromSource,
        toSource,
      },
    ]
  })
}

/**
 * The commit of a lane's next batch: a runtime origin under the run's kernel execution, timed at
 * the run's start, and listing no change, as a snapshot's base commit does. Its identity comes
 * from (run, lane, batch), so two processes can't both commit one batch.
 */
function batchCommit(
  run: OntologyMigrationRunRecord,
  lane: OntologyMigrationLaneRecord
): OntologyCommitRecord {
  const requestId = `${run.id}:${lane.ordinal}:${lane.batches}`
  const id = `${run.id}_${lane.ordinal}_${lane.batches}`

  return {
    projectId: run.projectId,
    id,
    idempotencyKey: createRuntimeIdempotencyKey(requestId),
    requestHash: sha256Canonical({ run: run.id, lane: lane.ordinal, batch: lane.batches }),
    executionId: run.executionId,
    origin: { kind: "runtime", requestId },
    ontologyRevision: run.plan.ontologyRevision,
    committedAt: run.startedAt,
    intent: { kind: "edit", mode: "atomic", operationCount: 0 },
    result: {
      kind: "edit",
      commitId: id,
      created: true,
      eventCount: 0,
      committedAt: run.startedAt,
      outcomes: [],
      changes: { objects: [], links: [] },
    },
  }
}

/** The run's execution, the kernel operation `ontology.migrate`, which every batch commit cites. */
async function createRunExecution(
  storage: Pick<Storage, "executions">,
  projectId: string,
  runId: string
): Promise<string> {
  const scope = createKernelScope({
    projectId,
    operation: { type: "ontology.migrate", runId },
    source: { type: "http", requestId: runId },
    correlationId: runId,
  })

  await ensureExecutionRecord(storage.executions, {
    ...executionRecordInputFromRuntime({
      execution: scope.execution,
      runtimeAuthorization: scope.authorization,
    }),
    requesterGroupIds: [],
  })
  return scope.execution.id
}

/** For history only: a function counts by its source. */
function migrationHash(migration: MigrationDefinition): string {
  const steps = migration.steps.map((step) =>
    Object.fromEntries(
      Object.entries(step).map(([key, value]) => [
        key,
        typeof value === "function" ? value.toString() : value,
      ])
    )
  )
  return sha256Canonical({ id: migration.id, objectTypeId: migration.objectTypeId, steps })
}

function migrationStorage(storage: Pick<Storage, "ontology">): OntologyMigrationStorage {
  if (storage.ontology.migrations) return storage.ontology.migrations

  throw new Error(
    "[Sixb] This storage provider cannot apply ontology migrations. Use PostgreSQL, SQLite or " +
      "in-memory storage."
  )
}
