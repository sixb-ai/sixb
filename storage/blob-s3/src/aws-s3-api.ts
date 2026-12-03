import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type ObjectCannedACL,
  PutObjectCommand,
  paginateListObjectsV2,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { BlobStorageError } from "@sixb/core/blob-storage/server"
import type { S3UploadApi } from "./s3-multipart-upload"
import type { S3BlobStorageAcl, S3BlobStorageOptions } from "./types"

interface S3ObjectHead {
  readonly sizeBytes: number
  readonly checksumSha256: string | undefined
}

interface S3GetObjectInput {
  readonly key: string
  readonly range?: {
    readonly start: number
    readonly endInclusive: number
  }
}

interface S3HeadObjectInput {
  readonly key: string
  readonly checksumMode?: boolean
}

interface S3PresignPutObjectInput {
  readonly key: string
  readonly checksumSha256: string
  readonly expiresInSeconds: number
  readonly mediaType?: string
}

interface S3PresignedPutObject {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

export interface S3Api extends S3UploadApi {
  /**
   * The URL the client sends the bucket's requests to when the project names no endpoint, as the
   * SDK resolves it; null with an endpoint, or without a bucket.
   */
  readonly defaultEndpoint: string | null
  getObject(input: S3GetObjectInput): Promise<ReadableStream<Uint8Array>>
  headObject(input: S3HeadObjectInput): Promise<S3ObjectHead>
  copyObject(sourceKey: string, destinationKey: string): Promise<void>
  deleteObject(key: string): Promise<void>
  presignPutObject(input: S3PresignPutObjectInput): Promise<S3PresignedPutObject>
  /** Writes a small object unless the key exists. Returns false, writing nothing, when it does. */
  putObjectIfAbsent(key: string, body: Uint8Array): Promise<boolean>
  /** The names of the folders directly under `prefix`, which ends with `/`. */
  listFolders(prefix: string): Promise<readonly string[]>
  /** Every key under `prefix`, a page at a time. */
  listKeys(prefix: string): AsyncIterable<readonly string[]>
  /** Deletes up to 1,000 keys in one request. */
  deleteObjects(keys: readonly string[]): Promise<void>
}

interface AwsS3ApiOptions
  extends Pick<
    S3BlobStorageOptions,
    | "bucket"
    | "region"
    | "endpoint"
    | "accessKeyId"
    | "secretAccessKey"
    | "sessionToken"
    | "acl"
    | "pathStyle"
  > {
  readonly retries: number
}

export function createAwsS3Api(options: AwsS3ApiOptions): S3Api {
  const bucket = options.bucket
  const acl = objectAcl(options.acl)
  const client = new S3Client({
    region: options.region,
    endpoint: options.endpoint,
    forcePathStyle: options.pathStyle,
    credentials: explicitCredentials(options),
    // Parts are fixed Uint8Array values, so every request body is replayable by the SDK.
    maxAttempts: options.retries + 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  })

  const requireBucket = () => {
    if (!bucket) {
      throw new BlobStorageError("[BlobS3] S3 operations require a bucket configuration.")
    }
    return bucket
  }

  return {
    defaultEndpoint: defaultEndpoint(client, options),

    async putObject(input) {
      await client.send(
        new PutObjectCommand({
          Bucket: requireBucket(),
          Key: input.key,
          Body: input.body,
          ContentLength: input.body.byteLength,
          ContentMD5: input.contentMd5,
          ContentType: input.mediaType,
          ACL: acl,
        }),
        { abortSignal: input.signal }
      )
    },

    async createMultipartUpload(input) {
      const response = await client.send(
        new CreateMultipartUploadCommand({
          Bucket: requireBucket(),
          Key: input.key,
          ContentType: input.mediaType,
          ACL: acl,
        }),
        { abortSignal: input.signal }
      )
      if (!response.UploadId) {
        throw new BlobStorageError("[BlobS3] S3 did not return a multipart upload id.")
      }
      return response.UploadId
    },

    async uploadPart(input) {
      const response = await client.send(
        new UploadPartCommand({
          Bucket: requireBucket(),
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: input.partNumber,
          Body: input.body,
          ContentLength: input.body.byteLength,
          ContentMD5: input.contentMd5,
        }),
        { abortSignal: input.signal }
      )
      if (!response.ETag) {
        throw new BlobStorageError(
          `[BlobS3] S3 did not return an ETag for multipart part ${input.partNumber}.`
        )
      }
      return response.ETag
    },

    async completeMultipartUpload(input) {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: requireBucket(),
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: {
            Parts: input.parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
        { abortSignal: input.signal }
      )
    },

    async abortMultipartUpload(input) {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: requireBucket(),
          Key: input.key,
          UploadId: input.uploadId,
        })
      )
    },

    async getObject(input) {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: requireBucket(),
          Key: input.key,
          Range:
            input.range === undefined
              ? undefined
              : `bytes=${input.range.start}-${input.range.endInclusive}`,
        })
      )
      if (!response.Body) {
        throw new BlobStorageError(`[BlobS3] S3 returned no body for object '${input.key}'.`)
      }
      return response.Body.transformToWebStream() as ReadableStream<Uint8Array>
    },

    async headObject(input) {
      const response = await client.send(
        new HeadObjectCommand({
          Bucket: requireBucket(),
          Key: input.key,
          ChecksumMode: input.checksumMode ? "ENABLED" : undefined,
        })
      )
      return {
        sizeBytes: response.ContentLength ?? Number.NaN,
        checksumSha256: response.ChecksumSHA256,
      }
    },

    async copyObject(sourceKey, destinationKey) {
      const configuredBucket = requireBucket()
      await client.send(
        new CopyObjectCommand({
          Bucket: configuredBucket,
          Key: destinationKey,
          CopySource: copySource(configuredBucket, sourceKey),
          ACL: acl,
        })
      )
    },

    async deleteObject(key) {
      await client.send(
        new DeleteObjectCommand({
          Bucket: requireBucket(),
          Key: key,
        })
      )
    },

    async putObjectIfAbsent(key, body) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: requireBucket(),
            Key: key,
            Body: body,
            ContentLength: body.byteLength,
            ContentType: "application/json",
            IfNoneMatch: "*",
            ACL: acl,
          })
        )
        return true
      } catch (error) {
        if (isExistingObjectError(error)) {
          return false
        }
        throw error
      }
    },

    async listFolders(prefix) {
      const folders: string[] = []
      const pages = paginateListObjectsV2(
        { client },
        { Bucket: requireBucket(), Prefix: prefix, Delimiter: "/" }
      )

      for await (const page of pages) {
        for (const common of page.CommonPrefixes ?? []) {
          if (common.Prefix?.startsWith(prefix)) {
            folders.push(common.Prefix.slice(prefix.length).replace(/\/$/, ""))
          }
        }
      }

      return folders
    },

    async *listKeys(prefix) {
      const pages = paginateListObjectsV2({ client }, { Bucket: requireBucket(), Prefix: prefix })

      for await (const page of pages) {
        yield (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []))
      }
    },

    async deleteObjects(keys) {
      if (keys.length === 0) {
        return
      }

      const response = await client.send(
        new DeleteObjectsCommand({
          Bucket: requireBucket(),
          Delete: { Objects: keys.map((key) => ({ Key: key })), Quiet: true },
        })
      )

      const [failed, ...more] = response.Errors ?? []
      if (failed) {
        throw new BlobStorageError(
          `[BlobS3] Could not delete '${failed.Key}' (${failed.Code}: ${failed.Message})${more.length > 0 ? ` and ${more.length} other objects` : ""}.`
        )
      }
    },

    async presignPutObject(input) {
      const headers: Record<string, string> = {
        "x-amz-checksum-sha256": input.checksumSha256,
        ...(input.mediaType === undefined ? {} : { "content-type": input.mediaType }),
        ...(acl === undefined ? {} : { "x-amz-acl": acl }),
      }
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: requireBucket(),
          Key: input.key,
          ChecksumSHA256: input.checksumSha256,
          ContentType: input.mediaType,
          ACL: acl,
        }),
        {
          expiresIn: input.expiresInSeconds,
          // Keep integrity and ACL values as required request headers instead of query parameters.
          unhoistableHeaders: new Set(["x-amz-checksum-sha256", "x-amz-acl"]),
          ...(input.mediaType === undefined ? {} : { signableHeaders: new Set(["content-type"]) }),
        }
      )
      return { url, headers }
    },
  }
}

