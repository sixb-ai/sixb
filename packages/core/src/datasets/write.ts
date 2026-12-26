import type { BlobStorage, FileRef } from "../blob-storage"
import { isFileRef } from "../blob-storage"
import { isValidFileRef } from "../blob-storage/validation"
import type { DatasetMergeCommitResult } from "../lake-storage/merge"
import { getDatasetMergeChangeValidationError } from "../lake-storage/merge-validation"
import type {
  DatasetProducer,
  DatasetRow,
  DatasetWriteMode,
  LakeStorage,
} from "../lake-storage/types"
import type { MergeChange } from "./changes"
import { DatasetValidationError } from "./errors"
import type { DatasetDefinition } from "./types"
import { getDatasetRowValidationFailure } from "./validation"

export interface DatasetWriteValue {
  readonly value: unknown
}

export interface WriteDatasetInput<TValue extends DatasetWriteValue = DatasetWriteValue> {
  readonly lakeStorage: LakeStorage
  readonly blobStorage: Pick<BlobStorage, "stat">
  readonly dataset: DatasetDefinition
  readonly mode: DatasetWriteMode | "merge"
  readonly signal: AbortSignal
  /** Lazy so a merge's latest-version guard is checked before fetching source data. */
  readValues(): Promise<Iterable<TValue> | AsyncIterable<TValue>>
  readonly producer?: DatasetProducer
  readonly expectedLatestVersionId?: string
  /**
   * Refuse the commit if the dataset moved since the source was read, when no version was asked
   * for. A merge has this already, or rebases on purpose: only a plain write needs it.
   */
  readonly guardLatestVersion?: boolean
  /**
   * Commit a first version even when the write changes nothing, so the dataset exists, empty, for
   * whatever reads it. Without it, a merge or an append that brings no rows commits nothing.
   */
  readonly createInitialVersion?: boolean
  readonly commitMessage?: string
  /** Diagnostic label for the caller, including its component prefix. */
  readonly sourceLabel?: string
  /** Progress includes validated values even if the operation subsequently fails. */
  onRead?(rowsRead: number): void
  /** Attach caller-owned source provenance to a validation failure. */
  mapValidationError?(error: unknown, value: TValue, itemIndex: number): unknown
  /**
   * Runs once the source is exhausted, right before the commit, and after `guardLatestVersion`
   * took its version: a commit this does not see lands after the guard. Rejecting stops the commit,
   * so a caller can prove it still owns the write and record what it read beforehand.
   */
  beforeCommit?(): Promise<void>
}

export { findProducedVersion, newestVersions } from "./produced-version"
export { datasetVersionCommittedEvent } from "./version-event"

export type WriteDatasetResult = DatasetMergeCommitResult & { readonly rowsRead: number }

/**
 * The definition the lake receives. Markings are enforced from the registered definition and never
 * stored, so a stored schema cannot keep a classification the code has since changed.
 */
export function lakeDatasetDefinition(dataset: DatasetDefinition): DatasetDefinition {
  if (!dataset.schema.columns.some((column) => column.markings)) return dataset
  return {
    ...dataset,
    schema: { columns: dataset.schema.columns.map(({ markings: _markings, ...column }) => column) },
  }
}

/**
 * Validate, stage, and commit one dataset write using existing lake sessions.
 *
 * The caller owns fetching/cancelling its source, execution bookkeeping, and publishing the
 * dataset-update notification for a `created` result. This operation returns immediately after
 * the lake commit; it does not wait for downstream pipelines or projections.
 */
export async function writeDataset<TValue extends DatasetWriteValue>(
  input: WriteDatasetInput<TValue>
): Promise<WriteDatasetResult> {
  const { lakeStorage, signal } = input
  const dataset = lakeDatasetDefinition(input.dataset)
  let abortWrite: (() => Promise<void>) | undefined
  let rowsRead = 0
  const onRead = () => {
    rowsRead += 1
    input.onRead?.(rowsRead)
  }

  throwIfAborted(signal)
  await lakeStorage.createDataset(dataset)
  try {
    throwIfAborted(signal)
    const reconcileSnapshot = dataset.sequenceBy !== undefined && input.mode === "snapshot"
    if (input.mode === "merge" || reconcileSnapshot) {
      const session = await lakeStorage.beginMerge({
        dataset,
        expectedLatestVersionId: input.expectedLatestVersionId,
        producer: input.producer,
      })
      abortWrite = () => session.abort()
      throwIfAborted(signal)
      const values = await input.readValues()
      throwIfAborted(signal)
      await session.writeChanges(
        validatedValues(
          input,
          values,
          async (value, itemIndex) =>
            reconcileSnapshot
              ? { kind: "upsert" as const, row: await validateRow(value, input, itemIndex) }
              : validateMergeChange(value, input, itemIndex),
          onRead
        )
      )
      throwIfAborted(signal)
      await input.beforeCommit?.()
      const result = await session.commit({
        commitMessage: input.commitMessage,
        createInitialVersion: reconcileSnapshot || input.createInitialVersion === true,
        retryOnConflict: dataset.sequenceBy !== undefined,
        signal,
      })
      return { ...result, rowsRead }
    }

    const values = await input.readValues()
    throwIfAborted(signal)
    const session = await lakeStorage.beginWrite({
      dataset,
      mode: input.mode,
      producer: input.producer,
    })
    abortWrite = () => session.abort()
    await session.writeRows(
      validatedValues(
        input,
        values,
        (value, itemIndex) => validateRow(value, input, itemIndex),
        onRead
      )
    )
    throwIfAborted(signal)

    // An empty append adds nothing, unless it is the first write of a dataset asked to exist.
    if (rowsRead === 0 && input.mode === "append") {
      const version = await lakeStorage.getLatestVersion(dataset.id)

      if (version !== null || !input.createInitialVersion) {
        await session.abort()
        return { outcome: "unchanged", version, rowsRead }
      }
    }

    const expectedLatestVersionId = await commitGuard(input, dataset)

    await input.beforeCommit?.()
    const { outcome, ...version } = await session.commit({
      expectedLatestVersionId,
      commitMessage: input.commitMessage,
    })
    return { outcome, version, rowsRead }
  } catch (error) {
    // Cleanup must not replace the source, validation, cancellation, or commit failure.
    await abortWrite?.().catch(() => {})
    throw error
  }
}

