import type {
  EditCommitResult,
  OntologyEditCommit,
  ProjectionCommitResult,
  ProjectionRunFinishInput,
  ProjectionSourceRef,
  ProjectionSourceReplacement,
  TelemetryAppend,
  TelemetryCommitResult,
} from "../materialization/model"
import type { BoundOntologyMaterializer } from "../materializer"
import type { ProjectionRunRecord } from "../storage"
import type { OntologySourceRecord } from "../storage/ontology"

export interface OntologyMutationRuntime {
  getProjectionSource?(source: ProjectionSourceRef): Promise<OntologySourceRecord | null>
  commitEdits(input: OntologyEditCommit): Promise<EditCommitResult>
  replaceProjection(input: ProjectionSourceReplacement): Promise<ProjectionCommitResult>
  /** Returns the run as it ended. */
  finishProjection(input: ProjectionRunFinishInput): Promise<ProjectionRunRecord>
  appendTelemetry(input: TelemetryAppend): Promise<TelemetryCommitResult>
}

const ontologyMutationRuntimeKey: unique symbol = Symbol("sixb.ontologyMutationRuntime")

interface OntologyMutationRuntimeOwner {
  readonly [ontologyMutationRuntimeKey]?: OntologyMutationRuntime
}

export function registerOntologyMutationRuntime(
  owner: object,
  runtime: OntologyMutationRuntime
): void {
  const registered = (owner as OntologyMutationRuntimeOwner)[ontologyMutationRuntimeKey]
  if (registered && registered !== runtime) {
    throw new Error("[Sixb] Ontology mutation runtime is already registered for this owner.")
  }
  Object.defineProperty(owner, ontologyMutationRuntimeKey, {
    configurable: false,
    enumerable: true,
    value: runtime,
    writable: false,
  })
}

export function getOntologyMutationRuntime(owner: object): OntologyMutationRuntime {
  const runtime = (owner as OntologyMutationRuntimeOwner)[ontologyMutationRuntimeKey]
  if (runtime) return runtime
  throw new Error("[Sixb] Ontology mutation runtime is not registered for this runtime context.")
}

/** Copies the opaque capability when an internal runtime context is reconstructed. */
export function shareOntologyMutationRuntime(source: object, target: object): void {
  registerOntologyMutationRuntime(target, getOntologyMutationRuntime(source))
}

/** Adapt an already-bound Materializer to the internal ontology mutation runtime. */
export function createOntologyMutationRuntime(input: {
  readonly materializer: BoundOntologyMaterializer
  readonly notifyCommittedFacts: () => void
  /** Called once a projection may have changed the dataset version its source applied. */
  readonly onProjectionApplied?: () => void
}): OntologyMutationRuntime {
  const applied = <TResult>(work: Promise<TResult>): Promise<TResult> =>
    work.finally(() => notifyWithoutAffecting(input.onProjectionApplied))

  const runtime: OntologyMutationRuntime = {
    getProjectionSource: (source) => input.materializer.projections.getActive(source),
    commitEdits: (command) =>
      commitAndNotify(() => input.materializer.edits.commit(command), input.notifyCommittedFacts),
    // A replacement takes several commits, and readers need not wait for the last one.
    replaceProjection: (command) =>
      applied(
        input.materializer.projections.replace({
          ...command,
          onCommit: (commit) => {
            notifyWithoutAffecting(input.onProjectionApplied)
            if (commit.eventCount > 0) notifyWithoutAffectingCommit(input.notifyCommittedFacts)
            command.onCommit?.(commit)
          },
        })
      ),
    finishProjection: (command) => applied(input.materializer.projections.finishRun(command)),
    appendTelemetry: (command) =>
      commitAndNotify(
        () => input.materializer.telemetry.append(command),
        input.notifyCommittedFacts
      ),
  }
  return Object.freeze(runtime)
}

async function commitAndNotify<TResult extends { readonly eventCount: number }>(
  commit: () => Promise<TResult>,
  notify: () => void
): Promise<TResult> {
  const result = await commit()
  if (result.eventCount > 0) notifyWithoutAffectingCommit(notify)
  return result
}

function notifyWithoutAffectingCommit(notify: () => void): void {
  try {
    notify()
  } catch (error) {
    // The ontology commit is already durable. A wake-up failure must never turn it into an apparent
    // mutation failure; the orchestrator's ontology maintenance remains the correctness fallback.
    console.error("[Sixb] Failed to wake the ontology outbox dispatcher:", error)
  }
}

function notifyWithoutAffecting(notify: (() => void) | undefined): void {
  try {
    notify?.()
  } catch (error) {
    console.error("[Sixb] Failed to report an applied projection:", error)
  }
}
