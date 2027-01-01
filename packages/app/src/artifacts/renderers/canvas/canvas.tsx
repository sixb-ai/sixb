// Loaded only when a canvas opens, so React Flow's code stays out of every other artifact's bundle.
// Its stylesheet, canvas.css, is part of the framework's.

import type { Canvas, CanvasArrow, CanvasBoard as CanvasBoardItem } from "@sixb/core/artifacts"
import { CANVAS_FIT_PADDING } from "@sixb/core/artifacts"
import {
  type FitViewOptions,
  type Node,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useStore,
  useStoreApi,
} from "@xyflow/react"
import {
  memo,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { CommentsPanel } from "../../comments/panel"
import { useStartEditing } from "../../edit-session"
import type { LiveArtifact } from "../../live/session"
import { useArtifactMessages } from "../../messages"
import type { PartLink } from "../../part-link"
import type { ArtifactVersion } from "../../queries"
import type { ArtifactThemeAttributes } from "../../theme"
import { useArtifactView } from "../../view-context"
import { addressedItem, type CanvasAddress, useCanvasAddress } from "./address"
import { CANVAS_EDGE_TYPES } from "./arrows"
import { LiveBoardsProvider, useLiveSet } from "./board"
import type { CommentPick } from "./board-editor"
import { CanvasCommentPins } from "./comment-pins"
import { CanvasCommentsHint, ThreadWhere, useCanvasCommenting } from "./commenting"
import { CanvasControls } from "./controls"
import { CanvasDock, type CanvasTool, CommentButton, EditBoardButton } from "./dock"
import type { Box } from "./draft"
import { type CanvasEditor, useBoardEditing } from "./edit-mode"
import { CanvasEditingProvider, type CanvasItemEditing } from "./editing"
import { BoardFocus, followedArrow } from "./focus"
import { holdPagesWhileHandled, useBoardGestures } from "./gestures"
import { CANVAS_NODE_TYPES, NAME_SCALE, zoomMarks } from "./items"
import { PresenceLayer, SelectedFrames } from "./presence"
import { boardPreviewUrl, useBoardPreviews } from "./previews"

/**
 * The margin around the one item an address names. Its name sits above it, so the top leaves room
 * for that under the zoom menu, which on a phone reaches over the item.
 */
const FRAMED_PADDING = { x: CANVAS_FIT_PADDING, top: "84px", bottom: CANVAS_FIT_PADDING } as const

/**
 * A canvas on an endless board: drag or scroll to pan, pinch or ⌘-scroll to zoom, the zoom
 * controls in a corner. Boards and embeds run live once the view shows them large enough, and a
 * running board's page is the reader's to use in place while they read; double-click a board,
 * press Enter on it, or press its Open to open it over the canvas. It opens zoomed to the item an
 * address names, selected, else fitted to everything, and the address follows what the reader
 * selects and opens. Given an editor, its items are moved, resized, connected, and typed into, with
 * a toolbar to add more.
 */
export default memo(function CanvasBoard({
  canvas,
  version,
  title,
  mode,
  boardMode = mode,
  focus,
  openFocus = false,
  onShown,
  linkTo,
  edit,
  live,
  theme,
}: {
  readonly canvas: Canvas
  /** The version the canvas is, whose frames its boards run in; none draws boards as tiles. */
  readonly version?: ArtifactVersion
  readonly title: string
  /**
   * The app's mode, which the surface draws in. React Flow marks its root with it, and the app's
   * light tokens answer to `.light` as well as the root, so a surface left at React Flow's default
   * draws light in dark mode.
   */
  readonly mode: "light" | "dark"
  /** The mode the boards draw in, and are pictured in: the one theme.json pins, else the app's. */
  readonly boardMode?: "light" | "dark"
  /** The item the address names, as `artifact:…#id` does: shown and selected. */
  readonly focus?: string
  /** Opens that item over the canvas, when it is a board. */
  readonly openFocus?: boolean
  /** Hears what the reader selects or opens, for the address to name it. */
  readonly onShown?: (shown: CanvasAddress) => void
  /** The link to one of its items, or to a board opened over it; absent for a reader with none. */
  readonly linkTo?: PartLink
  /** Edits the canvas; without it, it is read. */
  readonly edit?: CanvasEditor
  /** The live artifact the canvas is drawn from: who else is on it shows over it. */
  readonly live?: LiveArtifact
  /**
   * The artifact's own theme, for its boards and embeds alone: the surface they lie on, its notes
   * and arrows, and the comments beside it are the app's.
   */
  readonly theme?: ArtifactThemeAttributes
}) {
  return (
    <ReactFlowProvider>
      <Board
        canvas={canvas}
        title={title}
        mode={mode}
        boardMode={boardMode}
        {...(version ? { version } : {})}
        {...(focus ? { focus } : {})}
        openFocus={openFocus}
        {...(onShown ? { onShown } : {})}
        {...(linkTo ? { linkTo } : {})}
        {...(edit ? { edit } : {})}
        {...(live ? { liveArtifact: live } : {})}
        {...(theme ? { theme } : {})}
      />
    </ReactFlowProvider>
  )
})

function Board({
  canvas,
  version,
  title,
  mode,
  boardMode,
  focus,
  openFocus,
  onShown,
  linkTo,
  edit,
  liveArtifact,
  theme,
}: {
  readonly canvas: Canvas
  readonly version?: ArtifactVersion
  readonly title: string
  readonly mode: "light" | "dark"
  readonly boardMode: "light" | "dark"
  readonly focus?: string
  readonly openFocus: boolean
  readonly onShown?: (shown: CanvasAddress) => void
  readonly linkTo?: PartLink
  readonly edit?: CanvasEditor
  readonly liveArtifact?: LiveArtifact
  readonly theme?: ArtifactThemeAttributes
}) {
  const messages = useArtifactMessages().canvas
  const boards = useMemo(
    () => canvas.items.filter((item): item is CanvasBoardItem => item.type === "board"),
    [canvas]
  )
  const arrows = useMemo(
    () => canvas.items.filter((item): item is CanvasArrow => item.type === "arrow"),
    [canvas]
  )

  // Each board's picture, while it is rendered and once it is ready.
  const previews = useBoardPreviews(version)

  // The boards and embeds to run, as the view comes to them: each knows whether it is one, so a
  // pan draws nothing again. Those running keep running while they are on screen, and a board
  // whose picture is ready waits to be larger: its picture shows as much until then.
  const places = useMemo(
    () =>
      canvas.items.flatMap((item) =>
        item.type === "board" || item.type === "embed"
          ? [{ ...item, pictured: previews[item.id] === "ready" }]
          : []
      ),
    [canvas, previews]
  )
  const running = useLiveSet(places)

  // The item the address names as the canvas opens. A board it opens shows over the canvas, which
  // sits behind it zoomed to it.
  const [initial] = useState(() => addressedItem(canvas, focus))
  const [opened, setOpened] = useState<string | null>(() =>
    openFocus && initial?.type === "board" ? initial.id : null
  )
  const { fitView } = useReactFlow()
  // An opened board's picture, at its own size, under its page until the page is ready.
  const pictureOf = useCallback(
    (id: string) =>
      version && previews[id] === "ready" ? boardPreviewUrl(version, id, boardMode) : undefined,
    [version, previews, boardMode]
  )

  const board = useBoardEditing(canvas, edit, version ? setOpened : undefined, initial?.id)
  const { selection, select } = board
  // Back on the canvas, the board just read is the one selected.
  const close = useCallback(() => {
    const id = opened
    setOpened(null)
    if (!id) return

    select([id])
    void fitView({ nodes: [{ id }], padding: CANVAS_FIT_PADDING, maxZoom: 1, duration: 220 })
  }, [opened, select, fitView])

  // The address names the board opened, or the one item selected.
  const only = selection.size === 1 ? addressedItem(canvas, [...selection][0])?.id : undefined
  const part = opened ?? only
  useCanvasAddress({
    address: { ...(focus ? { part: focus } : {}), open: openFocus },
    shown: { ...(part ? { part } : {}), open: opened !== null },
    ...(onShown ? { onShown } : {}),
    onAddress: ({ part, open }) => {
      const item = addressedItem(canvas, part)
      select(item ? [item.id] : [])
      setOpened(open && item?.type === "board" ? item.id : null)
      if (item) {
        void fitView({
          nodes: [{ id: item.id }],
          padding: FRAMED_PADDING,
          maxZoom: 1,
          duration: 260,
        })
      }
    },
  })
  const resizeBoard = useResizeBoard(board.editing ? board.items : null)
  // What edits a board's elements in place: the live canvas, while the reader edits it.
  const editBoard = edit?.live?.editBoard
  const stopCapturing = edit?.live?.stopCapturing
  const boardEditor = useMemo(
    () => (editBoard && stopCapturing ? { editBoard, stopCapturing } : null),
    [editBoard, stopCapturing]
  )
  useNameScaleVariable(board.root)

  // Comments, on the canvas's latest version shown in the viewer.
  const view = useArtifactView()
  const commenting = useCanvasCommenting({
    artifactId: version && view && !view.past ? version.artifactId : null,
    live: liveArtifact ?? null,
    title,
    boards,
    revision: view?.revision ?? version?.revision ?? 1,
  })
  const { getInternalNode, screenToFlowPosition } = useReactFlow()
  const { setCommenting, setPanel, cancelDraft, draft } = commenting

  // What a press does: select, or pan. Placing a comment takes over from either until it ends.
  // Under a finger, whoever may change the canvas starts with the hand until they pick a tool: a
  // drag is how a finger pans, and with Select it would move the item it lands on, for everyone.
  const [picked, setPicked] = useState<CanvasTool | null>(null)
  const [fingered] = useState(underAFinger)
  const tool = picked ?? (board.editing && fingered ? "hand" : "select")
  const pickTool = useCallback(
    (next: CanvasTool) => {
      setPicked(next)
      cancelDraft()
      setCommenting(false)
    },
    [cancelDraft, setCommenting]
  )
  const hand = tool === "hand" && !commenting.commenting

  // Space held pans as the hand does, wherever it is pressed, for as long as it is held.
  const [held, setHeld] = useState(false)
  const pans = hand || held

  // The items' editing, while a press arranges them: with Select, on a canvas being edited. With
  // the hand or a comment being placed, an item shows nothing to move, resize or connect it by.
  const arranged = board.editing && !pans && !commenting.commenting ? board.items : null

  // Comments, from their one button or C: placing them, with the panel open where it fits beside
  // the canvas. A phone's panel would cover what is commented on: it opens once one is written. A
  // canvas not laid out yet has no width to go by, and is taken as wide.
  const toggleComments = useCallback(() => {
    const on = !commenting.commenting
    commenting.toggleCommenting()
    const width = board.root.current?.clientWidth ?? 0
    if (!on) setPanel(false)
    else if (!(width > 0 && width < PANEL_BESIDE_WIDTH)) setPanel(true)
  }, [commenting, setPanel, board.root])
  const stopComments = useCallback(() => {
    cancelDraft()
    setCommenting(false)
    setPanel(false)
  }, [cancelDraft, setCommenting, setPanel])

  // V selects and H pans while the canvas has the focus or the pointer, but in a field; C places a
  // comment, and Esc gives it up.
  const pointed = useRef(false)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const here = board.root.current
      if (!here || !(pointed.current || here.contains(document.activeElement))) return
      const target = event.target
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable]")
      ) {
        return
      }
      const key = event.key.toLowerCase()
      if (event.repeat && key !== "escape") return
      if (key === "v" || key === "h") {
        if (opened) return
        event.preventDefault()
        pickTool(key === "v" ? "select" : "hand")
      } else if (key === "c" && commenting.enabled) {
        event.preventDefault()
        toggleComments()
      } else if (key === "escape" && !opened && (draft || commenting.commenting)) {
        event.preventDefault()
        if (draft) cancelDraft()
        else stopComments()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [commenting, opened, draft, cancelDraft, stopComments, toggleComments, pickTool, board.root])

  // Placing a comment, a click on a board puts it there, and nothing is selected or moved.
  const placing = useMemo(
    () =>
      commenting.commenting
        ? {
            nodesDraggable: false,
            nodesConnectable: false,
            elementsSelectable: false,
            onNodeClick: (event: MouseEvent, node: Node) => {
              // The buttons by a board's name keep their presses.
              if (node.type !== "board" || (event.target as Element).closest("button")) return
              const internal = getInternalNode(node.id)
              const item = boards.find((each) => each.id === node.id)
              if (!internal || !item) return

              const at = screenToFlowPosition({ x: event.clientX, y: event.clientY })
              const { x, y } = internal.internals.positionAbsolute
              commenting.pick(
                node.id,
                {
                  point: {
                    x: Math.min(1, Math.max(0, (at.x - x) / item.w)),
                    y: Math.min(1, Math.max(0, (at.y - y) / item.h)),
                  },
                },
                "canvas"
              )
            },
            onClick: undefined,
            onPaneClick: () => cancelDraft(),
          }
        : {},
    [commenting, getInternalNode, screenToFlowPosition, boards, cancelDraft]
  )

  /** Shows a thread's pin: its board fitted in view, or opened, when one is. */
  const showThread = useCallback(
    (id: string) => {
      commenting.setActive(id)
      const thread = commenting.threads.find((each) => each.comment.id === id)
      const on = thread?.comment.anchor.board
      if (!on || !boards.some((each) => each.id === on)) return
      if (opened) {
        if (opened !== on) setOpened(on)
        return
      }
      void fitView({ nodes: [{ id: on }], padding: CANVAS_FIT_PADDING, maxZoom: 1, duration: 260 })
    },
    [commenting, boards, opened, fitView]
  )

  // With Select, the running boards' pages are the reader's to use in place, whether or not they
  // may change the canvas: a board is pressed by its name or its edge to select and move it. A
  // button or a link in one that reads as the label of an arrow leaving it glides the canvas to
  // the board it points to.
  const reads = !hand && !commenting.commenting && opened === null
  const follow = useRef<(from: string, text: string) => void>(() => {})
  const gestures = useBoardGestures({
    root: board.root,
    pointed,
    reading: reads,
    opened: opened !== null,
    padding: CANVAS_FIT_PADDING,
    onPress: (from, text) => follow.current(from, text),
    onHold: setHeld,
  })
  follow.current = (from, text) => {
    const to = followedArrow(arrows, boards, from, text)
    const target = boards.find((each) => each.id === to)
    if (target) gestures.glide(target)
  }
  // An opened board is read until its own Edit is pressed: another opened starts read again.
  const [editedBoard, setEditedBoard] = useState<string | null>(null)
  const editsBoard = opened !== null && editedBoard === opened

  const live = useMemo(
    () => ({
      version: version ?? null,
      live: running,
      previews,
      mode: boardMode,
      ...(theme ? { theme } : {}),
      interactive: reads && version !== undefined,
      gestures,
      ...(version ? { open: setOpened } : {}),
      ...(linkTo ? { linkTo: (id: string) => linkTo(id) } : {}),
    }),
    [version, running, previews, boardMode, theme, reads, gestures, linkTo]
  )

  // Read, the board's handlers stay the same from one draw to the next, so React Flow doesn't
  // draw every item again when the board does.
  const open = live.open
  const reading = useMemo(
    () => ({
      nodesDraggable: false,
      nodesConnectable: false,
      elementsSelectable: false,
      onNodeDoubleClick: (_: unknown, node: Node) => {
        if (node.type === "board") open?.(node.id)
      },
      // Not React Flow's own click on a node: given one, every item would take the pointer, and a
      // note is read where it lies.
      onClick: (event: MouseEvent) => {
        const target = event.target as Element
        const id = target.closest(SELECTED_AS_READ)?.getAttribute("data-id")
        if (id && !target.closest("button")) select([id])
      },
    }),
    [open, select]
  )
  // A press beside the items, or into the page of a board other than the one selected, lets go of
  // what is selected. A page takes its presses itself: the window losing the focus to it says so.
  // Nothing says the focus went on from one page to another, so it is looked at while in a page.
  const deselect = useCallback(() => {
    if (selection.size > 0) select([])
  }, [selection, select])
  useEffect(() => {
    if (selection.size === 0) return
    let looking: ReturnType<typeof setInterval> | undefined
    const look = () => {
      const frame = board.root.current?.ownerDocument.activeElement
      if (!(frame instanceof HTMLIFrameElement) || !board.root.current?.contains(frame)) return
      const id = frame.closest(".react-flow__node")?.getAttribute("data-id")
      if (id && !selection.has(id)) select([])
    }
    const onBlur = () => {
      look()
      clearInterval(looking)
      looking = setInterval(look, PAGE_FOCUS_MS)
    }
    const onFocus = () => clearInterval(looking)
    window.addEventListener("blur", onBlur)
    window.addEventListener("focus", onFocus)
    return () => {
      clearInterval(looking)
      window.removeEventListener("blur", onBlur)
      window.removeEventListener("focus", onFocus)
    }
  }, [selection, select, board.root])

  // An item with a box opens filling the view; an arrow or a text opens the whole canvas. The
  // options stay the same object as the canvas changes: React Flow takes in each new one.
  const framed = initial?.id
  const fitOptions = useMemo<FitViewOptions>(
    () => ({
      maxZoom: 1,
      ...(framed
        ? { nodes: [{ id: framed }], padding: FRAMED_PADDING }
        : { padding: CANVAS_FIT_PADDING }),
    }),
    [framed]
  )

  return (
    <div
      ref={board.root}
      // Editing, the board takes the keys: it is focused as typing ends.
      tabIndex={board.editing ? -1 : undefined}
      className="sixb-canvas sixb-artboard @container/canvas relative flex size-full bg-background outline-none"
      data-editing={arranged ? "" : undefined}
      data-commenting={commenting.commenting ? "" : undefined}
      data-hand={hand ? "" : undefined}
      data-panning={held ? "" : undefined}
      onPointerDownCapture={holdPagesWhileHandled}
      onPointerEnter={() => {
        pointed.current = true
      }}
      onPointerLeave={() => {
        pointed.current = false
      }}
      data-live={liveArtifact ? "" : undefined}
      role="region"
      aria-label={messages.canvas(title)}
      onKeyDown={(event) => {
        // The comments' keys are their own: Delete in the panel deletes no item, Enter on a pin
        // opens no board.
        const target = event.target as Element
        if (target.closest(COMMENTS)) return
        // Enter on a button by an item's name presses it, whatever is selected.
        if (event.key === "Enter" && target.closest(".react-flow__node button")) return
        if (board.editing) {
          board.onKeyDown(event)
          return
        }
        if (event.key === "Escape" && !opened) deselect()
        // Enter on a board, as the keyboard reaches it, opens it.
        if (event.key !== "Enter" || !live.open) return
        const id = target.closest(".react-flow__node")?.getAttribute("data-id")
        if (id && boards.some((board) => board.id === id)) live.open(id)
      }}
    >
      <div className="relative h-full min-w-0 flex-1 bg-canvas text-foreground">
        <LiveBoardsProvider value={live}>
          <CanvasEditingProvider value={arranged}>
            <ReactFlow
              nodes={board.nodes}
              edges={board.edges}
              nodeTypes={CANVAS_NODE_TYPES}
              edgeTypes={CANVAS_EDGE_TYPES}
              colorMode={mode}
              fitView
              fitViewOptions={fitOptions}
              // Only what the view shows is drawn: a canvas holds up to a thousand items. Each is
              // drawn once at first, so notes and texts are measured, and an arrow draws while any
              // of the box between its ends is in view.
              onlyRenderVisibleElements
              minZoom={0.04}
              maxZoom={2.5}
              // Scroll pans, as a design tool's board does; a pinch, or ⌘ or Ctrl with scroll, zooms.
              panOnScroll
              zoomOnScroll={false}
              zoomOnPinch
              zoomActivationKeyCode={["Meta", "Control"]}
              // A double-click opens a board, or types into an item while editing: it never zooms.
              zoomOnDoubleClick={false}
              panOnDrag
              onPaneClick={deselect}
              {...(board.editing ? board.flow : reading)}
              {...(pans ? HAND : {})}
              {...placing}
              proOptions={{ hideAttribution: true }}
            >
              <CanvasControls padding={CANVAS_FIT_PADDING} />
              {arranged ? null : <SelectedFrames ids={selection} />}
              {liveArtifact ? <PresenceLayer live={liveArtifact} /> : null}
              {board.editing && !hand ? board.toolbar : null}
              <CanvasDock
                tool={commenting.commenting ? null : tool}
                onTool={pickTool}
                {...(board.editing ? { onAdd: board.add } : {})}
                {...(commenting.enabled
                  ? {
                      comments: {
                        active: commenting.commenting,
                        open: commenting.open,
                        onToggle: toggleComments,
                      },
                    }
                  : {})}
              />
              {commenting.enabled ? (
                <>
                  <CanvasCommentPins
                    pins={commenting.pins}
                    active={commenting.active}
                    draft={draft?.where === "canvas" ? draft : null}
                    onOpen={(id) => {
                      commenting.setActive(id)
                      commenting.setPanel(true)
                    }}
                    onSubmitDraft={commenting.submitDraft}
                    onCancelDraft={cancelDraft}
                  />
                  {commenting.commenting ? <ZoomVariable root={board.root} /> : null}
                </>
              ) : null}
            </ReactFlow>
          </CanvasEditingProvider>
        </LiveBoardsProvider>
        {opened && version ? (
          <BoardFocus
            version={version}
            boards={boards}
            arrows={arrows}
            id={opened}
            pictureOf={pictureOf}
            {...(theme ? { theme } : {})}
            onOpen={setOpened}
            onClose={close}
            {...(linkTo ? { linkTo: (id: string) => linkTo(id, { open: true }) } : {})}
            live={liveArtifact ?? null}
            canvas={boardEditor}
            mode={commenting.commenting ? "comment" : boardEditor && editsBoard ? "edit" : "read"}
            // Keep this size resizes the board as its handles on the canvas do.
            {...(resizeBoard ? { onResizeBoard: resizeBoard } : {})}
            tools={
              <>
                {boardEditor ? (
                  <EditBoardButton
                    active={editsBoard && !commenting.commenting}
                    onToggle={() => {
                      setEditedBoard(editsBoard && !commenting.commenting ? null : opened)
                      if (commenting.commenting) stopComments()
                    }}
                  />
                ) : null}
                {commenting.enabled ? (
                  <CommentButton
                    active={commenting.commenting}
                    open={commenting.open}
                    onToggle={toggleComments}
                  />
                ) : null}
              </>
            }
            {...(commenting.enabled
              ? {
                  pins: commenting.pins,
                  activePin: commenting.active,
                  draft: draft?.where === "focus" ? draft : null,
                  onEscape: () => {
                    if (draft) cancelDraft()
                    else if (commenting.commenting) setCommenting(false)
                    else return false
                    return true
                  },
                  onPick: (id: string, pick: CommentPick) => commenting.pick(id, pick, "focus"),
                  onOpenPin: (id: string) => {
                    commenting.setActive(id)
                    commenting.setPanel(true)
                  },
                  onSubmitDraft: commenting.submitDraft,
                  onCancelDraft: cancelDraft,
                }
              : {})}
          />
        ) : null}
      </div>
      {commenting.enabled && commenting.panel ? (
        <CommentsPanel
          comments={commenting.comments}
          threads={commenting.threads}
          filter={commenting.filter}
          active={commenting.active}
          where={(thread) => <ThreadWhere place={commenting.placeOf(thread)} />}
          emptyHint={<CanvasCommentsHint />}
          nameOf={commenting.nameOf}
          onFilter={commenting.setFilter}
          onActivate={showThread}
          onLeave={commenting.leave}
          onSend={commenting.send}
          onClose={stopComments}
        />
      ) : null}
    </div>
  )
}

