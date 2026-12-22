import type { LakeStorage } from "../lake-storage/types"
import type { OntologyDefinitionCatalog } from "../ontology/registry"
import type { PipelineDefinition } from "../pipelines/types"
import type { ProjectionDefinitionCatalog } from "../projections/registry"
import type { OntologySourceStorage } from "../storage/ontology"
import {
  type AppliedVersionRead,
  appliedContribution,
  errorMessage,
  producingPipelines,
  type SourceProjection,
  sentence,
  unnamedVersionsContribution,
} from "./applied-markings-contribution"
import {
  type AppliedContribution,
  type AppliedMarkingsSnapshot,
  assembleAppliedMarkings,
  NO_APPLIED_MARKINGS,
  NO_CONTRIBUTION,
} from "./applied-markings-snapshot"
import type { DatasetVersionMarkings } from "./dataset-version-markings"

/**
 * Objects keep the markings of the dataset version they were projected from.
 *
 * Startup checks the code: each projected property declares the markings its column carries. The
 * objects a projection applied may predate that code. When a property stops declaring a marking
 * its applied version still carries on the column, the objects still hold those values. Until the
 * projection applies a version the code allows, each such property keeps the marking (its
 * surplus), and an object type or link whose key column carries markings is unreadable to readers
 * lacking them, like a type they have no view grant for.
 *
 * A projection applies a version in several commits. Until the last one its objects hold values of
 * every version it started from, so each of those versions adds its own markings. When its runs fail
 * version after version, the source names the latest ones only, and the others count as carrying
 * every marking.
 *
 * Lifecycle: the snapshot is read when a read needs it, with no background work.
 * - A read reads it with one storage query for the projections' active sources; only projections
 *   whose applied version or definition changed are classified again. A project whose columns
 *   carry no marking reads nothing.
 * - A read uses a snapshot younger than {@link APPLIED_MARKINGS_FRESH_MS}. An older one, up to
 *   {@link APPLIED_MARKINGS_MAX_AGE_MS}, is used while one refresh runs behind the read. Past that
 *   age, or before any snapshot, the read waits for a refresh and fails if it fails or hangs past
 *   the same bound. Other servers so see a newly applied version within seconds.
 * - A host that applies a projection invalidates the snapshot, so its next read refreshes first:
 *   `sixb dev` sees a version at once.
 */
export interface AppliedMarkings {
  /** Whether readers with these clearances can be denied anything the code alone allows. */
  affects(clearances: ReadonlySet<string>): boolean
  /** The current snapshot, refreshed on demand. */
  current(): Promise<AppliedMarkingsSnapshot>
  /** A projection applied a version in this process: the next read refreshes first. */
  invalidate(): void
}

export interface AppliedMarkingsOptions {
  readonly projectId: string
  readonly ontology: Pick<OntologyDefinitionCatalog, "getObjectTypeById">
  readonly projections: Pick<ProjectionDefinitionCatalog, "listObjects" | "listLinks">
  /** The revision of a projection's current definition. */
  readonly revisionOf: (projectionId: string) => string
  readonly pipelines: readonly PipelineDefinition[]
  readonly versionMarkings: DatasetVersionMarkings
  readonly lakeStorage: Pick<LakeStorage, "getVersion">
  readonly sources: Pick<OntologySourceStorage, "listActive">
  /** A monotonic clock in milliseconds. */
  readonly now?: () => number
  /** For this repo's tests: the bound past which a read waits, and a refresh fails. */
  readonly maxAgeMs?: number
}

/** A read uses a snapshot younger than this as it is. */
export const APPLIED_MARKINGS_FRESH_MS = 5_000
/** A read waits for a snapshot older than this, and a refresh that takes longer fails. */
export const APPLIED_MARKINGS_MAX_AGE_MS = 10_000

/** What one version a projection applied adds, kept by projection, version and revision. */
interface AppliedState {
  /** The version could not be read: seal now, read it again on the next refresh. */
  readonly retry: boolean
  readonly contribution: AppliedContribution
}

