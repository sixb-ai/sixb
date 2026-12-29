import {
  type GetArtifactQueryResponse,
  type GetArtifactResponse,
  type GetArtifactVersionResponse,
  getArtifactQuery,
  isSixbApiError,
} from "@sixb/client"
import {
  events,
  getArtifactVersionOptions,
  listArtifactCommentsQueryKey,
  useEvents,
  useEventsRegistry,
} from "@sixb/client/hooks"
import {
  ARTIFACT_THEME_FILE,
  type ArtifactTheme,
  type ArtifactVersionRef,
  artifactQueryName,
  parseArtifactTheme,
} from "@sixb/core/artifacts"
import {
  keepPreviousData,
  type QueryClient,
  queryOptions,
  useIsFetching,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import { artifactFileSource, type FileSource, versionAddress } from "./file-source"
import { type FileLoadError, fileLoadError, MAX_TEXT_PREVIEW_BYTES } from "./file-view"

export type ArtifactDetail = GetArtifactResponse

export type ArtifactVersion = GetArtifactVersionResponse

/** How long the open version read stays fresh: a view that opens after it reads it again. */
const OPEN_VERSION_STALE_MS = 30_000

/**
 * A version as a view reads it. A frozen version never changes, nor does a restore point, so
 * either is read once, whatever changes in the artifact; the open one changes at each write, which
 * `artifact.updated` announces to the views that follow the artifact ({@link useArtifactUpdates}),
 * and is read again when a view opens after half a minute. So is `latest` when frozen: the next
 * write opens a newer version.
 */
export function artifactVersionOptions(artifactId: string, version: ArtifactVersionRef | "latest") {
  return queryOptions({
    ...getArtifactVersionOptions({ path: { artifactId, version: String(version) } }),
    staleTime: (query) =>
      version !== "latest" && (query.state.data?.frozen || query.state.data?.restorePoint)
        ? "static"
        : OPEN_VERSION_STALE_MS,
    retry: false,
  })
}

/**
 * A version, read again as soon as it is older than `revision`, a revision the view knows the
 * artifact has reached, such as its gallery entry's. With `keepPrevious`, the version read before
 * stays while another is read, as placeholder data.
 */
export function useArtifactVersion(
  artifactId: string,
  version: ArtifactVersionRef | "latest",
  options: {
    readonly enabled?: boolean
    readonly revision?: number
    readonly keepPrevious?: boolean
  } = {}
) {
  const query = useQuery({
    ...artifactVersionOptions(artifactId, version),
    enabled: options.enabled ?? true,
    ...(options.keepPrevious ? { placeholderData: keepPreviousData } : {}),
  })

  const behind =
    options.revision !== undefined &&
    query.data !== undefined &&
    !query.isPlaceholderData &&
    !query.data.frozen &&
    query.data.revision < options.revision
  const { refetch } = query
  useEffect(() => {
    if (behind) void refetch()
  }, [behind, refetch])

  return query
}

/**
 * Follows changes to an artifact while a view shows it: each `artifact.updated` reads again what
 * the change made stale, and each `artifact.commented` its comments, so a reader anywhere sees what someone else saved, the Agent wrote, or a
 * version created. It listens on the app's event socket: a view mounted without one, as a test
 * mounts it, opens none of its own, and reads the open version again as it goes stale.
 */
export function useArtifactUpdates(artifactId: string | undefined): void {
  const queries = useQueryClient()
  const shared = useEventsRegistry() !== null
  useEvents(
    events.artifacts(),
    (event) => {
      if (event.payload.artifactId !== artifactId) return

      // A comment changes the comments alone.
      if (event.type === "artifact.commented") {
        void queries.invalidateQueries({
          queryKey: listArtifactCommentsQueryKey({ path: { artifactId } }),
        })
        return
      }
      void artifactChanged(queries, artifactId)
    },
    { enabled: artifactId !== undefined && shared }
  )
}

/**
 * Reads again what a change to an artifact makes stale: the artifact and its versions, its restore
 * points, its boards' previews, and the lists that show it. Only what a view shows is read now; the
 * rest when one opens. Resolves once the views have the artifact as it is now.
 */
export function artifactChanged(queries: QueryClient, artifactId: string): Promise<void> {
  for (const id of ["getArtifactVersion", "listArtifactRestorePoints"]) {
    void queries.invalidateQueries({ queryKey: [{ _id: id, path: { artifactId } }] })
  }
  void queries.invalidateQueries({ queryKey: ["artifact-board-previews", artifactId] })
  void queries.invalidateQueries({ queryKey: [{ _id: "listArtifacts" }] })
  return queries.invalidateQueries({ queryKey: [{ _id: "getArtifact", path: { artifactId } }] })
}

/** Where a file's text is cached; a test seeds it there to render without a network. */
export function fileTextQueryKey(source: FileSource | null): readonly unknown[] {
  return [...(source?.queryKey ?? ["no-file"]), "text"]
}

/** A file's text, read whole when it is at most `maxBytes`: by default, what a preview reads. */
export function useFileText(
  source: FileSource | null,
  maxBytes: number = MAX_TEXT_PREVIEW_BYTES
): {
  readonly text: string | undefined
  readonly loading: boolean
  readonly error: FileLoadError | null
  readonly tooLarge: boolean
} {
  const tooLarge = source !== null && source.fileRef.sizeBytes > maxBytes
  const query = useQuery({
    queryKey: fileTextQueryKey(source),
    enabled: source !== null && !tooLarge,
    // A version never changes, and a message file is stored once.
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!source) throw new Error("[SixbApp] No file to read.")
      return readText(source, signal)
    },
  })
  return {
    text: query.data,
    loading: query.isLoading,
    error: query.error ? fileLoadError(query.error) : null,
    tooLarge,
  }
}

