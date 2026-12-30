import { CANVAS_FILE, parseFrameEvent } from "@sixb/core/artifacts"
import { cn } from "@sixb/ui/lib/utils"
import { useStoreApi } from "@xyflow/react"
import type { LucideIcon } from "lucide-react"
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { versionAddress } from "../../file-source"
import { ArtifactFrame, type ArtifactFrameHandle } from "../../frame"
import type { ArtifactVersion } from "../../queries"
import type { ArtifactThemeAttributes } from "../../theme"
import type { BoardGestures } from "./gestures"
import type { BoardPreviews } from "./previews"

/** The most boards and embeds live at once: each board is a page running in its own frame. */
export const MAX_LIVE_BOARDS = 8
/**
 * A board starts running once the view shows it at half its size, where its page's text still
 * reads. Smaller, its picture shows as much, so it is its tile.
 */
export const LIVE_FROM_SCALE = 0.5
/**
 * Or, while it has no picture, once it is this wide on screen, a phone's width, where a wide
 * board's layout reads: its outline shows nothing of it.
 */
export const LIVE_FROM_WIDTH = 360

/** A board's or an embed's place on the canvas. */
export interface BoardPlace {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  /** Whether its tile is a picture of it: a board's ready preview. */
  readonly pictured?: boolean
}

/** Where the board view is: React Flow's transform, the pan then the zoom, and its size. */
export interface BoardView {
  readonly transform: readonly [number, number, number]
  readonly width: number
  readonly height: number
}

/**
 * The boards and embeds to run, from where the board view is: those on screen and large enough
 * there, or running already, at most {@link MAX_LIVE_BOARDS}. One running keeps running however
 * small while it is on screen, so zooming out never reloads it. Those running come first, so a
 * pan doesn't swap one page for another, then the nearest the middle of the view. The others show
 * their tile until the view comes to them.
 */
export function liveBoards(
  boards: readonly BoardPlace[],
  view: BoardView,
  running: ReadonlySet<string> = new Set()
): ReadonlySet<string> {
  const [panX, panY, zoom] = view.transform
  const centerX = view.width / 2
  const centerY = view.height / 2

  const candidates = boards.flatMap((board) => {
    const left = board.x * zoom + panX
    const top = board.y * zoom + panY
    const width = board.w * zoom
    const height = board.h * zoom
    const onScreen = left < view.width && left + width > 0 && top < view.height && top + height > 0
    const half = board.w * LIVE_FROM_SCALE
    const large = width >= (board.pictured ? half : Math.min(half, LIVE_FROM_WIDTH))
    const kept = running.has(board.id)
    if (!onScreen || (!large && !kept)) return []

    const distance = Math.hypot(left + width / 2 - centerX, top + height / 2 - centerY)
    return [{ id: board.id, kept, distance }]
  })

  candidates.sort((a, b) => Number(b.kept) - Number(a.kept) || a.distance - b.distance)
  return new Set(candidates.slice(0, MAX_LIVE_BOARDS).map((candidate) => candidate.id))
}

/**
 * The boards and embeds running, kept as the view moves. Each item reads whether it is one of
 * them, so a change draws again only the items it starts or stops, and a pan draws nothing.
 */
export interface LiveSet {
  readonly has: (id: string) => boolean
  readonly subscribe: (listener: () => void) => () => void
}

/** The live set of these boards and embeds, worked out again as React Flow's view changes. */
export function useLiveSet(places: readonly BoardPlace[]): LiveSet {
  const store = useStoreApi()
  const [live] = useState(createLiveSet)

  useEffect(() => {
    let last: BoardView | null = null
    const update = () => {
      const { transform, width, height, fitViewQueued } = store.getState()
      // Until the view is fitted, it is not where the reader will see it: a board there would
      // start only to be seen small.
      if (fitViewQueued) return

      // The store changes for more than the view: what doesn't move it changes nothing here.
      if (
        last &&
        last.width === width &&
        last.height === height &&
        last.transform.every((value, index) => value === transform[index])
      ) {
        return
      }

      last = { transform, width, height }
      live.set(liveBoards(places, last, live.current()))
    }

    update()
    return store.subscribe(update)
  }, [store, places, live])

  return live
}