/**
 * Keep this size: a board resized as its handles on the canvas resize it, while the canvas is
 * edited. Outside editing, for whoever may change the canvas, it starts editing and resizes the
 * board once editing is on, as if they had resized it there: the header's Undo takes it back.
 * Null for whoever may not change the canvas.
 */
function useResizeBoard(items: CanvasItemEditing | null): ((id: string, box: Box) => void) | null {
  const start = useStartEditing()
  const [waiting, setWaiting] = useState<{ readonly id: string; readonly box: Box } | null>(null)

  useEffect(() => {
    if (!waiting || !items) return
    items.resize(waiting.id, waiting.box)
    setWaiting(null)
  }, [waiting, items])

  if (items) return items.resize
  if (!start) return null
  return (id, box) => {
    setWaiting({ id, box })
    start()
  }
}

/** Where the comments' panel docks beside the canvas instead of covering its foot: SidePanel's. */
const PANEL_BESIDE_WIDTH = 768

/** The hand pans wherever it is pressed: nothing is selected or moved. */
const HAND = {
  nodesDraggable: false,
  nodesConnectable: false,
  elementsSelectable: false,
  onClick: undefined,
}

/** How often the canvas looks at which board's page has the focus, while one has. */
const PAGE_FOCUS_MS = 200

/** What a press selects on a canvas that is read: a board, or a section by its heading. */
const SELECTED_AS_READ = ".react-flow__node-board, .react-flow__node-section"

