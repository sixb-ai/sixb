import { client, createArtifactFrame } from "@sixb/client"
import {
  FRAME_PROTOCOL,
  FRAME_THEME_TOKENS,
  type FrameCallResult,
  type FrameEvent,
  type FrameRequest,
  type FrameStart,
  frameStartHash,
  parseFrameCall,
  parseFrameEvent,
} from "@sixb/core/artifacts"
import { cn } from "@sixb/ui/lib/utils"
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react"
import { versionAddress } from "./file-source"
import { answerQueryCall, useQueryChanges } from "./page-queries"
import { answerStateCall, onPageStateReset, pastStateAnswers } from "./page-state"
import { type ArtifactVersion, useArtifactTheme } from "./queries"
import { useArtifactView } from "./view-context"

/** Asks the deck in the frame to do something; resolves when it has. */
export interface ArtifactFrameHandle {
  /** `transfer` hands objects over with the request, as `edit` hands over its port. */
  send<Method extends FrameRequest["method"]>(
    method: Method,
    params: Extract<FrameRequest, { method: Method }>["params"],
    transfer?: Transferable[]
  ): Promise<void>
  /**
   * The frame's window, for a protocol of what it plays: a video's HyperFrames runtime, which the
   * app drives in messages of its own. Null until the frame loads.
   */
  window(): Window | null
}

/** A frame link lasts an hour; one is reused while it has most of that left. */
const FRAME_REUSE_MS = 40 * 60 * 1000

/** How long a deck has to say it is ready before a frame that reports failure gives up on it. */
const READY_TIMEOUT_MS = 20_000

/**
 * How long a frame that finished loading has left to say it is ready: the runtime says so once the
 * page is parsed, before it loads, so one that loaded without saying it is not the page, such as
 * the browser's error page for a frame it blocked.
 */
const LOADED_READY_MS = 2_000

/**
 * A version in a sandboxed frame, served from the API under a short-lived link. The frame has an
 * opaque origin, so its page cannot read the app's cookies or call the API as the reader: it
 * talks to the app only in messages, and the app listens only to its own frame and reads only
 * events of the protocol's shape. The app's theme goes in as tokens, read where the frame is
 * mounted, so an artifact's theme applies too.
 *
 * The frame stays hidden until its theme is applied, then replaces `fallback`: until the tokens
 * arrive, a deck paints in the kit's light defaults, which flash on a dark page.
 *
 * A page in it keeps data with `sixb.state`, and reads its version's queries with `sixb.query`: the
 * frame's calls are answered here, for the artifact and the version it shows and the signed-in
 * reader, however many frames of it are open. When the rows of a query the page read change, the
 * frame tells it with `query.changed`, and the page reads them again.
 *
 * The frame opens no window, and the app's policy lets it navigate only on the frames' origin, so a
 * page's code cannot send what it reads to another site by loading an address: a web link the
 * reader follows is opened from here, in a new tab.
 */
