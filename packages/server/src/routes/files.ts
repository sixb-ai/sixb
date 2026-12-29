import {
  type BlobDigest,
  DEFAULT_SIMPLE_FILE_UPLOAD_BYTES,
  type FileRef,
  type SixbHostView,
} from "@sixb/core"
import { supportsDirectUpload, supportsRangeRead } from "@sixb/core/blob-storage/server"
import {
  canonicalMediaType,
  inferFileMediaType,
  UNTYPED_MEDIA_TYPE,
} from "@sixb/core/internal/blob-storage"
import { createFileUploadId, createUploadExpiresAt } from "@sixb/core/internal/storage"
import { type FileUploadSession, FileUploadSessionError } from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requestActor, requestAuthState, requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema, SuccessResponseSchema } from "../schemas/common"
import {
  CompleteFileUploadBodySchema,
  CreateFileUploadBodySchema,
  CreateFileUploadResponseSchema,
  FileRefSchema,
  FileUploadIdParamsSchema,
  FileUploadPartParamsSchema,
  SignedFileUploadPartSchema,
} from "../schemas/files"
import { handleRouteError, unconfiguredStorageResponse } from "../utils/http"
import { readRequestBodyWithLimit, streamRequestBodyWithLimit } from "../utils/request-body"
// The simple-upload ceiling lives in @sixb/core so the client staged-switch
// threshold and this server limit stay a single source of truth. The body limit
// adds headroom for multipart/form-data encoding overhead on the `POST /api/files`
// form route (it is unrelated to the removed multipart upload strategy).
export const DEFAULT_SIMPLE_FILE_UPLOAD_BODY_BYTES = DEFAULT_SIMPLE_FILE_UPLOAD_BYTES + 1024 * 1024

/**
 * The most an Agent run uploads through its run token, whatever it sends the files for: a video at
 * its largest, 8 GiB, with room to change it. An upload counts as it starts, finished or not.
 */
const AGENT_RUN_MAX_UPLOAD_BYTES = 10 * 1024 ** 3

