import {
  client,
  getAgentChildFileContent,
  getAgentMessageFileContent,
  getAiModelCallFileContent,
  getArtifactFileContent,
  getObservedAgentChildFileContent,
  getObservedAgentMessageFileContent,
  withSharedAccess,
} from "@sixb/client"
import { type ArtifactVersionRef, artifactVersionRef } from "@sixb/core/artifacts"
import { useArtifactMessages } from "./messages"

/** The parts of a stored file reference the viewer reads. */
export interface ViewerFileRef {
  readonly blobId: string
  readonly digest: string
  readonly sizeBytes: number
  readonly fileName?: string
  readonly mediaType?: string
}

/**
 * A file the viewer can show, tied to the route that authorizes reading it: a file of an artifact
 * version, a file in a conversation message, or a file a model call produced.
 */
export interface FileSource {
  readonly id: string
  readonly fileRef: ViewerFileRef
  /**
   * The file's name: its path in an artifact, else its own name. Empty for a message file that
   * has none, which a view names in the reader's language with {@link useFileName}.
   */
  readonly name: string
  readonly inlineUrl: string
  readonly downloadUrl: string
  /** Identity of its bytes in the query cache. */
  readonly queryKey: readonly unknown[]
  readonly load: (signal: AbortSignal) => Promise<Blob>
  /** Where a conversation's file is, as data that can be kept: {@link fileSourceAt} reads it. */
  readonly place?: FilePlace
  /** The artifact version's file it is: a video or a sound of one has a poster and a proxy. */
  readonly artifactFile?: {
    readonly artifactId: string
    readonly version: ArtifactVersionRef
    readonly path: string
  }
}

/** Where a file of a conversation is, without the address or the access it is read with. */
export type FilePlace =
  | ({ readonly in: "message" } & MessageFilePlace)
  | ({ readonly in: "child" } & ChildFilePlace)
  | ({ readonly in: "model-call" } & ModelCallFilePlace)

interface MessageFilePlace {
  readonly threadId: string
  readonly messageId: string
  /** JSON pointer to the file reference in the message, such as `/parts/2/fileRef`. */
  readonly path: string
  readonly fileRef: ViewerFileRef
  /** Read through the observer's routes: the conversation is someone else's. */
  readonly observed?: boolean
}

interface ChildFilePlace {
  /** The sub-agent's thread. */
  readonly threadId: string
  /** The run of it the file is of. */
  readonly runId: string
  readonly path: string
  readonly fileRef: ViewerFileRef
  /** Read through the observer's routes: the conversation is someone else's. */
  readonly observed?: boolean
}

interface ModelCallFilePlace {
  readonly callId: string
  readonly index: number
  readonly fileRef: ViewerFileRef
}

/** The file at a place, read as this session may read it. */
export function fileSourceAt(place: FilePlace): FileSource {
  switch (place.in) {
    case "message":
      return messageFileSource(place)
    case "child":
      return childFileSource(place)
    case "model-call":
      return modelCallFileSource(place)
  }
}

export function artifactFileSource(input: {
  readonly artifactId: string
  readonly version: ArtifactVersionRef
  readonly path: string
  readonly fileRef: ViewerFileRef
  /** Explicit base URL for pure callers and tests. Defaults to the configured Sixb client URL. */
  readonly baseUrl?: string
}): FileSource {
  const routePath = `${versionPath({ artifactId: input.artifactId, ref: input.version })}/content`
  // An open version's file changes at its address: the cache key, its bytes' digest, gives each
  // content its own URL, so an image the browser kept is never shown for another.
  const url = (disposition: "inline" | "attachment") =>
    contentUrl(routePath, { path: input.path, disposition, v: input.fileRef.digest }, input.baseUrl)
  return {
    id: `artifact:${input.artifactId}@${input.version}/${input.path}`,
    fileRef: input.fileRef,
    name: input.path,
    inlineUrl: url("inline"),
    downloadUrl: url("attachment"),
    // Its bytes, whichever version holds them: a restored file is not read again.
    queryKey: ["artifact-file", input.artifactId, input.path, input.fileRef.digest],
    artifactFile: { artifactId: input.artifactId, version: input.version, path: input.path },
    load: async (signal) => {
      const response = await getArtifactFileContent({
        path: { artifactId: input.artifactId, version: String(input.version) },
        query: { path: input.path, disposition: "inline" },
        parseAs: "blob",
        throwOnError: true,
        signal,
      })
      return response.data
    },
  }
}

export function messageFileSource(
  input: MessageFilePlace & { readonly baseUrl?: string }
): FileSource {
  const { threadId, messageId, path, fileRef, observed } = input
  const threads = observed ? "observed-agent-threads" : "agent-threads"
  const routePath = `/api/${threads}/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(
    messageId
  )}/files/content`
  const read = observed ? getObservedAgentMessageFileContent : getAgentMessageFileContent
  const url = (disposition: "inline" | "attachment") =>
    contentUrl(routePath, { path, disposition }, input.baseUrl)
  return {
    id: `message:${messageId}${path}`,
    fileRef,
    name: fileRef.fileName?.trim() ?? "",
    inlineUrl: url("inline"),
    downloadUrl: url("attachment"),
    place: { in: "message", threadId, messageId, path, fileRef, ...(observed ? { observed } : {}) },
    queryKey: ["message-file", threadId, messageId, path, fileRef.digest],
    load: async (signal) => {
      const response = await read({
        path: { threadId, messageId },
        query: { path, disposition: "inline" },
        parseAs: "blob",
        throwOnError: true,
        signal,
      })
      return response.data
    },
  }
}