/** Whether the reader points with a finger: a touch screen's drag, which is how it pans. */
function underAFinger(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches
}

/** What belongs to the comments: their panel, their pins, and a board's element tools. */
const COMMENTS = "[data-comments-panel], [data-comment-pin], [data-board-tools]"

/**
 * Sets on the board as it zooms how much names grow, {@link NAME_SCALE}, so names, headings, and
 * labels keep their size on screen, and whether it is far, so tiles stop breathing: no item draws
 * again for a frame of a zoom.
 */
function useNameScaleVariable(root: RefObject<HTMLDivElement | null>): void {
  const store = useStoreApi()

  useEffect(() => {
    let last = ""
    const update = () => {
      const element = root.current
      const marks = zoomMarks(store.getState().transform[2])
      const key = `${marks.nameScale} ${marks.far}`
      if (!element || key === last) return

      last = key
      element.style.setProperty(NAME_SCALE, marks.nameScale)
      element.toggleAttribute("data-far", marks.far)
    }

    update()
    return store.subscribe(update)
  }, [store, root])
}

/**
 * The canvas's zoom as `--sixb-zoom` on its root, while comments are placed: what outlines the
 * board a click would comment on keeps its width on screen. Only this redraws as the view zooms.
 */
function ZoomVariable({ root }: { readonly root: RefObject<HTMLDivElement | null> }) {
  const zoom = useStore((state) => state.transform[2])
  useEffect(() => {
    root.current?.style.setProperty("--sixb-zoom", String(zoom))
  }, [root, zoom])
  return null
}