function createLiveSet(): LiveSet & {
  readonly current: () => ReadonlySet<string>
  readonly set: (next: ReadonlySet<string>) => void
} {
  let current: ReadonlySet<string> = new Set()
  const listeners = new Set<() => void>()

  return {
    has: (id) => current.has(id),
    current: () => current,
    set: (next) => {
      if (next.size === current.size && [...next].every((id) => current.has(id))) return

      current = next
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const NOTHING_LIVE: LiveSet = { has: () => false, subscribe: () => () => {} }

interface LiveBoards {
  readonly version: ArtifactVersion | null
  readonly live: LiveSet
  /** Whether each board's picture is ready, and the mode the reader sees it in. */
  readonly previews: BoardPreviews
  readonly mode: "light" | "dark"
  /** The artifact's own theme, which its boards and embeds draw in and the surface does not. */
  readonly theme?: ArtifactThemeAttributes
  /** Opens a board over the canvas. */
  readonly open?: (id: string) => void
  /** The link to a board or a section, zoomed to on the canvas; absent for a reader with none. */
  readonly linkTo?: (id: string) => string
  /**
   * Whether the reader uses the running boards' pages in place: with Select, whether or not they
   * may change the canvas, not with the hand or while they place a comment.
   */
  readonly interactive?: boolean
  /** What the canvas does with what a running board's page hands it. */
  readonly gestures?: BoardGestures | null
}

const LiveBoardsContext = createContext<LiveBoards>({
  version: null,
  live: NOTHING_LIVE,
  previews: {},
  mode: "light",
})

/** The board view's version, the boards it runs, their pictures, and how to open one. */
export function useLiveBoards(): LiveBoards {
  return useContext(LiveBoardsContext)
}

/** Whether a board or an embed runs now: it draws again only as that changes. */
export function useLive(id: string): boolean {
  const { live } = useContext(LiveBoardsContext)
  return useSyncExternalStore(
    live.subscribe,
    () => live.has(id),
    () => false
  )
}

export function LiveBoardsProvider({
  value,
  children,
}: {
  readonly value: LiveBoards
  readonly children: ReactNode
}) {
  return <LiveBoardsContext.Provider value={value}>{children}</LiveBoardsContext.Provider>
}

/**
 * What a board or an embed shows while it doesn't run: a picture of it when there is one, else
 * its outline, the icon of what it is in the middle, breathing while its picture is on its way.
 * A board that changes keeps its last picture, breathing, until the new one is ready. A picture
 * that can't be loaded gives way to its fallback, then to the outline. The name above says which
 * it is.
 */
export function ItemTile({
  icon: Icon,
  preview,
  fallback,
  pending = false,
  onFail,
}: {
  readonly icon: LucideIcon
  /** A picture of the item, the size of its box. */
  readonly preview?: string
  /** Another picture of it, for when that one can't be loaded. */
  readonly fallback?: string
  readonly pending?: boolean
  /** A picture could not be had: what the tile knows of its pictures may be out of date. */
  readonly onFail?: () => void
}) {
  const picture = usePicture(preview, fallback, pending, onFail)

  if (picture.src) {
    const src = picture.src
    return (
      <img
        src={src}
        alt=""
        // React Flow mounts only the items in view, so a zoom out mounts again the boards a zoom
        // in let go. One whose picture is held paints it in the frame it mounts; decoded apart
        // from the page, or loaded lazily, it would paint blank first.
        decoding={heldPictures.has(src) ? "sync" : "async"}
        draggable={false}
        onLoad={(event) => holdPicture(src, event.currentTarget)}
        onError={picture.fail}
        // From the top at the item's width: a board taller than its picture, which stops 4000
        // pixels down, shows the rest empty rather than a picture zoomed to fill it.
        className={cn(
          "block size-full object-contain object-top",
          pending && "motion-safe:animate-pulse"
        )}
        {...(pending ? { "aria-busy": true } : {})}
      />
    )
  }
  return (
    <div
      className="flex size-full items-center justify-center bg-card"
      {...(pending ? { "aria-busy": true } : {})}
    >
      {/*
       * The icon breathes, not the tile, and only while the board is near enough to see it
       * (artifacts.css): a hundred tiles breathing are a hundred repaints a frame.
       */}
      <Icon
        className={cn("size-12 text-muted-foreground/30", pending && "motion-safe:animate-pulse")}
        strokeWidth={1}
        aria-hidden="true"
      />
    </div>
  )
}

const NOTHING_FAILED: ReadonlySet<string> = new Set()

/** The most pictures held at once: about a screen of boards drawn small, or a few drawn large. */
const MAX_HELD_PICTURES = 48

/**
 * The pictures boards showed last, by address, oldest first. Once the last image showing one is
 * gone, as a board React Flow lets go of is, the browser drops it from memory and a board mounted
 * again reads it back from disk, blank meanwhile; an image held here keeps it ready.
 */
const heldPictures = new Map<string, HTMLImageElement>()

function holdPicture(src: string, image: HTMLImageElement): void {
  heldPictures.delete(src)
  // A copy, not the element shown: holding that would keep its board's whole tree alive.
  const held = new Image()
  held.src = image.currentSrc || src
  heldPictures.set(src, held)
  if (heldPictures.size <= MAX_HELD_PICTURES) return

  const oldest = heldPictures.keys().next().value
  if (oldest !== undefined) heldPictures.delete(oldest)
}

/**
 * The picture to show of `preview`, else of `fallback` once it fails, without going blank as it
 * changes: the one shown stays until the next has decoded, so a sharper picture, or one in the
 * other mode, takes its place in one frame. While the next is `pending`, the one shown stays too:
 * a board that changed shows its last picture until the new one is rendered. Nothing is shown
 * before the first one, which loads in place, as an image does.
 */
function usePicture(
  preview: string | undefined,
  fallback: string | undefined,
  pending: boolean,
  onFail: (() => void) | undefined
): { readonly src: string | null; readonly fail: () => void } {
  const [failed, setFailed] = useState(NOTHING_FAILED)
  const onFailRef = useRef(onFail)
  onFailRef.current = onFail
  const wanted = [preview, fallback].find((src) => src !== undefined && !failed.has(src)) ?? null
  const [shown, setShown] = useState(wanted)
  const showing = shown !== null && !failed.has(shown)

  useEffect(() => {
    if (wanted === shown) return

    // The next one is on its way: the one shown stays until it is ready.
    if (!wanted && pending && showing) return

    // Nothing worth keeping on screen, or nothing to come: the next one loads in place.
    if (!wanted || !showing) {
      setShown(wanted)
      return
    }

    let current = true
    const next = new Image()
    next.src = wanted
    next.decode().then(
      () => {
        holdPicture(wanted, next)
        if (current) setShown(wanted)
      },
      () => {
        if (!current) return

        setFailed((all) => new Set(all).add(wanted))
        onFailRef.current?.()
      }
    )
    return () => {
      current = false
    }
  }, [wanted, shown, showing, pending])

  return {
    src: showing ? shown : wanted,
    fail: () => {
      const src = showing ? shown : wanted
      if (!src) return

      setFailed((all) => new Set(all).add(src))
      onFailRef.current?.()
    },
  }
}

/**
 * The version a board's frame runs, kept as long as the pages it holds are the same: a canvas
 * edited live is written again every few seconds, moving its revision, while only `canvas.json`
 * changes. Its boards then keep running as they were rather than load again, and load the next
 * revision only once a page, or a file one loads, changed.
 */
function usePagesVersion(version: ArtifactVersion | null): ArtifactVersion | null {
  const kept = useRef<{ readonly version: ArtifactVersion; readonly pages: string } | null>(null)
  if (!version) return null

  const pages = `${version.artifactId}@${versionAddress(version).ref}\n${version.files
    .filter((file) => file.path !== CANVAS_FILE)
    .map((file) => `${file.path}:${file.file.digest}`)
    .join("\n")}`
  if (kept.current?.pages !== pages) kept.current = { version, pages }
  return kept.current.version
}

/**
 * A board's page, running, when the view shows it large enough, over its tile: the tile stays
 * under the frame while it fades in, once its page is ready, so a board never flashes blank as it
 * starts or stops; then the tile goes, so nothing of it shows through a page drawn on the board's
 * own surface.
 *
 * With Select, a running page is the reader's to use in place: its clicks, keys, text and cursor
 * are its own, and its frame hands the canvas what moves it, as `gestures.ts` says. With the hand
 * or placing a comment, or until it runs, it takes no clicks: a drag across it pans, as across its
 * picture.
 */
export function LiveBoard({
  id,
  file,
  title,
  tile,
}: {
  readonly id: string
  readonly file: string
  readonly title: string
  readonly tile: ReactNode
}) {
  const { version, interactive = false, gestures = null } = useContext(LiveBoardsContext)
  const live = useLive(id)
  const pages = usePagesVersion(version)
  // The pages whose frame said it is ready: a frame that runs other pages, or stops, shows the
  // tile again until it is.
  const [ready, setReady] = useState<ArtifactVersion | null>(null)
  const running = live && pages !== null && ready === pages
  const usable = running && interactive

  const page = useRef<HTMLDivElement | null>(null)
  const handle = useRef<ArtifactFrameHandle | null>(null)
  /** Each load the frame said it is ready, for its port to be handed over again. */
  const [loads, setLoads] = useState(0)
  useCanvasPort(id, gestures, handle, loads, page)

  return (
    <div
      ref={page}
      className="group/board relative size-full"
      data-running={running ? "" : undefined}
      data-interactive={usable ? "" : undefined}
    >
      {/* Gone once the frame has faded in over it: as long as the fade, then not drawn at all. */}
      <div className="size-full transition-[visibility] delay-300 group-data-[running]/board:invisible">
        {tile}
      </div>
      {pages && live ? (
        <ArtifactFrame
          version={pages}
          entry={file}
          title={title}
          decorative={!usable}
          handle={handle}
          className="absolute inset-0 overflow-hidden rounded-[10px]"
          onEvent={(event) => {
            if (event.event !== "ready") return
            setReady(pages)
            setLoads((count) => count + 1)
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * Each load of a running board's frame, a port of its own, handed over with its first `canvas`
 * request: what moves the canvas comes through it alone, never through the window, where the
 * page's scripts post too. The frame hears from then on whether the canvas pans by the wheel.
 */
function useCanvasPort(
  id: string,
  gestures: BoardGestures | null,
  handle: RefObject<ArtifactFrameHandle | null>,
  loads: number,
  page: RefObject<HTMLElement | null>
): void {
  useEffect(() => {
    if (loads === 0 || !gestures) return

    const channel = new MessageChannel()
    channel.port1.onmessage = (message: MessageEvent) => {
      const event = parseFrameEvent(message.data)
      if (event) gestures.receive(id, event, page.current)
    }
    const tell = (moving: boolean, transfer: Transferable[] = []) => {
      handle.current?.send("canvas", { moving }, transfer).catch(() => {})
    }

    tell(gestures.moving(), [channel.port2])
    const stop = gestures.onMoving((moving) => tell(moving))
    return () => {
      stop()
      channel.port1.close()
    }
  }, [id, gestures, handle, loads, page])
}