export function ArtifactFrame({
  version,
  entry = version.entry,
  title,
  onEvent,
  className,
  handle,
  start,
  decorative = false,
  editable = false,
  sound = false,
  fallback,
  failure,
  onFailure,
  overlay,
}: {
  readonly version: ArtifactVersion
  /** The page it opens, one of the version's frame entries: its entry, or a canvas's board. */
  readonly entry?: string
  readonly title: string
  /** How it opens; a change loads the frame again, so this is for where it starts. */
  readonly start?: FrameStart
  /** A picture of the deck, as a thumbnail is: it takes no focus, clicks, or reading. */
  readonly decorative?: boolean
  /**
   * A canvas's board served for editing, its elements marked by address: the frame then picks
   * and types into them once asked to with `edit`.
   */
  readonly editable?: boolean
  /**
   * A video, which plays its sound when the reader starts it in the app: the frame may play media
   * with sound once the app's page has the reader's gesture, as Chrome asks of a frame.
   */
  readonly sound?: boolean
  readonly onEvent?: (event: FrameEvent) => void
  readonly className?: string
  /** What shows where the frame will be while it loads, and under it as it fades in. */
  readonly fallback?: ReactNode
  /**
   * What shows instead when the deck cannot open: no link could be had for it, or it never said
   * it was ready. A frame that reports failure loads at once; others wait until they near the
   * viewport.
   */
  readonly failure?: ReactNode
  /** Told once the frame cannot open, as `failure` shows: for a caller that says it its own way. */
  readonly onFailure?: () => void
  /**
   * What the app draws over the frame, in the frame's own pixels, once the frame shows: another
   * artifact a deck embeds. Clicks reach the frame except where the overlay draws.
   */
  readonly overlay?: ReactNode
  /** Where to put the handle that asks the frame for things (`ref` is not a prop in React 18). */
  readonly handle?: Ref<ArtifactFrameHandle>
}) {
  const iframe = useRef<HTMLIFrameElement | null>(null)
  const pending = useRef(new Map<number, { resolve: () => void; reject: (error: Error) => void }>())
  const nextId = useRef(0)
  const onEventRef = useRef(onEvent)
  onEventRef.current = onEvent
  // The source that has said it is ready, and the one it has shown, themed: a new source starts
  // hidden again.
  const [ready, setReady] = useState<string | null>(null)
  const [shown, setShown] = useState<string | null>(null)
  const [timedOut, setTimedOut] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<string | null>(null)
  const reportsFailure = failure !== undefined || onFailure !== undefined
  const queries = useQueryClient()
  // What the frame shows when it calls: a pinned version runs that version's queries.
  const shows = useRef(version)
  shows.current = version

  const frame = useQuery(frameLink(version))

  // The queries the page in the frame read, for the source it read them in: a page that loads
  // again reads its own.
  const [read, setRead] = useState<{
    readonly source: string | undefined
    readonly names: readonly string[]
  }>({ source: undefined, names: [] })

  // Each frame keeps the link it loaded until it loads again: every frame of a version shares the
  // query, and a link minted for a later mount would otherwise load every mounted frame again, at
  // its start. A link serves one revision, so an open version that changed loads the new one.
  const identity = frameIdentity(version)
  const [kept, setKept] = useState<{ readonly identity: string; readonly path: string } | null>(
    null
  )
  if (frame.data && kept?.identity !== identity) setKept({ identity, path: frame.data.path })
  const path = kept?.identity === identity ? kept.path : undefined
  const source = path
    ? `${frameUrl(path, entry)}${editable ? "?sixb-edit" : ""}${frameStartHash(start ?? {})}`
    : undefined
  const sourceRef = useRef(source)
  sourceRef.current = source
  const pathRef = useRef(path)
  pathRef.current = path

  const readNames = read.source === source ? read.names : NO_QUERIES

  // A page shown as it was keeps what it writes to itself, until it loads again.
  const past = useArtifactView()?.past ?? false
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new source is a new page.
  const answerState = useMemo(
    () =>
      past
        ? pastStateAnswers(queries, version.artifactId)
        : (call: Parameters<typeof answerStateCall>[2]) =>
            answerStateCall(queries, version.artifactId, call),
    [past, queries, version.artifactId, source]
  )

  const send = useCallback<ArtifactFrameHandle["send"]>((method, params, transfer = []) => {
    const target = iframe.current?.contentWindow
    if (!target) return Promise.reject(new Error("[SixbApp] The frame is not loaded."))
    nextId.current += 1
    const id = nextId.current
    return new Promise<void>((resolve, reject) => {
      pending.current.set(id, { resolve, reject })
      // The frame's origin is opaque, so a target origin cannot name it.
      target.postMessage({ protocol: FRAME_PROTOCOL, id, method, params }, "*", transfer)
    })
  }, [])
  useImperativeHandle(
    handle,
    () => ({ send, window: () => iframe.current?.contentWindow ?? null }),
    [send]
  )

  // A frame that loads again, or goes, answers nothing it was asked before.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new source is a new frame.
  useEffect(() => {
    const requests = pending.current
    return () => {
      for (const request of requests.values()) {
        request.reject(new Error("[SixbApp] The frame closed before it answered."))
      }
      requests.clear()
    }
  }, [source])

  const sendTheme = useCallback(async () => {
    const host = iframe.current?.parentElement
    if (!host) return
    const style = getComputedStyle(host)
    const tokens: Record<string, string> = {}
    for (const token of FRAME_THEME_TOKENS) {
      const value = style.getPropertyValue(token).trim()
      if (value) tokens[token] = value
    }
    const dark = host.closest(".dark, .light")?.classList.contains("dark") ?? false
    await send("theme", { tokens, dark }).catch(() => {})
  }, [send])

  useEffect(
    () =>
      onFrameMessage((message) => {
        // Only the frame this component holds speaks to it.
        if (!iframe.current || message.source !== iframe.current.contentWindow) return
        const data = message.data as Record<string, unknown> | null
        if (!data || data.protocol !== FRAME_PROTOCOL) return
        if ("call" in data) {
          const call = parseFrameCall(data)
          const frame = message.source as Window
          const answer = (result: Omit<FrameCallResult, "protocol">) =>
            frame.postMessage({ protocol: FRAME_PROTOCOL, ...result }, "*")
          if (!call) {
            // A call the protocol can't take still settles, so the page's promise never hangs.
            if (Number.isSafeInteger(data.call)) {
              const api = String(data.method).startsWith("query.") ? "sixb.query" : "sixb.state"
              answer({ result: Number(data.call), error: `[SixbApp] ${api} refused the call.` })
            }
            return
          }

          if (call.method === "query.run") {
            const { name } = call.params
            setRead((current) => {
              const names = current.source === sourceRef.current ? current.names : NO_QUERIES
              return names.includes(name)
                ? current
                : { source: sourceRef.current, names: [...names, name] }
            })
          }

          const answered =
            call.method === "query.run"
              ? answerQueryCall(queries, shows.current, call)
              : answerState(call)
          answered.then(
            (value) => answer({ result: call.call, ...(value === undefined ? {} : { value }) }),
            (error: unknown) =>
              answer({
                result: call.call,
                error: error instanceof Error ? error.message : String(error),
              })
          )
          return
        }
        if (typeof data.id === "number") {
          const request = pending.current.get(data.id)
          pending.current.delete(data.id)
          if (typeof data.error === "string") request?.reject(new Error(data.error))
          else request?.resolve()
          return
        }
        const event = parseFrameEvent(data)
        // Editing reports only through the port it was handed: the page's scripts post here too.
        if (!event || event.event.startsWith("edit.")) return
        if (event.event === "link") {
          openWebLink(iframe.current, event.params.url)
          return
        }
        if (event.event === "ready") {
          const loaded = sourceRef.current ?? null
          setReady(loaded)
          sendTheme().then(() => setShown(loaded))
        }
        onEventRef.current?.(event)
      }),
    [sendTheme, queries, answerState]
  )

  // A frame that loads again does it on a link that still works: the one it kept may have
  // expired while it was open. A newer link is a new source, and the same one reloads in place.
  const reload = useCallback(async () => {
    const link = await queries.fetchQuery(frameLink(version))

    if (link.path === pathRef.current) return send("reload", {})

    setKept({ identity: frameIdentity(version), path: link.path })
  }, [queries, send, version])

  useQueryChanges(version, readNames, (name) => {
    send("query.changed", { name }).catch(() => {})
  })

  // A page whose data was reset starts over, wherever it is open.
  useEffect(
    () =>
      onPageStateReset((reset) => {
        if (reset !== shows.current.artifactId) return

        reload().catch(() => send("reload", {}).catch(() => {}))
      }),
    [reload, send]
  )

  // A ready frame has the theme as it was then. The app's mode changes the class on <html>, and an
  // artifact's own theme arrives with its file and changes the classes and tokens around the
  // frame: either sends it again.
  const isReady = source !== undefined && ready === source
  useEffect(() => {
    if (!isReady) return
    return onAppThemeChange(() => {
      sendTheme()
    })
  }, [isReady, sendTheme])
  const artifactTheme = useArtifactTheme(version)
  const themed = useRef(artifactTheme)
  useEffect(() => {
    if (themed.current === artifactTheme) return
    themed.current = artifactTheme
    if (isReady) sendTheme()
  }, [artifactTheme, isReady, sendTheme])

  // A picture of the deck takes no focus, and neither does what it holds: `tabIndex` alone would
  // leave its links in the page's tab order. A canvas's board becomes one, and stops being one,
  // without loading again.
  const attach = useCallback(
    (element: HTMLIFrameElement | null) => {
      iframe.current = element
      if (element) element.inert = decorative
    },
    [decorative]
  )

  useEffect(() => {
    if (!reportsFailure || !source || ready === source) return
    const timer = setTimeout(
      () => setTimedOut(source),
      loaded === source ? LOADED_READY_MS : READY_TIMEOUT_MS
    )
    return () => clearTimeout(timer)
  }, [reportsFailure, source, ready, loaded])
  // A link that fails for a later mount leaves a frame that has one as it is.
  const failed =
    reportsFailure && (source === undefined ? frame.isError : timedOut === source && !isReady)
  const onFailureRef = useRef(onFailure)
  onFailureRef.current = onFailure
  useEffect(() => {
    if (failed) onFailureRef.current?.()
  }, [failed])

  // The frame is transparent: once it shows, nothing stays beneath it to show through where its
  // page bounces past an end.
  const beneath = failed ? (
    failure === undefined ? null : (
      <div className="absolute inset-0 flex">{failure}</div>
    )
  ) : shown === source ? null : (
    fallback
  )

  return (
    <div className={cn("relative min-h-0 min-w-0", className)}>
      {beneath}
      {source ? (
        <iframe
          ref={attach}
          key={source}
          src={source}
          title={title}
          loading={reportsFailure ? "eager" : "lazy"}
          onLoad={() => setLoaded(source)}
          className={cn(
            "absolute inset-0 size-full border-0 bg-transparent transition-opacity duration-200 ease-out motion-reduce:transition-none",
            shown === source ? "opacity-100" : "opacity-0"
          )}
          sandbox="allow-scripts allow-modals"
          referrerPolicy="no-referrer"
          allow={sound ? "autoplay; fullscreen" : "fullscreen"}
          {...(decorative
            ? { tabIndex: -1, "aria-hidden": true, style: { pointerEvents: "none" } }
            : {})}
        />
      ) : null}
      {overlay && source && shown === source ? (
        <div className="pointer-events-none absolute inset-0 overflow-hidden">{overlay}</div>
      ) : null}
    </div>
  )
}

