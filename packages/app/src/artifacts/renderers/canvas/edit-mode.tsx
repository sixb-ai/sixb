import type { Canvas, CanvasItem, CanvasShape } from "@sixb/core/artifacts"
import {
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  ConnectionMode,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  useStoreApi,
} from "@xyflow/react"
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { LiveCanvas } from "../../live/canvas"
import { useArtifactMessages } from "../../messages"
import {
  addItem,
  type CanvasChange,
  connectItems,
  duplicateItems,
  type ItemStyle,
  moveItems,
  type NewItem,
  removeItems,
  resizeItem,
  setItemText,
  styleItems,
} from "./draft"
import type { CanvasItemEditing } from "./editing"
import { canvasGraph } from "./layout"
import { SelectionBar } from "./toolbar"

/** What the board edits through: each change one step for undo. */
export interface CanvasEditor {
  readonly apply: (change: CanvasChange) => void
  readonly undo: () => void
  readonly redo: () => void
  /**
   * Edits everyone sees as they are made: a drag moves its items for the others while it goes,
   * and is one undo step from its start to its end, however long it pauses.
   */
  readonly live?: {
    readonly startDrag: () => void
    readonly endDrag: () => void
    /** Ends the undo step being made: a board's edit is one step of its own. */
    readonly stopCapturing: () => void
    /** Tells the others what is selected. */
    readonly select: (ids: readonly string[]) => void
    /** Edits what a board's page shows, as one step of the same undo. */
    readonly editBoard: LiveCanvas["editBoard"]
  }
}

/** How often a drag tells the others where its items are, at most. */
const DRAG_SHARE_MS = 50

/** The grid items snap to as they move and resize. */
const GRID = 8
/** What an item added from the toolbar first measures, to place it in the middle of the view. */
const NEW_SIZES: Readonly<Record<NewItem, readonly [number, number]>> = {
  note: [240, 112],
  text: [200, 40],
  shape: [200, 120],
  section: [640, 400],
}

/**
 * The board while it is read, or edited: its nodes and arrows, and, editing, what React Flow
 * needs to select, drag, resize, and connect them, the items' editing, adding one in the middle of
 * the view, the bar that styles what is selected, and the keys. What is selected is so whether the
 * canvas is read or edited: `initial` as it opens, kept as editing starts and ends.
 * A drag, a resize, a connection, and each key are one change; what is selected stays selected as
 * the canvas changes under it.
 */