export function registerFileRoutes(app: Elysia, host: SixbHostView) {
  const uploadSessions = host.storage.fileUploadSessions

  return app
    .post(
      "/api/files",
      async (context) => {
        const { request, set } = context
        try {
          const bytes = await readRequestBodyWithLimit(
            request,
            DEFAULT_SIMPLE_FILE_UPLOAD_BODY_BYTES,
            `File upload request exceeds the ${DEFAULT_SIMPLE_FILE_UPLOAD_BODY_BYTES} byte limit.`
          )
          const form = await new Response(bytes, {
            headers: { "content-type": request.headers.get("content-type") ?? "" },
          }).formData()
          const file = form.get("file")
          const logicalPath = form.get("logicalPath")

          if (!(file instanceof File)) {
            set.status = 400
            return { error: "Expected multipart field 'file' to be a file." }
          }

          if (logicalPath !== null && typeof logicalPath !== "string") {
            set.status = 400
            return { error: "Expected multipart field 'logicalPath' to be a string." }
          }

          if (file.size > DEFAULT_SIMPLE_FILE_UPLOAD_BYTES) {
            set.status = 413
            return {
              error: `File upload exceeds the ${DEFAULT_SIMPLE_FILE_UPLOAD_BYTES} byte limit.`,
            }
          }

          const refused = await runUploadRefusal(host, context, file.size)
          if (refused) {
            set.status = 413
            return { error: refused }
          }

          // A part without a type, or typed as bytes only, as a client sends a file it did not
          // type, is typed by its leading bytes, else its name, as a staged upload is.
          const declared = declaredMediaType(file.type)
          const mediaType =
            declared ??
            inferFileMediaType(
              file.name,
              new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer())
            )
          const fileRef = await host.blobStorage.put({
            body: file,
            fileName: file.name || undefined,
            mediaType,
            logicalPath: logicalPath ?? undefined,
          })

          return FileRefSchema.parse(fileRef)
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        // The handler reads the form itself, within its limit: Elysia must not parse it first.
        parse: "none",
        response: {
          200: FileRefSchema,
          400: ErrorResponseSchema,
          413: ErrorResponseSchema,
        },
        detail: {
          summary: "Upload a file",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "uploadFileRaw",
          security: accessTokenSecurityRequirement("uploadFileRaw"),
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["file"],
                  properties: {
                    file: {
                      type: "string",
                      format: "binary",
                    },
                    logicalPath: {
                      type: "string",
                    },
                  },
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/files/uploads",
      async (context) => {
        const { body, set } = context
        try {
          if (!uploadSessions) {
            return unconfiguredStorageResponse(set, "File upload session storage")
          }
          const parsed = CreateFileUploadBodySchema.parse(body)
          const authState = requestAuthState(context)
          // Content of no declared size is taken up to the simple-upload ceiling.
          const refused = await runUploadRefusal(
            host,
            context,
            parsed.sizeBytes ?? DEFAULT_SIMPLE_FILE_UPLOAD_BYTES
          )
          if (refused) {
            set.status = 413
            return { error: refused }
          }
          const principal = requestActor(requireRequestSixb(context))
          const uploadId = createFileUploadId()
          const expiresAt = createUploadExpiresAt()
          const expectedDigest = parsed.digest as BlobDigest | undefined
          // Agent sandboxes can reach the API for certain, and blob storage only if their
          // network allows it: default run-token uploads to server-routed staged uploads.
          const forceServerStrategy =
            parsed.strategy === "server" || authState.agentExecution !== undefined
          const providerUpload =
            !forceServerStrategy &&
            supportsDirectUpload(host.blobStorage) &&
            expectedDigest !== undefined &&
            parsed.sizeBytes !== undefined
              ? await host.blobStorage.createUpload({
                  uploadId,
                  expiresAt,
                  ...(parsed.fileName === undefined ? {} : { fileName: parsed.fileName }),
                  ...(parsed.mediaType === undefined ? {} : { mediaType: parsed.mediaType }),
                  ...(parsed.logicalPath === undefined ? {} : { logicalPath: parsed.logicalPath }),
                  ...(parsed.sizeBytes === undefined ? {} : { sizeBytes: parsed.sizeBytes }),
                  expectedDigest,
                })
              : undefined

          const session = await uploadSessions.create({
            id: uploadId,
            projectId: host.id,
            principal,
            strategy: providerUpload?.strategy ?? "server",
            expiresAt,
            ...(parsed.fileName === undefined ? {} : { fileName: parsed.fileName }),
            ...(parsed.mediaType === undefined ? {} : { mediaType: parsed.mediaType }),
            ...(parsed.logicalPath === undefined ? {} : { logicalPath: parsed.logicalPath }),
            ...(parsed.sizeBytes === undefined ? {} : { expectedSizeBytes: parsed.sizeBytes }),
            ...(expectedDigest === undefined ? {} : { expectedDigest }),
            ...(providerUpload === undefined ? {} : { providerUpload }),
          })

          set.status = 201
          return CreateFileUploadResponseSchema.parse(fileUploadResponse(session))
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        body: CreateFileUploadBodySchema,
        response: {
          201: CreateFileUploadResponseSchema,
          400: ErrorResponseSchema,
          413: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Create a staged file upload",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "createFileUpload",
          security: accessTokenSecurityRequirement("createFileUpload"),
        },
      }
    )
    .put(
      "/api/files/uploads/:uploadId/content",
      async (context) => {
        const { params, request, set } = context
        try {
          if (!uploadSessions) {
            return unconfiguredStorageResponse(set, "File upload session storage")
          }
          const principal = requestActor(requireRequestSixb(context))
          const session = await uploadSessions.getForPrincipal(params.uploadId, principal)
          if (session.status !== "pending") {
            throw terminalSessionError(session.status)
          }

          if (session.strategy !== "server") {
            set.status = 400
            return { error: "Upload content is only accepted for server staged uploads." }
          }

          const contentLengthSizeError = expectedContentLengthError(session, request)
          if (contentLengthSizeError) {
            set.status = 400
            return { error: contentLengthSizeError }
          }

          // The content goes to blob storage as it arrives: a staged upload may be far larger than
          // the server should hold. The size it declared bounds it, and the simple-upload ceiling
          // one that declared none. A body of the wrong size fails before blob storage keeps it.
          const content = checkedUploadContent(request, session.expectedSizeBytes)
          let fileRef: FileRef
          try {
            fileRef = await host.blobStorage.put({
              body: content.body,
              ...(session.fileName === undefined ? {} : { fileName: session.fileName }),
              ...(session.mediaType === undefined ? {} : { mediaType: session.mediaType }),
              ...(session.logicalPath === undefined ? {} : { logicalPath: session.logicalPath }),
            })
          } catch (error) {
            const refused = content.refused()
            if (!refused) throw error
            set.status = 400
            return { error: refused }
          }

          // Kept by now, but issued to no one: content that is not what was declared never
          // becomes the session's file.
          const digestError = expectedDigestError(session.expectedDigest, fileRef.digest)
          if (digestError) {
            set.status = 400
            return { error: digestError }
          }

          await uploadSessions.markUploaded(session.id, fileRef)
          return { success: true }
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: FileUploadIdParamsSchema,
        // The handler reads the content itself, once it knows the caller and the session, so
        // Elysia must not parse the body first.
        parse: "none",
        response: {
          200: SuccessResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          410: ErrorResponseSchema,
          413: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Upload staged file content through Sixb",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "uploadFileContent",
          security: accessTokenSecurityRequirement("uploadFileContent"),
          requestBody: {
            required: true,
            content: {
              "application/octet-stream": {
                schema: {
                  type: "string",
                  format: "binary",
                },
              },
            },
          },
        },
      }
    )
    .post(
      "/api/files/uploads/:uploadId/parts/:partNumber",
      async (context) => {
        const { params, set } = context
        try {
          if (!uploadSessions) {
            return unconfiguredStorageResponse(set, "File upload session storage")
          }
          const principal = requestActor(requireRequestSixb(context))
          const session = await uploadSessions.getForPrincipal(params.uploadId, principal)
          if (session.status !== "pending") {
            throw terminalSessionError(session.status)
          }

          if (
            session.strategy !== "multipart" ||
            session.providerUpload?.strategy !== "multipart"
          ) {
            set.status = 400
            return { error: "Upload session does not use multipart strategy." }
          }

          if (!supportsDirectUpload(host.blobStorage)) {
            set.status = 400
            return { error: "Blob storage does not support direct uploads." }
          }

          const signedPart = await host.blobStorage.signUploadPart({
            uploadId: session.id,
            stagingKey: session.providerUpload.stagingKey,
            providerUploadId: session.providerUpload.providerUploadId,
            partNumber: Number.parseInt(params.partNumber, 10),
            expiresAt: session.expiresAt,
          })
          await uploadSessions.addSignedPart(session.id, signedPart)

          return SignedFileUploadPartSchema.parse({
            ...signedPart,
            expiresAt: signedPart.expiresAt.toISOString(),
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: FileUploadPartParamsSchema,
        response: {
          200: SignedFileUploadPartSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          410: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Sign a staged multipart upload part",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "signFileUploadPart",
          security: accessTokenSecurityRequirement("signFileUploadPart"),
        },
      }
    )
    .post(
      "/api/files/uploads/:uploadId/complete",
      async (context) => {
        const { body, params, set } = context
        try {
          if (!uploadSessions) {
            return unconfiguredStorageResponse(set, "File upload session storage")
          }
          const principal = requestActor(requireRequestSixb(context))
          const parsed = CompleteFileUploadBodySchema.parse(body ?? {})
          const session = await uploadSessions.getForPrincipal(params.uploadId, principal)

          if (session.status === "completed" && session.fileRef) {
            return FileRefSchema.parse(session.fileRef)
          }

          if (session.status !== "pending") {
            throw terminalSessionError(session.status)
          }

          const expected = resolveExpectedUploadIdentity({
            session,
            requestedDigest: parsed.digest as BlobDigest | undefined,
            requestedSizeBytes: parsed.sizeBytes,
          })
          if (
            session.strategy !== "server" &&
            (expected.digest === undefined || expected.sizeBytes === undefined)
          ) {
            throw new Error("Direct file uploads require an expected digest and size.")
          }

          const uploaded =
            session.strategy === "server"
              ? completeServerUpload(session)
              : await completeProviderUpload({
                  session,
                  expectedDigest: expected.digest,
                  expectedSizeBytes: expected.sizeBytes,
                  parts: parsed.parts,
                  blobStorage: host.blobStorage,
                })

          const identityError = expectedFileRefError(expected, uploaded)
          if (identityError) {
            throw new Error(identityError)
          }

          const fileRef = await withMediaType(host.blobStorage, uploaded)
          await uploadSessions.complete(session.id, fileRef)
          return FileRefSchema.parse(fileRef)
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: FileUploadIdParamsSchema,
        body: CompleteFileUploadBodySchema,
        response: {
          200: FileRefSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          410: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Complete a staged file upload",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "completeFileUpload",
          security: accessTokenSecurityRequirement("completeFileUpload"),
        },
      }
    )
    .post(
      "/api/files/uploads/:uploadId/abort",
      async (context) => {
        const { params, set } = context
        try {
          if (!uploadSessions) {
            return unconfiguredStorageResponse(set, "File upload session storage")
          }
          const principal = requestActor(requireRequestSixb(context))
          const session = await uploadSessions.getForPrincipal(params.uploadId, principal)

          if (session.status === "completed") {
            throw new FileUploadSessionError(
              "already_completed",
              "File upload session is already completed."
            )
          }

          if (session.status === "pending" && session.providerUpload) {
            if (!supportsDirectUpload(host.blobStorage)) {
              set.status = 400
              return { error: "Blob storage does not support direct uploads." }
            }

            await host.blobStorage.abortUpload({
              uploadId: session.id,
              stagingKey: session.providerUpload.stagingKey,
              providerUploadId: session.providerUpload.providerUploadId,
            })
          }

          if (session.status === "pending") {
            await uploadSessions.abort(session.id)
          }

          return { success: true }
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: FileUploadIdParamsSchema,
        response: {
          200: SuccessResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          410: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Abort a staged file upload",
          tags: [OPENAPI_TAGS.files.name],
          operationId: "abortFileUpload",
          security: accessTokenSecurityRequirement("abortFileUpload"),
        },
      }
    )
}

/**
 * Counts a file an Agent's run is about to store, before any of it is kept. Returns why it is
 * refused, once the run would store more than it may; nothing for any other caller.
 */
async function runUploadRefusal(
  host: SixbHostView,
  context: unknown,
  sizeBytes: number
): Promise<string | undefined> {
  const { agentExecution } = requestAuthState(context)
  if (!agentExecution) return undefined

  const counted = await host.storage.fileUploadSessions?.countRunUpload({
    projectId: host.id,
    runId: agentExecution.kind === "workflow" ? agentExecution.nodeRunId : agentExecution.runId,
    sizeBytes,
    maxBytes: AGENT_RUN_MAX_UPLOAD_BYTES,
  })
  return counted === false
    ? `This run may upload ${AGENT_RUN_MAX_UPLOAD_BYTES} bytes in all, and this file would pass that.`
    : undefined
}

function fileUploadResponse(session: FileUploadSession) {
  if (session.providerUpload?.strategy === "direct-put") {
    return {
      strategy: "direct-put",
      uploadId: session.id,
      method: session.providerUpload.method,
      url: session.providerUpload.url,
      headers: session.providerUpload.headers,
      expiresAt: session.providerUpload.expiresAt.toISOString(),
    }
  }

  if (session.providerUpload?.strategy === "multipart") {
    return {
      strategy: "multipart",
      uploadId: session.id,
      partSizeBytes: session.providerUpload.partSizeBytes,
      partReceipt: session.providerUpload.partReceipt ?? "etag",
      expiresAt: session.providerUpload.expiresAt.toISOString(),
    }
  }

  return {
    strategy: "server",
    uploadId: session.id,
    method: "PUT",
    url: `/api/files/uploads/${encodeURIComponent(session.id)}/content`,
    expiresAt: session.expiresAt.toISOString(),
  }
}

// A non-pending session is terminal; surface which terminal state so the route
// boundary maps it to 409. Store lookups already raise `not_found`/`expired`.
function terminalSessionError(status: "completed" | "aborted"): FileUploadSessionError {
  return new FileUploadSessionError(
    status === "completed" ? "already_completed" : "already_aborted",
    `File upload session is already ${status}.`
  )
}

/**
 * A server upload's content as it streams in, within its limit, and why it was refused: empty, or
 * not the size its session declared. The refusal fails the stream, so blob storage drops it.
 */
function checkedUploadContent(
  request: Request,
  expectedSizeBytes: number | undefined
): { readonly body: ReadableStream<Uint8Array>; readonly refused: () => string | undefined } {
  let refused: string | undefined
  let receivedBytes = 0
  const refuse = (controller: TransformStreamDefaultController<Uint8Array>, message: string) => {
    refused = message
    controller.error(new Error(message))
  }

  const body = streamRequestBodyWithLimit(
    request,
    expectedSizeBytes ?? DEFAULT_SIMPLE_FILE_UPLOAD_BYTES
  ).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        receivedBytes += chunk.byteLength
        controller.enqueue(chunk)
      },
      flush(controller) {
        if (receivedBytes === 0) return refuse(controller, "Expected upload content body.")
        const sizeError = expectedSizeBytesValueError(expectedSizeBytes, receivedBytes)
        if (sizeError) refuse(controller, sizeError)
      },
    })
  )

  return { body, refused: () => refused }
}

/** How many leading bytes tell a file's type by its signature. */
const SNIFF_BYTES = 64

/** The well-formed type an upload declared, unless it says only "bytes", which tells nothing. */
function declaredMediaType(mediaType: string | undefined): string | undefined {
  const canonical = canonicalMediaType(mediaType)
  return canonical === null || canonical === UNTYPED_MEDIA_TYPE ? undefined : canonical
}

/**
 * The file with a media type: the one its upload declared, else the one its leading bytes or its
 * name tell, as a file the Agent or a tool stores is typed. Read from the stored blob, a few bytes.
 */
async function withMediaType(
  blobStorage: SixbHostView["blobStorage"],
  fileRef: FileRef
): Promise<FileRef> {
  if (declaredMediaType(fileRef.mediaType) !== undefined) return fileRef

  const leading: Uint8Array[] = []
  if (fileRef.sizeBytes > 0) {
    const body = supportsRangeRead(blobStorage)
      ? await blobStorage.openRange(fileRef.blobId, {
          start: 0,
          endInclusive: Math.min(fileRef.sizeBytes, SNIFF_BYTES) - 1,
        })
      : await blobStorage.open(fileRef.blobId)
    const reader = body.getReader()
    try {
      for (let read = 0; read < SNIFF_BYTES; ) {
        const { done, value } = await reader.read()
        if (done) break
        leading.push(value)
        read += value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  const bytes = Buffer.concat(leading).subarray(0, SNIFF_BYTES)
  return { ...fileRef, mediaType: inferFileMediaType(fileRef.fileName ?? "", bytes) }
}

function completeServerUpload(session: FileUploadSession): FileRef {
  if (!session.fileRef) {
    throw new Error("Upload content has not been received.")
  }

  return session.fileRef
}

async function completeProviderUpload(input: {
  readonly session: FileUploadSession
  readonly expectedDigest?: BlobDigest
  readonly expectedSizeBytes?: number
  readonly parts: readonly { readonly partNumber: number; readonly etag?: string }[] | undefined
  readonly blobStorage: SixbHostView["blobStorage"]
}): Promise<FileRef> {
  const { blobStorage, session } = input
  if (!session.providerUpload) {
    throw new Error("Upload session does not have provider upload state.")
  }

  if (!supportsDirectUpload(blobStorage)) {
    throw new Error("Blob storage does not support direct uploads.")
  }

  const fileRef = await blobStorage.completeUpload({
    uploadId: session.id,
    stagingKey: session.providerUpload.stagingKey,
    providerUploadId: session.providerUpload.providerUploadId,
    ...(session.fileName === undefined ? {} : { fileName: session.fileName }),
    ...(session.mediaType === undefined ? {} : { mediaType: session.mediaType }),
    ...(session.logicalPath === undefined ? {} : { logicalPath: session.logicalPath }),
    ...(input.expectedSizeBytes === undefined
      ? {}
      : { expectedSizeBytes: input.expectedSizeBytes }),
    ...(input.expectedDigest === undefined ? {} : { expectedDigest: input.expectedDigest }),
    ...(input.parts === undefined ? {} : { parts: input.parts }),
  })

  return fileRef
}

interface ExpectedUploadIdentity {
  readonly digest?: BlobDigest
  readonly sizeBytes?: number
}

function resolveExpectedUploadIdentity(input: {
  readonly session: FileUploadSession
  readonly requestedDigest?: BlobDigest
  readonly requestedSizeBytes?: number
}): ExpectedUploadIdentity {
  const digestError = expectedDigestError(input.session.expectedDigest, input.requestedDigest)
  if (digestError) {
    throw new Error(digestError)
  }

  const sizeError = expectedSizeBytesValueError(
    input.session.expectedSizeBytes,
    input.requestedSizeBytes
  )
  if (sizeError) {
    throw new Error(sizeError)
  }

  const digest = input.session.expectedDigest ?? input.requestedDigest
  const sizeBytes = input.session.expectedSizeBytes ?? input.requestedSizeBytes

  return {
    ...(digest === undefined ? {} : { digest }),
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  }
}

function expectedFileRefError(expected: ExpectedUploadIdentity, fileRef: FileRef): string | null {
  return (
    expectedSizeBytesValueError(expected.sizeBytes, fileRef.sizeBytes) ??
    expectedDigestError(expected.digest, fileRef.digest)
  )
}

function expectedDigestError(
  expectedDigest: BlobDigest | undefined,
  actualDigest: BlobDigest | undefined
): string | null {
  return expectedDigest !== undefined &&
    actualDigest !== undefined &&
    actualDigest !== expectedDigest
    ? `File upload digest mismatch: expected ${expectedDigest}, received ${actualDigest}.`
    : null
}

function expectedSizeBytesError(
  session: FileUploadSession,
  actualSizeBytes: number
): string | null {
  return expectedSizeBytesValueError(session.expectedSizeBytes, actualSizeBytes)
}

function expectedSizeBytesValueError(
  expectedSizeBytes: number | undefined,
  actualSizeBytes: number | undefined
): string | null {
  return expectedSizeBytes !== undefined &&
    actualSizeBytes !== undefined &&
    actualSizeBytes !== expectedSizeBytes
    ? `File upload size mismatch: expected ${expectedSizeBytes} bytes, received ${actualSizeBytes}.`
    : null
}

function expectedContentLengthError(session: FileUploadSession, request: Request): string | null {
  if (session.expectedSizeBytes === undefined) {
    return null
  }

  const value = request.headers.get("content-length")
  if (value === null) {
    return null
  }

  const sizeBytes = Number(value)
  if (!Number.isSafeInteger(sizeBytes)) {
    return null
  }

  return expectedSizeBytesError(session, sizeBytes)
}