/**
 * A file's text through the cache {@link useFileText} fills, for work done outside a render, such
 * as building a download from files a reader has not opened.
 */
export function fetchFileText(client: QueryClient, source: FileSource): Promise<string> {
  return client.fetchQuery({
    queryKey: fileTextQueryKey(source),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: ({ signal }) => readText(source, signal),
  })
}

async function readText(source: FileSource, signal: AbortSignal): Promise<string> {
  return (await source.load(signal)).text()
}

/** A file of a version, by its path in the artifact. */
export function versionFileSource(version: ArtifactVersion, path: string): FileSource | null {
  const file = version.files.find((candidate) => candidate.path === path)
  return file
    ? artifactFileSource({
        artifactId: version.artifactId,
        version: versionAddress(version).ref,
        path: file.path,
        fileRef: file.file,
      })
    : null
}

/**
 * Where a version's query result is cached: every view of the version that shows it reads it once.
 * An open version's query file can change, so the result is the file's: a change elsewhere in the
 * artifact keeps it.
 */
export function artifactQueryKey(version: QueriedVersion, name: string) {
  const file = version.files.find((candidate) => artifactQueryName(candidate.path) === name)
  return [...versionQueriesKey(version), name, file?.file.digest ?? null] as const
}

/** Where every query result of a version is cached, one key under it each. */
export function versionQueriesKey(version: Omit<QueriedVersion, "files">) {
  const { artifactId, ref } = versionAddress(version)
  return [ARTIFACT_QUERIES, artifactId, ref] as const
}

const ARTIFACT_QUERIES = "artifact-query"

/** The version a query runs at: the one the view or the frame shows, with its query files. */
export type QueriedVersion = Pick<
  ArtifactVersion,
  "artifactId" | "version" | "revision" | "restorePoint" | "files"
>

/** Read once a view shows it, and again when one opens after half a minute, as page state is. */
const QUERY_STALE_MS = 30_000

/**
 * How one of a version's queries is read and cached, by every view that reads it: a live sheet, a
 * page's frame, a download.
 */
export function artifactQueryOptions(version: QueriedVersion, name: string) {
  return queryOptions({
    queryKey: artifactQueryKey(version, name),
    staleTime: QUERY_STALE_MS,
    retry: false,
    queryFn: ({ signal }) => readQuery(version, name, signal),
  })
}

/**
 * Why a query's rows could not be read: the reader cannot view what it reads, the project's data
 * no longer matches it, in the words the API gives, or the read failed.
 */
export type ArtifactQueryError =
  | { readonly kind: "forbidden" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "failed" }

/**
 * One of the version's queries, run as the signed-in reader: their rows, or why there are none to
 * show. `name` null reads nothing.
 */
export function useArtifactQuery(
  version: ArtifactVersion,
  name: string | null
): {
  readonly result: GetArtifactQueryResponse | undefined
  readonly loading: boolean
  readonly error: ArtifactQueryError | null
} {
  const query = useQuery({ ...artifactQueryOptions(version, name ?? ""), enabled: name !== null })
  useArtifactQueryLiveUpdates(name !== null)

  return {
    result: query.data,
    loading: query.isLoading,
    error: query.error ? artifactQueryError(query.error) : null,
  }
}

/**
 * A query's rows through the cache {@link useArtifactQuery} fills, for work done outside a render,
 * such as a download of sheets the reader has not opened, or a page's `sixb.query` call.
 */
export function fetchArtifactQuery(
  client: QueryClient,
  version: QueriedVersion,
  name: string
): Promise<GetArtifactQueryResponse> {
  return client.fetchQuery(artifactQueryOptions(version, name))
}

async function readQuery(
  version: QueriedVersion,
  name: string,
  signal: AbortSignal
): Promise<GetArtifactQueryResponse> {
  const { data } = await getArtifactQuery({
    path: { artifactId: version.artifactId, version: String(versionAddress(version).ref), name },
    signal,
    throwOnError: true,
  })
  return data
}

/** Whether a version holds queries: what it shows is read live, as each reader opens it. */
export function holdsQueries(version: Pick<ArtifactVersion, "files">): boolean {
  return version.files.some((file) => artifactQueryName(file.path) !== undefined)
}