export function useBoardEditing(
  canvas: Canvas,
  edit: CanvasEditor | undefined,
  onOpenBoard: ((id: string) => void) | undefined,
  initial?: string
) {
  const messages = useArtifactMessages().canvas.toolbar
  const store = useStoreApi()
  const graph = useMemo(() => canvasGraph(canvas), [canvas])
  const read = useReadGraph(graph, store)
  const editing = !!edit
  const [nodes, setNodes] = useState<Node[]>(graph.nodes)
  const [edges, setEdges] = useState<Edge[]>(graph.edges)
  // Which of the graph's nodes and edges each one drawn now was made from: one whose item did
  // not change is kept as it is, so React Flow draws again only the items that changed.
  const [madeFrom] = useState(() => new WeakMap<object, object>())
  const [selection, setSelection] = useState<ReadonlySet<string>>(
    () => new Set(initial === undefined ? [] : [initial])
  )
  const selected = useRef(selection)
  const [typing, setTyping] = useState<string | null>(null)
  const root = useRef<HTMLDivElement | null>(null)

  // Editing, drawn from the canvas as it changes, what was selected still selected, what React
  // Flow measured kept, and an item being dragged where the drag has it. Brought up to date as
  // the board draws, not in an effect after it, so a change of the canvas is one commit. Read, the
  // graph is drawn as it is, and nothing is kept.
  const [drawnFrom, setDrawnFrom] = useState<{
    readonly graph: typeof graph | null
    readonly editing: boolean
  }>({ graph: null, editing: false })
  if (drawnFrom.graph !== graph || drawnFrom.editing !== editing) {
    if (editing || drawnFrom.editing) setDrawnFrom({ graph, editing })
    if (editing) {
      const chosen = selected.current
      setNodes((current) => {
        const drawn = new Map(current.map((node) => [node.id, node]))
        const next = graph.nodes.map((node) => {
          const was = drawn.get(node.id)
          const choose = node.type !== "point"
          const isSelected = choose && chosen.has(node.id)
          const same =
            was && madeFrom.get(was) === node && !!was.selected === isSelected && !was.dragging
          if (same) return was

          const next: Node = {
            ...node,
            ...(choose ? { ...PRESSED_AS_THE_BOARD_SAYS, selected: isSelected } : {}),
            ...(was?.measured ? { measured: was.measured } : {}),
            ...(was?.dragging ? { position: was.position, dragging: true } : {}),
          }
          madeFrom.set(next, node)
          return next
        })
        return sameItems(current, next) ? current : next
      })
      setEdges((current) => {
        const drawn = new Map(current.map((edge) => [edge.id, edge]))
        const next = graph.edges.map((edge) => {
          const was = drawn.get(edge.id)
          const isSelected = chosen.has(edge.id)
          const same = was && madeFrom.get(was) === edge && !!was.selected === isSelected
          if (same) return was

          // An arrow leaves it to the board as well.
          const next: Edge = { ...edge, selectable: undefined, selected: isSelected }
          madeFrom.set(next, edge)
          return next
        })
        return sameItems(current, next) ? current : next
      })
    }
  }
  useEffect(() => {
    if (!editing) setTyping(null)
  }, [editing])

  /** Selects these items, in the nodes and arrows drawn now and in those drawn next. */
  const select = useCallback((ids: Iterable<string>) => {
    const chosen = new Set(ids)
    selected.current = chosen
    setSelection(chosen)
    setNodes((current) => current.map((node) => ({ ...node, selected: chosen.has(node.id) })))
    setEdges((current) => current.map((edge) => ({ ...edge, selected: chosen.has(edge.id) })))
  }, [])

  /** What a press or a box selected, by the select changes React Flow reports. */
  const chose = (changes: readonly (NodeChange | EdgeChange)[]) => {
    const next = new Set(selected.current)
    for (const change of changes) {
      if (change.type !== "select") continue
      if (change.selected) next.add(change.id)
      else next.delete(change.id)
    }
    selected.current = next
    setSelection(next)
  }

  const focusBoard = useCallback(() => root.current?.focus({ preventScroll: true }), [])

  // The others see what this reader selects.
  const share = edit?.live?.select
  useEffect(() => {
    share?.([...selection])
  }, [share, selection])
  useEffect(() => () => share?.([]), [share])

  // A drag tells the others where its items are as it goes, a few times a second at most.
  const dragShared = useRef(0)

  const items: CanvasItemEditing | null = useMemo(
    () =>
      edit
        ? {
            typing,
            startTyping: setTyping,
            commitText: (id, text) => {
              edit.apply(setItemText(id, text))
              setTyping(null)
              focusBoard()
            },
            resize: (id, box) => edit.apply(resizeItem(id, box)),
          }
        : null,
    [edit, typing, focusBoard]
  )

  if (!edit) {
    return {
      nodes: read.nodes,
      edges: read.edges,
      editing: false as const,
      root,
      selection,
      select,
    }
  }

  const chosenItems = canvas.items.filter((item) => selection.has(item.id))

  const add = (kind: NewItem, shape?: CanvasShape) => {
    const { width, height, transform } = store.getState()
    const [x, y, zoom] = transform
    const [w, h] = NEW_SIZES[kind]
    const snap = (value: number) => Math.round(value / GRID) * GRID
    const at = {
      x: snap((width / 2 - x) / zoom - w / 2),
      y: snap((height / 2 - y) / zoom - h / 2),
    }
    const text = kind === "text" ? messages.newText : kind === "section" ? messages.newSection : ""
    const added = addItem(kind, at, text)
    const id = added.id
    edit.apply((current) => {
      const next = added.change(current)
      return shape && shape !== "rect" ? styleItems(new Set([id]), { shape })(next) : next
    })
    select([id])
    // A note, a text, or a section is typed into as it appears; a shape waits for its words.
    if (kind !== "shape") setTyping(id)
  }

  const remove = () => {
    if (selection.size === 0) return
    edit.apply(removeItems(selection))
    select([])
  }

  const duplicate = () => {
    if (selection.size === 0) return
    const copies = duplicateItems(selection)
    const ids = copies.copies(canvas)
    edit.apply(copies.change)
    select(ids)
  }

  const nudge = (dx: number, dy: number) => {
    const positions = new Map(
      chosenItems.flatMap((item) =>
        item.type === "arrow" ? [] : [[item.id, { x: item.x + dx, y: item.y + dy }] as const]
      )
    )
    if (positions.size > 0) edit.apply(moveItems(positions))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (target.closest("input, textarea, select, [contenteditable], [role=dialog], [role=menu]")) {
      return
    }
    const command = event.metaKey || event.ctrlKey
    const key = event.key.toLowerCase()
    const handled = (() => {
      if (command && (key === "z" || key === "y")) {
        if (key === "y" || event.shiftKey) edit.redo()
        else edit.undo()
        return true
      }
      if (command && key === "d") {
        duplicate()
        return true
      }
      if (command && key === "a") {
        select(canvas.items.map((item) => item.id))
        return true
      }
      if (command) return false
      if (event.key === "Delete" || event.key === "Backspace") {
        remove()
        return true
      }
      if (event.key === "Escape") {
        select([])
        return true
      }
      const only = chosenItems.length === 1 ? (chosenItems[0] as CanvasItem) : undefined
      if (event.key === "Enter" && only) {
        if (only.type === "board") onOpenBoard?.(only.id)
        else if (only.type !== "embed" && only.type !== "arrow") setTyping(only.id)
        return true
      }
      // The arrows nudge what is selected a pixel; with Shift, a step of the grid.
      const step = event.shiftKey ? GRID : 1
      const moves: Record<string, readonly [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      }
      const move = moves[event.key]
      if (move && chosenItems.length > 0) {
        nudge(move[0], move[1])
        return true
      }
      return false
    })()
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const toolbar: ReactNode = (
    <SelectionBar
      selection={chosenItems}
      onStyle={(style: ItemStyle) => edit.apply(styleItems(selection, style))}
      onDuplicate={duplicate}
      onDelete={remove}
    />
  )

  return {
    nodes,
    edges,
    editing: true as const,
    root,
    selection,
    select,
    items,
    add,
    toolbar,
    onKeyDown,
    flow: {
      // A press, Shift, or a box selects as React Flow reports it; what the board selects itself,
      // as an item is added or copied, it sets through `select`.
      onNodesChange: (changes: NodeChange[]) => {
        setNodes((current) => applyNodeChanges(changes, current))
        if (changes.some((change) => change.type === "select")) chose(changes)
      },
      onEdgesChange: (changes: EdgeChange[]) => {
        setEdges((current) => applyEdgeChanges(changes, current))
        if (changes.some((change) => change.type === "select")) chose(changes)
      },
      onNodeDragStart: () => edit.live?.startDrag(),
      onNodeDrag: (_: unknown, __: Node, dragged: Node[]) => {
        if (!edit.live) return
        const now = performance.now()
        if (now - dragShared.current < DRAG_SHARE_MS) return
        dragShared.current = now
        edit.apply(moveItems(new Map(dragged.map((node) => [node.id, node.position] as const))))
      },
      onNodeDragStop: (_: unknown, __: Node, dragged: Node[]) => {
        edit.apply(moveItems(new Map(dragged.map((node) => [node.id, node.position] as const))))
        edit.live?.endDrag()
      },
      onConnect: (connection: Connection) =>
        edit.apply(connectItems(connection.source, connection.target)),
      onNodeDoubleClick: (_: unknown, node: Node) => {
        if (node.type === "board") onOpenBoard?.(node.id)
        else if (node.type !== "embed" && node.type !== "point") setTyping(node.id)
      },
      nodesDraggable: true,
      nodesConnectable: true,
      elementsSelectable: true,
      connectionMode: ConnectionMode.Loose,
      snapToGrid: true,
      snapGrid: [GRID, GRID] as [number, number],
      deleteKeyCode: null,
      multiSelectionKeyCode: ["Meta", "Control", "Shift"],
      connectionLineStyle: {
        stroke: "color-mix(in oklab, var(--primary) 70%, transparent)",
        strokeWidth: 2,
      },
    },
  }
}

/**
 * An item of a canvas being edited says nothing of whether a press selects or moves it: the board
 * does, for all of them at once, so the hand, Space held, or a comment being placed takes the
 * press from every item. React Flow lets an item's own word win over the board's.
 */
const PRESSED_AS_THE_BOARD_SAYS = { draggable: undefined, selectable: undefined }

/** Whether two lists hold the same items, in the same order. */
function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * The graph as a read board hands it to React Flow. Its lists stay the ones given before while
 * they hold the same items: React Flow takes a list in again, and works out every arrow's ends,
 * whenever it is a new one. A node made again, as for an item someone moved, keeps the size React
 * Flow measured while its own stays the same: without it, React Flow measures it again, in a
 * commit of its own that redraws every arrow.
 */
function useReadGraph(
  graph: { readonly nodes: Node[]; readonly edges: Edge[] },
  store: ReturnType<typeof useStoreApi>
): { readonly nodes: Node[]; readonly edges: Edge[] } {
  // Caches of what the graph draws as: one kept from a render that was thrown away is as good.
  const [measuredFrom] = useState(() => new WeakMap<Node, Node>())
  const last = useRef<{ readonly nodes: Node[]; readonly edges: Edge[] } | null>(null)

  const { nodeLookup } = store.getState()
  const measured = graph.nodes.map((node) => {
    const kept = measuredFrom.get(node)
    if (kept) return kept

    const drawn = nodeLookup.get(node.id)
    const same =
      drawn?.measured.width !== undefined &&
      drawn.measured.height !== undefined &&
      drawn.internals.userNode.width === node.width &&
      drawn.internals.userNode.height === node.height
    const next = same ? { ...node, measured: { ...drawn.measured } } : node
    measuredFrom.set(node, next)
    return next
  })

  const nodes =
    last.current && sameItems(last.current.nodes, measured) ? last.current.nodes : measured
  const edges =
    last.current && sameItems(last.current.edges, graph.edges) ? last.current.edges : graph.edges
  if (nodes !== last.current?.nodes || edges !== last.current?.edges)
    last.current = { nodes, edges }
  return last.current
}