/**
 * Opens a web page a frame's link points to, in a new tab that knows nothing of the app or the
 * frame, while the reader is acting in that frame: it holds the focus, and the browser marks the
 * app active for a moment after a click or a key in it. No script can do either, so a page's code
 * cannot open a page on its own, and opening one uses the moment up: one click, one tab.
 *
 * The limit: within that moment, the page's code chooses what opens, as it chooses where any of
 * its links points. A click on one of its buttons can open a page its code wrote the address of.
 */
function openWebLink(frame: HTMLIFrameElement, url: string): void {
  if (document.activeElement !== frame) return

  // Where the browser cannot say, it still opens a window only for a reader's action.
  if (navigator.userActivation && !navigator.userActivation.isActive) return

  window.open(url, "_blank", "noopener,noreferrer")
}

const NO_QUERIES: readonly string[] = []

/** What a frame shows: a version at one revision, which its link serves. */
function frameIdentity(version: ArtifactVersion): string {
  return `${version.artifactId}@${versionAddress(version).ref}#${version.revision}`
}

/**
 * A version's frame link, shared by its frames and reused while it has most of its hour left. A
 * link serves the revision it was minted at: an open version that changed asks for another.
 */
function frameLink(version: ArtifactVersion) {
  return queryOptions({
    queryKey: frameLinkKey(version),
    queryFn: async () => {
      const { data } = await createArtifactFrame({
        path: { artifactId: version.artifactId, version: String(versionAddress(version).ref) },
        throwOnError: true,
      })
      return data
    },
    staleTime: FRAME_REUSE_MS,
    gcTime: FRAME_REUSE_MS,
    retry: false,
  })
}

