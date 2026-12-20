import type { ProjectionCommitResult } from "../../materialization/model"
import type {
  LockMaterializationInput,
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationWorkRecord,
  WriteSourceChunkInput,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { withSerializationRetry } from "../execution/commit-lifecycle"
import { applyStagedWork, stageWorkBounded } from "../execution/work-executor"
import { throwIfAborted } from "../shared/abort"
import { together } from "../shared/together"
import type { ChunkPlanInput } from "./plan-chunk"

/** What a run asserts from now on, and which objects it has yet to bring the links of. */
export type SourceWrite = Required<
  Pick<WriteSourceChunkInput, "writes" | "deletes" | "linksPending">
>

/** One commit of a run, whatever it changes. */
export interface SourceCommit extends ChunkPlanInput {
  readonly sourceWrite: Omit<WriteSourceChunkInput, keyof SourceWrite>
  /** The commit that wrote the source last, which one that writes its record replaces. */
  readonly expectedSourceCommitId: string | null
  /** The most links around the objects it brings or takes away that it changes. */
  readonly mostLinks: number
  readonly signal?: AbortSignal
  /** Locks the run and checks this process still holds it. */
  readonly fence: (storage: MaterializerTransaction) => Promise<void>
}

/** Ends a commit's transaction with nothing written, and says what it found. */
export class RolledBackCommit<TOutcome> extends Error {
  constructor(readonly outcome: TOutcome) {
    super("[Sixb] A projection commit changed nothing.")
  }
}

/** Runs a commit's transaction, again when another commit overtook it. */
export async function runSourceCommit<TOutcome>(
  context: MaterializerContext,
  source: SourceCommit,
  run: (storage: MaterializerTransaction, alone: boolean) => Promise<TOutcome>
): Promise<TOutcome> {
  try {
    return await withSerializationRetry(context, ({ alone }) => {
      throwIfAborted(source.signal)
      return context.storage.transaction((storage) => run(storage, alone), {
        isolation: "readCommitted",
      })
    })
  } catch (error) {
    if (error instanceof RolledBackCommit) return error.outcome
    throw error
  }
}

/** Fences the run and locks what the commit names. Returns the header its session begins with. */
export async function lockSourceCommit(
  storage: MaterializerTransaction,
  source: SourceCommit,
  locks: Omit<LockMaterializationInput, "header">
): Promise<MaterializationPlanHeader> {
  const { commit, sourceWrite, expectedSourceCommitId } = source
  const header = {
    commit,
    expected: {
      sources:
        sourceWrite.step.kind === "continues"
          ? []
          : [{ source: sourceWrite.source, lastCommitId: expectedSourceCommitId }],
      objects: [],
      links: [],
      linkScopes: [],
      points: [],
    },
  }

  await together([
    source.fence(storage),
    storage.ontology.materializations.lock({ header, ...locks }),
  ])
  return header
}

/** Writes what the commit planned: the source, the objects and links, and their events. */
export async function finishSourceCommit(
  context: MaterializerContext,
  storage: MaterializerTransaction,
  session: MaterializationSession,
  source: SourceCommit,
  planned: { readonly write: SourceWrite; readonly work: readonly MaterializationWorkRecord[] }
): Promise<ProjectionCommitResult> {
  const { ontology } = storage
  const { commit, signal } = source

  await together([
    ontology.sources.writeChunk({ ...source.sourceWrite, ...planned.write }),
    stageWorkBounded(context, ontology.materializations, session, planned.work),
  ])
  const eventCount = await applyStagedWork(context, storage, session, {
    projection: true,
    readUniqueValues: true,
    ...(signal ? { signal } : {}),
  })
  throwIfAborted(signal)

  const result: ProjectionCommitResult = {
    kind: "projection",
    commitId: commit.id,
    created: true,
    eventCount,
    committedAt: commit.committedAt,
  }
  await ontology.materializations.finalize({ session, result })
  return result
}
