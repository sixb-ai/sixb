import { posix } from "node:path"
import type {
  AgentToolFile,
  AgentToolFilePutInput,
  AgentToolFiles,
  SandboxFileRecord,
} from "@sixb/core"
import { AgentToolPublicError } from "@sixb/core"
import { ARTIFACT_LIMITS, type ArtifactKind, artifactSizeLimits } from "@sixb/core/artifacts"
import {
  AGENT_FILE_MAX_BYTES,
  type AgentRunFileStore,
  type AgentToolCallFile,
  storeAgentToolFile,
} from "@sixb/core/internal/agents"
import { SANDBOX_INLINE_BYTES } from "../sandbox-files"
import type { AgentSandboxHandle } from "../sandbox-handle"

export { AGENT_FILE_MAX_BYTES }
/**
 * What a run stores in all, the files its tools write and the artifacts it publishes: at least one
 * artifact version as large as most kinds' may be. A publish of a kind whose versions may hold
 * more, a file artifact's recording or a video's footage, may go past it by that much: see
 * `reserveArtifact`.
 */
const DEFAULT_RUN_MAX_BYTES = ARTIFACT_LIMITS.maxVersionBytes

interface CreateAgentToolFilesInput {
  readonly toolName: string
  readonly toolCallId: string
  readonly signal: AbortSignal
  readonly blobStorage: AgentRunFileStore
  readonly resolveSandbox: () => Promise<AgentSandboxHandle>
  readonly onPublished?: (file: AgentToolFile) => void
  /** Shared across every tool call in one run so parallel publishers cannot oversubscribe it. */
  readonly budget?: AgentFileBudget
  /** Test seam; production allows {@link AGENT_FILE_MAX_BYTES}. */
  readonly fileMaxBytes?: number
}

/** Atomic byte budget shared by every file publisher in one agent run. */
export class AgentFileBudget {
  #reservedBytes = 0
  /**
   * Content held by reservations, by digest. Blob storage keeps identical bytes once, so content a
   * run stores again, such as the unchanged files of an artifact's next version, counts once.
   */
  readonly #contents = new Map<string, { readonly sizeBytes: number; holders: number }>()

  constructor(readonly maxBytes = DEFAULT_RUN_MAX_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new Error("[SixbAgent] Agent file budget must be a safe non-negative integer.")
    }
  }

  get reservedBytes(): number {
    return this.#reservedBytes
  }

  reserve(bytes: number, toolName: string): AgentFileReservation {
    return this.#reserve(bytes, toolName, this.maxBytes)
  }

  /**
   * A reservation for publishing an artifact of `kind`, which may take the run past `maxBytes` by
   * as much more as one version of its kind may hold than other kinds': a file artifact's 2 GiB,
   * a video's 8 GiB.
   * Every other file the run stores stays within `maxBytes`.
   */
  reserveArtifact(kind: ArtifactKind, bytes: number, toolName: string): AgentFileReservation {
    const headroom = artifactSizeLimits(kind).maxVersionBytes - ARTIFACT_LIMITS.maxVersionBytes
    return this.#reserve(bytes, toolName, this.maxBytes + Math.max(0, headroom))
  }

  #reserve(bytes: number, toolName: string, limitBytes: number): AgentFileReservation {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error("[SixbAgent] Agent file reservation must be a safe non-negative integer.")
    }
    this.add(bytes, toolName, limitBytes)
    return new AgentFileReservation(this, bytes, toolName, limitBytes)
  }

  /** Counts `bytes`, unless the run would then hold more than `limitBytes`. */
  add(bytes: number, toolName: string, limitBytes = this.maxBytes): void {
    if (this.#reservedBytes + bytes > limitBytes) {
      throw toolFileError(toolName, `files exceed the ${limitBytes}-byte run limit`)
    }
    this.#reservedBytes += bytes
  }

  release(bytes: number): void {
    this.#reservedBytes -= bytes
  }

  /** Counts content's bytes when no reservation holds the same digest yet, and nothing after. */
  holdContent(
    digest: string,
    sizeBytes: number,
    toolName: string,
    limitBytes = this.maxBytes
  ): void {
    const held = this.#contents.get(digest)
    if (held) {
      held.holders += 1
      return
    }
    this.add(sizeBytes, toolName, limitBytes)
    this.#contents.set(digest, { sizeBytes, holders: 1 })
  }

  releaseContent(digest: string): void {
    const held = this.#contents.get(digest)
    if (!held) return
    held.holders -= 1
    if (held.holders > 0) return
    this.#contents.delete(digest)
    this.release(held.sizeBytes)
  }
}

export class AgentFileReservation {
  #bytes: number
  readonly #contents: string[] = []
  #released = false

  constructor(
    private readonly budget: AgentFileBudget,
    bytes: number,
    private readonly toolName: string,
    /** How much the run may hold once this reservation's bytes are counted. */
    private readonly limitBytes: number
  ) {
    this.#bytes = bytes
  }