async function commitGuard<TValue extends DatasetWriteValue>(
  input: WriteDatasetInput<TValue>,
  dataset: DatasetDefinition
): Promise<string | null | undefined> {
  if (input.expectedLatestVersionId !== undefined || !input.guardLatestVersion) {
    return input.expectedLatestVersionId
  }

  const latest = await input.lakeStorage.getLatestVersion(dataset.id)
  return latest?.versionId ?? null
}

/**
 * Validate merge changes exactly as a merge write validates them, without writing: complete rows,
 * primary-key deletes, source sequences, and the blobs rows reference. Returns them in order.
 *
 * A change found invalid throws a `DatasetValidationError`; any other error, such as blob storage
 * failing to answer, is thrown as it is.
 */
export async function validateDatasetMergeChanges(
  input: Pick<WriteDatasetInput, "dataset" | "blobStorage" | "signal" | "sourceLabel">,
  values: Iterable<unknown> | AsyncIterable<unknown>
): Promise<MergeChange<DatasetRow, DatasetRow>[]> {
  const changes: MergeChange<DatasetRow, DatasetRow>[] = []

  for await (const value of values) {
    throwIfAborted(input.signal)
    changes.push(await validateMergeChange(value, input, changes.length + 1))
  }

  throwIfAborted(input.signal)
  return changes
}

async function* validatedValues<TValue extends DatasetWriteValue, TResult>(
  input: WriteDatasetInput<TValue>,
  values: Iterable<TValue> | AsyncIterable<TValue>,
  validate: (value: unknown, itemIndex: number) => Promise<TResult>,
  onRead: () => void
): AsyncIterable<TResult> {
  let itemIndex = 0
  for await (const sourceValue of values) {
    throwIfAborted(input.signal)
    itemIndex += 1
    let value: TResult
    try {
      value = await validate(sourceValue.value, itemIndex)
    } catch (error) {
      throw input.mapValidationError
        ? input.mapValidationError(error, sourceValue, itemIndex)
        : error
    }
    onRead()
    yield value
  }
}

function sourceLabel(input: Pick<WriteDatasetInput, "dataset" | "sourceLabel">): string {
  return input.sourceLabel ?? `[Sixb] Dataset '${input.dataset.id}' writer`
}

type ValidationInput = Pick<WriteDatasetInput, "dataset" | "blobStorage" | "sourceLabel">

async function validateRow(
  value: unknown,
  input: ValidationInput,
  itemIndex: number
): Promise<DatasetRow> {
  const validationError = getDatasetRowValidationFailure(value, input.dataset)
  if (validationError) {
    throw new DatasetValidationError(
      `${sourceLabel(input)} returned an invalid row at item ${itemIndex}. ${validationError.message}`,
      { cause: validationError }
    )
  }
  // The validator above establishes the row shape.
  const row = value as DatasetRow
  await verifyRowFileRefs(row, input, itemIndex)
  return row
}

async function validateMergeChange(
  value: unknown,
  input: ValidationInput,
  itemIndex: number
): Promise<MergeChange<DatasetRow, DatasetRow>> {
  const validationError = getDatasetMergeChangeValidationError(value, input.dataset)
  if (validationError) {
    throw new DatasetValidationError(
      `${sourceLabel(input)} returned an invalid merge change at item ${itemIndex}. ${validationError}`
    )
  }
  const change = value as MergeChange<DatasetRow, DatasetRow>
  if (change.kind === "upsert") await verifyRowFileRefs(change.row, input, itemIndex)
  return change
}

async function verifyRowFileRefs(
  row: DatasetRow,
  input: ValidationInput,
  itemIndex: number
): Promise<void> {
  for (const column of input.dataset.schema.columns) {
    if (column.type !== "fileRef") continue
    const value = row[column.name]
    if (isFileRef(value)) await verifyFileRef(value, input, column.name, itemIndex)
  }
}

async function verifyFileRef(
  fileRef: FileRef,
  input: ValidationInput,
  columnName: string,
  itemIndex: number
): Promise<void> {
  const context = `${sourceLabel(input)} returned row ${itemIndex} with dataset '${input.dataset.id}' column '${columnName}'`
  if (!isValidFileRef(fileRef)) {
    throw new DatasetValidationError(
      `${context} with an invalid mediaType; use one media type, such as "application/pdf".`
    )
  }
  const blobInfo = await input.blobStorage.stat(fileRef.blobId)
  if (!blobInfo) {
    throw new DatasetValidationError(`${context} referencing unknown blob '${fileRef.blobId}'.`)
  }
  if (blobInfo.digest !== fileRef.digest) {
    throw new DatasetValidationError(
      `${context} referencing blob '${fileRef.blobId}' with digest '${fileRef.digest}', but blob storage has '${blobInfo.digest}'.`
    )
  }
  if (blobInfo.sizeBytes !== fileRef.sizeBytes) {
    throw new DatasetValidationError(
      `${context} referencing blob '${fileRef.blobId}' with size ${fileRef.sizeBytes}, but blob storage has ${blobInfo.sizeBytes}.`
    )
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error(
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "[Sixb] Dataset write was cancelled."
  )
  error.name = "AbortError"
  throw error
}