/**
 * The version's queries the reader has read, as the header shows them: when the last read came in,
 * none until one has, whether one is being read, and `refresh`, which reads every one again. The
 * views that show one refetch it, and a frame's page hears its rows changed; one no view shows is
 * read when one opens.
 */
export function useVersionQueries(version: ArtifactVersion): {
  readonly readAt: number | null
  readonly refreshing: boolean
  readonly refresh: () => void
} {
  const queries = useQueryClient()
  const { artifactId, ref } = versionAddress(version)
  const key = useMemo(() => [ARTIFACT_QUERIES, artifactId, ref] as const, [artifactId, ref])

  const subscribe = useCallback(
    (onChange: () => void) => queries.getQueryCache().subscribe(onChange),
    [queries]
  )
  const readAt = useSyncExternalStore(subscribe, () => lastRead(queries, key))
  const refreshing = useIsFetching({ queryKey: key }) > 0

  const refresh = useCallback(() => {
    void queries.invalidateQueries({ queryKey: key })
  }, [queries, key])

  return { readAt, refreshing, refresh }
}

function lastRead(queries: QueryClient, key: readonly unknown[]): number | null {
  let last = 0
  for (const query of queries.getQueryCache().findAll({ queryKey: key })) {
    if (query.state.data !== undefined) last = Math.max(last, query.state.dataUpdatedAt)
  }
  return last > 0 ? last : null
}

/** A sync writes in bursts: what changes within a second reads each query again once. */
export const LIVE_QUERY_DEBOUNCE_MS = 1_000

/**
 * Reads the cached queries again when the objects they read change, while `enabled`: every view
 * that observes one mounts it, a live sheet or a frame whose page read one, so a reader with no
 * live artifact open subscribes to nothing. The app's event provider puts every view's
 * subscription on one socket.
 *
 * Object events name their type, link events their source's and target's. A query is read again
 * when its result's `readObjectTypeIds` holds one of them: every type it reads, filtered on,
 * expanded or counted. The views that show it refetch it; one no view shows is only marked stale.
 */
export function useArtifactQueryLiveUpdates(enabled: boolean): void {
  const queries = useQueryClient()

  useEvents(events.objects(), (event) => changed(queries, [event.payload.objectTypeId]), {
    enabled,
  })
  useEvents(
    events.links(),
    (event) => changed(queries, [event.payload.sourceTypeId, event.payload.targetTypeId]),
    { enabled }
  )
}

/**
 * The types changed since the first event of the second, for each cache. Kept here, not in each
 * view: every view that observes a query hears the same event, and a query read again once per
 * view would cancel the read before it each time.
 */
const changes = new WeakMap<QueryClient, Set<string>>()

function changed(queries: QueryClient, types: readonly string[]): void {
  let pending = changes.get(queries)
  if (!pending) {
    pending = new Set()
    changes.set(queries, pending)
    setTimeout(() => readAgain(queries), LIVE_QUERY_DEBOUNCE_MS)
  }

  for (const type of types) pending.add(type)
}

function readAgain(queries: QueryClient): void {
  const types = changes.get(queries)
  changes.delete(queries)
  if (!types) return

  void queries.invalidateQueries({
    queryKey: [ARTIFACT_QUERIES],
    predicate: (query) => {
      const result = query.state.data as GetArtifactQueryResponse | undefined
      return result?.readObjectTypeIds.some((type) => types.has(type)) ?? false
    },
  })
}

function artifactQueryError(error: unknown): ArtifactQueryError {
  if (!isSixbApiError(error)) return { kind: "failed" }
  if (error.status === 403) return { kind: "forbidden" }

  const body = error.body as { readonly code?: unknown; readonly error?: unknown } | undefined
  if (error.status !== 409 || body?.code !== "query_invalid") return { kind: "failed" }

  // "[Sixb] Query 'overdue' no longer matches the ontology: $.predicate: …" says what changed.
  const message = typeof body.error === "string" ? body.error : ""
  return {
    kind: "invalid",
    reason: message.replace(/^\[Sixb\]\s*/, "").replace(/^Query '[^']*' [^:]*:\s*/, ""),
  }
}

/** The version's `theme.json`, when it has one that still reads. */
export function useArtifactTheme(version: ArtifactVersion): ArtifactTheme | null {
  const { text } = useFileText(versionFileSource(version, ARTIFACT_THEME_FILE))
  // One theme for as long as its text: a frame sends the theme again when it changes.
  return useMemo(() => {
    if (text === undefined) return null
    const parsed = parseArtifactTheme(text)
    return "theme" in parsed ? parsed.theme : null
  }, [text])
}

/** An image a document shows, by the relative path its Markdown names, resolved as publishing did. */
export function versionImageSource(version: ArtifactVersion, src: string): FileSource | null {
  const raw = src.split(/[?#]/)[0] ?? ""
  let decoded = raw
  try {
    decoded = decodeURI(raw)
  } catch {
    // Keep the path as written; it simply will not match a file.
  }
  const segments: string[] = []
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") segments.pop()
    else segments.push(segment)
  }
  return versionFileSource(version, segments.join("/"))
}