  add(bytes: number): void {
    this.budget.add(bytes, this.toolName, this.limitBytes)
    this.#bytes += bytes
  }

  /** Reserves bytes whose SHA-256 is `digest`, unless the run already counts the same content. */
  addContent(digest: string, sizeBytes: number): void {
    this.budget.holdContent(digest, sizeBytes, this.toolName, this.limitBytes)
    this.#contents.push(digest)
  }

  release(): void {
    if (this.#released) return
    this.#released = true
    this.budget.release(this.#bytes)
    for (const digest of this.#contents) this.budget.releaseContent(digest)
  }
}

/**
 * The file publisher of one of the harness's own tool calls: each file is stored as a project
 * tool's is, counted against the run's budget, and copied into the sandbox at its path.
 */
export function createAgentToolFiles(input: CreateAgentToolFilesInput): AgentToolFiles {
  const budget = input.budget ?? new AgentFileBudget()

  return Object.freeze({
    async put(fileInput: AgentToolFilePutInput) {
      const reservation = budget.reserve(0, input.toolName)
      let published = false
      try {
        const stored = await storeAgentToolFile({
          toolName: input.toolName,
          toolCallId: input.toolCallId,
          file: fileInput,
          store: input.blobStorage,
          signal: input.signal,
          onBytes: (sizeBytes) => reservation.add(sizeBytes),
          ...(input.fileMaxBytes === undefined ? {} : { fileMaxBytes: input.fileMaxBytes }),
        })
        const file = await copyToSandbox(input, stored, stored.bytes)
        published = true
        return file
      } finally {
        if (!published) reservation.release()
      }
    },
  })
}

/**
 * Copy the files a project tool stored into the sandbox, at the paths it was told, each counted
 * against the run's budget as the harness's own tools' files are. The call stored no more than the
 * budget had left when it started.
 */
export async function installAgentToolFiles(input: {
  readonly toolName: string
  readonly files: readonly AgentToolCallFile[]
  readonly blobStorage: AgentRunFileStore
  readonly resolveSandbox: () => Promise<AgentSandboxHandle>
  readonly budget: AgentFileBudget
  readonly signal: AbortSignal
  readonly onPublished?: (file: AgentToolFile) => void
}): Promise<void> {
  if (input.files.length === 0) return
  const handle = await input.resolveSandbox()
  input.signal.throwIfAborted()

  // Written a batch at a time, up to SANDBOX_INLINE_BYTES: small files share a request. A file's
  // reservation is released when it is not written.
  let batch: {
    readonly file: AgentToolCallFile
    readonly record: SandboxFileRecord
    readonly reservation: AgentFileReservation
  }[] = []
  let batchBytes = 0
  const write = async () => {
    const written = batch
    batch = []
    batchBytes = 0
    if (written.length === 0) return
    try {
      await handle.sandbox.writeFiles(written.map(({ record }) => record))
      input.signal.throwIfAborted()
    } catch (error) {
      for (const { reservation } of written) reservation.release()
      throw error
    }
    for (const { file, record } of written) {
      input.onPublished?.({
        fileRef: file.fileRef,
        sandboxPath: posix.resolve(handle.sandbox.workingDirectory, record.path),
      })
    }
  }

  try {
    for (const file of input.files) {
      input.signal.throwIfAborted()
      const reservation = input.budget.reserve(0, input.toolName)
      let contents: Uint8Array
      try {
        reservation.add(file.fileRef.sizeBytes)
        contents = new Uint8Array(
          await new Response(await input.blobStorage.open(file.fileRef.blobId)).arrayBuffer()
        )
        if (batchBytes + contents.byteLength > SANDBOX_INLINE_BYTES) await write()
      } catch (error) {
        reservation.release()
        throw error
      }
      const record = { path: posix.join(handle.contextDirectory, file.path), contents }
      batch.push({ file, record, reservation })
      batchBytes += contents.byteLength
    }
    await write()
  } catch (error) {
    for (const { reservation } of batch) reservation.release()
    throw error
  }
}

async function copyToSandbox(
  input: {
    readonly resolveSandbox: () => Promise<AgentSandboxHandle>
    readonly signal: AbortSignal
    readonly onPublished?: (file: AgentToolFile) => void
  },
  stored: AgentToolCallFile,
  bytes: Uint8Array
): Promise<AgentToolFile> {
  const handle = await input.resolveSandbox()
  input.signal.throwIfAborted()
  const path = posix.join(handle.contextDirectory, stored.path)
  await handle.sandbox.writeFiles([{ path, contents: bytes }])
  input.signal.throwIfAborted()
  const file = {
    fileRef: stored.fileRef,
    sandboxPath: posix.resolve(handle.sandbox.workingDirectory, path),
  }
  input.onPublished?.(file)
  return file
}

function toolFileError(toolName: string, message: string): AgentToolPublicError {
  return new AgentToolPublicError(`[SixbAgent] Agent tool '${toolName}' ${message}.`)
}