export function createAppliedMarkings(options: AppliedMarkingsOptions): AppliedMarkings {
  const maxAgeMs = options.maxAgeMs ?? APPLIED_MARKINGS_MAX_AGE_MS
  const freshMs = Math.min(APPLIED_MARKINGS_FRESH_MS, maxAgeMs / 2)
  const now = options.now ?? (() => performance.now())
  const versionMarkings = options.versionMarkings
  let pipelineOf: ((datasetId: string) => string | undefined) | undefined

  let snapshot: AppliedMarkingsSnapshot | undefined
  let fingerprint: string | undefined
  let refreshedAt = 0
  let states = new Map<string, AppliedState>()
  let generation = 0
  let refreshedGeneration = -1
  let inflight: Promise<void> | undefined

  // Only the latest refresh may publish: one past its deadline is abandoned.
  let latestRun = 0
  let failing = false
  const warned = new Set<string>()

  const refresh = (): Promise<void> => {
    if (inflight) return inflight

    latestRun += 1
    const run = latestRun

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        latestRun += 1
        reject(
          new Error(
            `[Sixb] Reading the dataset versions projections applied took longer than ${maxAgeMs / 1000}s.`
          )
        )
      }, maxAgeMs)
      timer.unref?.()
    })

    const work = read(run)
    // The deadline may settle first; the abandoned read must not report an unhandled rejection.
    work.catch(() => {})

    inflight = Promise.race([work, deadline]).finally(() => {
      clearTimeout(timer)
      inflight = undefined
    })

    return inflight
  }

  const read = async (run: number) => {
    const startedAt = now()
    const startedGeneration = generation

    const active = await options.sources.listActive({ projectId: options.projectId })
    const projections = new Map<string, SourceProjection>(
      [...options.projections.listObjects(), ...options.projections.listLinks()].map(
        (projection) => [projection.id, projection]
      )
    )

    const next = new Map<string, AppliedState>()
    await Promise.all(
      active.map(async (source) => {
        // A source the code no longer declares is read under the code's markings.
        const projection = projections.get(source.source.projectionId)
        if (!projection) return
        pipelineOf ??= producingPipelines(options.pipelines)
        const context = {
          ontology: options.ontology,
          revisionOf: options.revisionOf,
          everyMarking: versionMarkings.everyMarking(),
          pipelineOf,
        }

        if (!source.datasetVersion) {
          const contribution = unnamedVersionsContribution(projection, context)
          next.set(JSON.stringify([projection.id]), { retry: false, contribution })
          return
        }

        const key = JSON.stringify([
          projection.id,
          source.datasetVersion.datasetId,
          source.datasetVersion.versionId,
          source.projectionRevision,
        ])

        const previous = states.get(key)
        if (previous && !previous.retry) {
          next.set(key, previous)
          return
        }

        const version = await readVersion(source.datasetVersion)
        const contribution = appliedContribution(projection, source, version, context)

        next.set(key, { retry: version.kind !== "read", contribution })
      })
    )

    if (run !== latestRun) return

    states = next
    failing = false
    publish(next)
    refreshedAt = startedAt
    refreshedGeneration = startedGeneration
  }

  /** Read and classify a version; a version that cannot be read is sealed, then read again. */
  const readVersion = async (ref: {
    readonly datasetId: string
    readonly versionId: string
  }): Promise<AppliedVersionRead> => {
    try {
      const version = await options.lakeStorage.getVersion(ref.datasetId, ref.versionId)
      if (!version) return { kind: "missing" }
      return { kind: "read", version, classification: versionMarkings.classify(version) }
    } catch (error) {
      return { kind: "failed", error }
    }
  }

  const publish = (next: ReadonlyMap<string, AppliedState>) => {
    const contributions = [...next]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .flatMap(([, state]) => (state.contribution === NO_CONTRIBUTION ? [] : [state.contribution]))
    const nextFingerprint = JSON.stringify(contributions)

    // Equal content keeps the same object, so clearances resolved for it stay cached.
    if (snapshot && nextFingerprint === fingerprint) return

    snapshot = assembleAppliedMarkings(contributions)
    fingerprint = nextFingerprint

    const sealed = new Set(
      snapshot.notices.filter((notice) => notice.sealed).map((notice) => notice.projectionId)
    )

    // A projection sealed again after it was cleared warns again.
    for (const projectionId of warned) if (!sealed.has(projectionId)) warned.delete(projectionId)

    for (const notice of snapshot.notices) {
      if (!notice.sealed || warned.has(notice.projectionId)) continue
      warned.add(notice.projectionId)
      console.warn(notice.message)
    }
  }

  /** One refresh behind reads that keep using the snapshot; a failure is reported once a streak. */
  const refreshBehind = () => {
    if (inflight) return
    refresh().catch((error: unknown) => {
      if (failing) return
      failing = true
      console.warn(
        `[Sixb] Could not read the dataset versions projections applied: ${sentence(errorMessage(error))} Reads keep the markings read before for up to ${maxAgeMs / 1000}s, then fail until it succeeds.`
      )
    })
  }

  const current = async (): Promise<AppliedMarkingsSnapshot> => {
    if (versionMarkings.everyMarking().size === 0) return NO_APPLIED_MARKINGS

    // An invalidation during a refresh is only covered by a refresh that starts after it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (snapshot && refreshedGeneration === generation) {
        const age = now() - refreshedAt
        if (age < freshMs) return snapshot
        if (age <= maxAgeMs) {
          refreshBehind()
          return snapshot
        }
      }

      try {
        await refresh()
      } catch (error) {
        if (snapshot && now() - refreshedAt <= maxAgeMs) return snapshot
        throw new Error(
          `[Sixb] Cannot read the dataset versions projections applied, so markings cannot be enforced: ${errorMessage(error)}`,
          { cause: error }
        )
      }
    }

    if (!snapshot) throw new Error("[Sixb] Applied markings were not read.")
    return snapshot
  }

  return {
    affects: (clearances) => {
      for (const markingId of versionMarkings.everyMarking()) {
        if (!clearances.has(markingId)) return true
      }
      return false
    },
    current,
    // Also before the first snapshot: a read in flight may have listed the sources before it.
    invalidate: () => {
      generation += 1
    },
  }
}