/**
 * Where the client sends a bucket's requests when the project names no endpoint, by the SDK's own
 * rules (`endpointProvider`): the bucket's virtual-hosted name in its region, such as
 * `shop-files.s3.eu-west-3.amazonaws.com`, or the regional host when path style is forced or the
 * name cannot be a host. The SDK does not switch between the two afterwards: it follows no region
 * redirect. FIPS, dual-stack and `AWS_ENDPOINT_URL_S3` change the host; they are read from the
 * environment, as the SDK reads them, but not from the shared AWS config file.
 */
function defaultEndpoint(client: S3Client, options: AwsS3ApiOptions): string | null {
  if (options.endpoint !== undefined || !options.bucket || !options.region) return null

  const configured =
    process.env["AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"] === "true"
      ? undefined
      : process.env["AWS_ENDPOINT_URL_S3"] || process.env["AWS_ENDPOINT_URL"]

  try {
    const { url } = client.config.endpointProvider({
      Bucket: options.bucket,
      Region: options.region,
      ForcePathStyle: options.pathStyle ?? false,
      UseFIPS: process.env["AWS_USE_FIPS_ENDPOINT"] === "true",
      UseDualStack: process.env["AWS_USE_DUALSTACK_ENDPOINT"] === "true",
      Accelerate: false,
      ...(configured ? { Endpoint: configured } : {}),
    })
    return url.href
  } catch {
    return null
  }
}

function explicitCredentials(
  options: Pick<S3BlobStorageOptions, "accessKeyId" | "secretAccessKey" | "sessionToken">
):
  | {
      readonly accessKeyId: string
      readonly secretAccessKey: string
      readonly sessionToken?: string
    }
  | undefined {
  const hasAccessKey = options.accessKeyId !== undefined
  const hasSecretKey = options.secretAccessKey !== undefined
  if (hasAccessKey !== hasSecretKey || (options.sessionToken !== undefined && !hasAccessKey)) {
    throw new BlobStorageError(
      "[BlobS3] Explicit S3 credentials require both accessKeyId and secretAccessKey."
    )
  }
  if (!options.accessKeyId || !options.secretAccessKey) return undefined

  return {
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    ...(options.sessionToken === undefined ? {} : { sessionToken: options.sessionToken }),
  }
}

function objectAcl(acl: S3BlobStorageAcl | undefined): ObjectCannedACL | undefined {
  if (acl === "log-delivery-write") {
    throw new BlobStorageError(
      "[BlobS3] ACL 'log-delivery-write' is only valid for buckets, not S3 objects."
    )
  }
  return acl
}

/** A conditional write lost to an existing object: 412, or 409 while another write is in flight. */
function isExistingObjectError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false
  }

  const record = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } }
  return (
    record.name === "PreconditionFailed" ||
    record.name === "ConditionalRequestConflict" ||
    record.$metadata?.httpStatusCode === 412
  )
}

function copySource(bucket: string, key: string): string {
  return `/${encodeRfc3986(bucket)}/${key.split("/").map(encodeRfc3986).join("/")}`
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )
}