/**
 * A file of one run of a sub-agent: one it was handed (`/handedFiles/0/fileRef`) or one the run
 * returned (`/files/1/fileRef`). What a tool showed it is a file of its thread's messages.
 */
export function childFileSource(input: ChildFilePlace & { readonly baseUrl?: string }): FileSource {
  const { threadId, runId, path, fileRef, observed } = input
  const thread = encodeURIComponent(threadId)
  const routePath = observed
    ? `/api/observed-agent-threads/${thread}/child-files/content`
    : `/api/agent-threads/${thread}/child-files/content`
  const url = (disposition: "inline" | "attachment") =>
    contentUrl(routePath, { run: runId, path, disposition }, input.baseUrl)
  return {
    id: `child:${runId}${path}`,
    fileRef,
    name: fileRef.fileName?.trim() ?? "",
    inlineUrl: url("inline"),
    downloadUrl: url("attachment"),
    place: { in: "child", threadId, runId, path, fileRef, ...(observed ? { observed } : {}) },
    queryKey: ["child-file", threadId, runId, path, fileRef.digest],
    load: async (signal) => {
      const query = { run: runId, path, disposition: "inline" as const }
      const options = {
        path: { threadId },
        query,
        parseAs: "blob" as const,
        throwOnError: true as const,
        signal,
      }
      const response = observed
        ? await getObservedAgentChildFileContent(options)
        : await getAgentChildFileContent(options)
      return response.data as Blob
    },
  }
}

/** A file a model call produced, such as an image the agent made, by its place in the call. */
export function modelCallFileSource(
  input: ModelCallFilePlace & {
    /** The name the file was saved under, for a file the call stored without one. */
    readonly fileName?: string
    readonly baseUrl?: string
  }
): FileSource {
  const { callId, index, fileRef, fileName } = input
  const routePath = `/api/ai/model-calls/${encodeURIComponent(callId)}/files/content`
  const path = `/files/${index}`
  const url = (disposition: "inline" | "attachment") =>
    contentUrl(routePath, { path, disposition }, input.baseUrl)
  return {
    id: `model-call:${callId}${path}`,
    fileRef,
    name: fileRef.fileName?.trim() || fileName?.trim() || "",
    inlineUrl: url("inline"),
    downloadUrl: url("attachment"),
    place: { in: "model-call", callId, index, fileRef },
    queryKey: ["model-call-file", callId, index, fileRef.digest],
    load: async (signal) => {
      const response = await getAiModelCallFileContent({
        path: { callId },
        query: { path, disposition: "inline" },
        parseAs: "blob",
        throwOnError: true,
        signal,
      })
      return response.data
    },
  }
}

/** The file's name to show: its own, or a word for a file in the reader's language. */
export function useFileName(source: FileSource): string {
  const messages = useArtifactMessages().files
  return source.name || messages.file
}

/** Where a version or a restore point of an artifact is, for its addresses. */
export interface VersionAddress {
  readonly artifactId: string
  readonly ref: ArtifactVersionRef
}

/** The address of a version as the API read it, a restore point's when it is one. */
export function versionAddress(
  version: { readonly artifactId: string } & Parameters<typeof artifactVersionRef>[0]
): VersionAddress {
  return { artifactId: version.artifactId, ref: artifactVersionRef(version) }
}

/** The API route of a version, which its files, frames and renders are under. */
export function versionPath({ artifactId, ref }: VersionAddress): string {
  return `/api/artifacts/${encodeURIComponent(artifactId)}/versions/${ref}`
}

/** Where a designed document's version downloads as a PDF, once printed. */
export function documentPdfUrl(version: VersionAddress, key?: string): string {
  return contentUrl(`${versionPath(version)}/pdf`, key ? { key } : {})
}

/** Where a video's version downloads as an MP4, once rendered. */
export function videoExportUrl(version: VersionAddress): string {
  return contentUrl(`${versionPath(version)}/video`, {})
}

/** A video's poster: the instant its root names, else its first scene's still. */
export function videoPosterUrl(version: VersionAddress): string {
  return contentUrl(`${versionPath(version)}/poster`, {})
}

/** A picture of the middle of a video's scene, for its chapter. */
export function videoStillUrl(version: VersionAddress, scene: string): string {
  return contentUrl(`${versionPath(version)}/scenes/${encodeURIComponent(scene)}/still`, {})
}

/** An address the API answered with, such as `/api/...?path=...`, as {@link contentUrl} makes. */
export function apiFileUrl(address: string): string {
  const [routePath = "", search = ""] = address.split("?")
  return contentUrl(routePath, Object.fromEntries(new URLSearchParams(search)))
}

/**
 * A file's address, as an `<img>`, a `<video>` or a download link loads it, without the client: a
 * shared link's session names its grant in it, since such a request cannot send the header.
 */
function contentUrl(routePath: string, query: Record<string, string>, baseUrl?: string): string {
  const params = new URLSearchParams(query)
  // React Native has a `window` without a location, so ask for the location itself.
  const base = baseUrl ?? client.getConfig().baseUrl ?? globalThis.location?.origin
  if (!base) return withSharedAccess(`${routePath}?${params}`)
  const url = new URL(routePath, base)
  url.search = params.toString()
  return withSharedAccess(url.toString())
}