/** Where a version's frame link is cached, at its revision; a test seeds it there. */
export function frameLinkKey(
  version: Pick<ArtifactVersion, "artifactId" | "version" | "revision" | "restorePoint">
) {
  const { artifactId, ref } = versionAddress(version)
  return ["artifact-frame", artifactId, ref, version.revision] as const
}

/** The frame's entry on the API, which may be another origin than the app's. */
function frameUrl(path: string, entry: string): string {
  const base = client.getConfig().baseUrl || window.location.origin
  return new URL(`${path}${entry.split("/").map(encodeURIComponent).join("/")}`, base).toString()
}

/**
 * One listener on the page for every frame mounted, however many a deck's filmstrip holds: the
 * first subscriber attaches it, and the last to leave takes it away.
 */
function shared<Value>(attach: (dispatch: (value: Value) => void) => () => void) {
  const listeners = new Set<(value: Value) => void>()
  let detach: (() => void) | null = null
  return (listener: (value: Value) => void): (() => void) => {
    listeners.add(listener)
    detach ??= attach((value) => {
      for (const each of listeners) each(value)
    })
    return () => {
      listeners.delete(listener)
      if (listeners.size > 0) return
      detach?.()
      detach = null
    }
  }
}

const onFrameMessage = shared<MessageEvent>((dispatch) => {
  window.addEventListener("message", dispatch)
  return () => window.removeEventListener("message", dispatch)
})

const onAppThemeChange = shared<void>((dispatch) => {
  const observer = new MutationObserver(() => dispatch())
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => observer.disconnect()
})
