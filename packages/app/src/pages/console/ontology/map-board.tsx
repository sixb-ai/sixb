import { cn } from "@sixb/ui/lib/utils"
import { ChevronDown } from "lucide-react"
import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { objectTypesMapHref } from "../../routes"
import { humanize, SkeletonText, useNumbers } from "../../section-ui"
import { noWires, type Point, wireArrow, wirePath, type Wires } from "./lib/map-wires"
import {
  arrangeAreas,
  type MapArea,
  type MapNeighbour,
  mapNeighbours,
  type MapNode,
  type MapType,
  mapTypeName,
  type OntologyMap,
} from "./lib/ontology-map"
import { useMapMessages } from "./map-messages"

// A column holds a name and a count; the gap between two holds the lines.
const COLUMN_WIDTH = 246
const COLUMN_GAP = 44
const MOST_COLUMNS = 4

export interface MapBoardProps {
  readonly types: readonly MapType[]
  readonly map: OntologyMap
  readonly counts: ReadonlyMap<string, number>
  /** The types a search found, or `null` without one. */
  readonly found: ReadonlySet<string> | null
  /** The type under the pointer or the keyboard's focus, whose links show. */
  readonly active: string | null
  readonly onActive: (id: string | null) => void
}

/**
 * Every object type at once, in an area for each folder and under the type it belongs to. Pointing at
 * a type draws its links, and nothing else does.
 */
export function MapBoard({ types, map, counts, found, active, onActive }: MapBoardProps) {
  const content = useRef<HTMLDivElement>(null)
  const columnCount = Math.min(useColumnCount(content), Math.max(1, map.areas.length))
  const columns = useMemo(() => arrangeAreas(map, types, columnCount), [map, types, columnCount])
  const names = useMemo(() => new Map(types.map((type) => [type.id, mapTypeName(type)])), [types])
  const near = useMemo(() => mapNeighbours(map, names, active ?? ""), [map, names, active])
  const wires = useWires(content, active, near, columns)

  useEffect(() => () => onActive(null), [onActive])

  const row = (node: MapNode, look: RowLook, depth = 0) => {
    const neighbour = near.get(node.id)
    const shown = found?.has(node.id) || neighbour !== undefined
    return (
      <TypeRow
        id={node.id}
        label={node.label}
        name={names.get(node.id) ?? node.label}
        look={look}
        depth={depth}
        state={
          active === node.id
            ? "active"
            : active !== null
              ? neighbour
                ? "near"
                : "dim"
              : found
                ? shown
                  ? "near"
                  : "dim"
                : "rest"
        }
        count={counts.get(node.id)}
        linkName={neighbour?.names[0]}
        moreLinks={Math.max(0, (neighbour?.names.length ?? 0) - 1)}
        onActive={onActive}
      />
    )
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto px-4 pt-1 pb-10 md:px-6 md:pt-2">
      <div ref={content} className="relative">
        <svg
          key={active}
          aria-hidden
          className="pointer-events-none absolute inset-0 size-full animate-in overflow-visible fade-in duration-150 max-md:hidden motion-reduce:animate-none"
        >
          <WirePaths wires={wires} />
        </svg>
        <div
          className="relative grid items-start"
          style={{
            gridTemplateColumns: `repeat(${columnCount}, minmax(0, ${columnCount === 1 ? "36rem" : "26rem"}))`,
            columnGap: COLUMN_GAP,
          }}
        >
          {columns.map((areas, index) => (
            <div key={index} data-column={index} className="min-w-0">
              {areas.map((area) => (
                <AreaCard
                  key={area.folder}
                  area={area}
                  // A project without folders has one area, and nothing to tell it from.
                  named={map.areas.length > 1}
                  dim={active !== null || found !== null}
                  found={found}
                  row={row}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/** The lines and arrows of a map, drawn in the positioned box they were measured in. */
export function WirePaths({ wires }: { readonly wires: Wires }) {
  return (
    <>
      <path
        d={wires.lines}
        fill="none"
        strokeWidth={1.5}
        strokeLinecap="round"
        className="stroke-blue-500/50 dark:stroke-blue-400/45"
      />
      <path d={wires.arrows} className="fill-blue-600 dark:fill-blue-400" />
    </>
  )
}

type RowLook = "root" | "child" | "alone"
type DrawRow = (node: MapNode, look: RowLook, depth?: number) => ReactNode

export const areaClass =
  "rounded-[14px] border border-border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.03)]"

function AreaCard({
  area,
  named,
  dim,
  found,
  row,
}: {
  readonly area: MapArea
  readonly named: boolean
  readonly dim: boolean
  readonly found: ReadonlySet<string> | null
  readonly row: DrawRow
}) {
  const messages = useMapMessages()
  // An area of one type is that type: a name above it would say the same twice.
  const only = area.alone.length === 0 && area.roots.length === 1 && !area.roots[0]?.children.length
  const titled = named && !only
  const matches =
    found === null || [...area.roots, ...area.alone].some((node) => holdsAny(node, found))

  return (
    <section
      data-area=""
      className={cn(
        areaClass,
        "mb-3.5 p-1.5",
        titled && "pt-2.5 pb-2",
        // A phone shows one column, where a match could be screens away.
        !matches && "max-md:hidden"
      )}
    >
      {titled ? (
        <h2
          className={cn(
            "px-2.5 pb-1 text-xs leading-[18px] font-medium text-muted-foreground transition-opacity max-md:text-[0.8125rem]",
            dim && "opacity-30"
          )}
        >
          {area.folder ? humanize(area.folder) : messages.noFolder}
        </h2>
      ) : null}
      <ul>
        {area.roots.map((node) => (
          <TypeTree key={node.id} node={node} depth={0} found={found} row={row} />
        ))}
      </ul>
      {area.alone.length > 0 ? (
        <ul
          className={cn(
            "mx-2.5 mt-1.5 mb-0.5 flex flex-wrap gap-x-3.5",
            area.roots.length > 0 && "border-t border-border/60 pt-1.5"
          )}
        >
          {area.alone.map((node) => (
            <li key={node.id} className="max-w-full">
              {row(node, "alone")}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

/** A type over the types that belong to it, which fold under it on a phone. */
function TypeTree({
  node,
  depth,
  found,
  row,
}: {
  readonly node: MapNode
  readonly depth: number
  readonly found: ReadonlySet<string> | null
  readonly row: DrawRow
}) {
  const messages = useMapMessages()
  const [unfolded, setUnfolded] = useState(false)
  const size = countBelow(node)
  const open = unfolded || (found !== null && node.children.some((child) => holdsAny(child, found)))

  return (
    <li>
      <div className="flex items-center">
        {row(node, depth === 0 ? "root" : "child", depth)}
        {size > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? messages.fold(node.label) : messages.unfold(node.label)}
            onClick={() => setUnfolded(!open)}
            className="flex h-[42px] w-13 shrink-0 items-center justify-center gap-0.5 rounded-lg text-[0.8125rem] text-muted-foreground tabular-nums md:hidden"
          >
            {size}
            <ChevronDown className={cn("size-4 transition-transform", !open && "-rotate-90")} />
          </button>
        ) : (
          <span aria-hidden className="w-13 shrink-0 md:hidden" />
        )}
      </div>
      {size > 0 ? (
        <ul
          className={cn(
            "relative before:absolute before:top-px before:bottom-[7px] before:left-(--guide) before:w-px before:bg-border",
            !open && "max-md:hidden"
          )}
          style={{ "--guide": `${14 + depth * 16}px` } as React.CSSProperties}
        >
          {node.children.map((child) => (
            <TypeTree key={child.id} node={child} depth={depth + 1} found={found} row={row} />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

function countBelow(node: MapNode): number {
  return node.children.reduce((count, child) => count + 1 + countBelow(child), 0)
}

/** Whether this type or one below it is among `ids`. */
function holdsAny(node: MapNode, ids: ReadonlySet<string>): boolean {
  return ids.has(node.id) || node.children.some((child) => holdsAny(child, ids))
}

interface TypeRowProps {
  readonly id: string
  readonly label: string
  /** The whole name, where the label leaves out what the rows above it say. */
  readonly name: string
  readonly look: RowLook
  readonly depth: number
  readonly state: "rest" | "active" | "near" | "dim"
  readonly count: number | undefined
  /** What a link with the active type is called, in place of the count. */
  readonly linkName: string | undefined
  readonly moreLinks: number
  readonly onActive: (id: string | null) => void
}

// Memoized because pointing at a type changes a few rows of what may be hundreds.
const TypeRow = memo(function TypeRow({
  id,
  label,
  name,
  look,
  depth,
  state,
  count,
  linkName,
  moreLinks,
  onActive,
}: TypeRowProps) {
  const numbers = useNumbers()
  const alone = look === "alone"

  return (
    <Link
      to={objectTypesMapHref(id)}
      data-type={id}
      aria-label={name}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") onActive(id)
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") onActive(null)
      }}
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) onActive(id)
      }}
      onBlur={() => onActive(null)}
      style={alone ? undefined : { paddingLeft: 10 + depth * 16 }}
      className={cn(
        "relative z-1 flex min-w-0 items-center justify-between gap-2.5 outline-none transition-[opacity,background-color] duration-150",
        alone
          ? "h-[22px] rounded-[5px] text-xs text-muted-foreground max-md:h-[34px] max-md:text-sm"
          : "h-[27px] flex-1 rounded-[7px] pr-2.5 text-[0.8125rem] max-md:h-[42px] max-md:text-base",
        state === "dim" && "opacity-30",
        // Solid, over the rules that run down the tree.
        state === "near" &&
          "bg-[color-mix(in_oklab,var(--color-blue-500)_10%,var(--card))] dark:bg-[color-mix(in_oklab,var(--color-blue-400)_16%,var(--card))]",
        state === "active" && "bg-foreground text-background",
        alone && (state === "near" || state === "active") && "-mx-2 px-2"
      )}
    >
      <span
        className={cn(
          "truncate",
          look === "root" && "font-semibold tracking-[-0.008em]",
          look !== "root" && state === "near" && "font-medium text-foreground"
        )}
      >
        {label}
      </span>
      {alone ? null : linkName ? (
        <span className="min-w-0 truncate text-right text-xs text-blue-600 dark:text-blue-400">
          {moreLinks > 0 ? `${linkName} +${moreLinks}` : linkName}
        </span>
      ) : count === undefined ? null : (
        <span
          className={cn(
            "shrink-0 text-xs tabular-nums max-md:text-sm",
            state === "active" ? "text-background/65" : "text-muted-foreground/80"
          )}
        >
          {numbers.count(count)}
        </span>
      )}
    </Link>
  )
})

/** The board while the types load: a few areas of the shape that follows. */
export function MapBoardSkeleton() {
  const columns = [[9], [5, 6], [7, 3], [10]]
  return (
    <div aria-hidden className="min-h-0 flex-1 overflow-hidden px-4 pt-1 md:px-6 md:pt-2">
      <div className="grid gap-x-11 md:grid-cols-2 xl:grid-cols-4">
        {columns.map((areas, column) => (
          <div
            key={column}
            className={cn(column > 0 && "max-md:hidden", column > 1 && "max-xl:hidden")}
          >
            {areas.map((rows, area) => (
              <div key={area} className={cn(areaClass, "mb-3.5 px-4 pt-2.5 pb-3")}>
                <div className="text-xs leading-[22px]">
                  <SkeletonText className="h-2 w-14" />
                </div>
                {Array.from({ length: rows }, (_, row) => (
                  <div
                    key={row}
                    className="flex h-[27px] items-center text-[0.8125rem] max-md:h-[42px]"
                    style={{ paddingLeft: row === 0 ? 0 : 16 }}
                  >
                    <SkeletonText
                      className={cn("bg-muted/70", ["w-28", "w-20", "w-36"][row % 3])}
                    />
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

/** As many columns as fit, one until the board has a width. */
function useColumnCount(ref: React.RefObject<HTMLElement | null>): number {
  const [count, setCount] = useState(1)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => {
      const fit = Math.floor((element.clientWidth + COLUMN_GAP) / (COLUMN_WIDTH + COLUMN_GAP))
      setCount(Math.max(1, Math.min(MOST_COLUMNS, fit)))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])

  return count
}

interface Box {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/** Lines from the active type to each it links with, measured from where the rows are. */
function useWires(
  ref: React.RefObject<HTMLElement | null>,
  active: string | null,
  near: ReadonlyMap<string, MapNeighbour>,
  columns: readonly unknown[]
): Wires {
  const [wires, setWires] = useState(noWires)

  // biome-ignore lint/correctness/useExhaustiveDependencies: new columns move the rows.
  useLayoutEffect(() => {
    const content = ref.current
    setWires(content && active !== null ? measureWires(content, active, near) : noWires)
  }, [ref, active, near, columns])

  return wires
}

/**
 * Lines run in the gaps between columns: one down the side of the active type's column, with a branch
 * to each type. A line to a column further away crosses the ones between them where two of their
 * areas meet, never behind one.
 */
function measureWires(
  content: HTMLElement,
  active: string,
  near: ReadonlyMap<string, MapNeighbour>
): Wires {
  const origin = content.getBoundingClientRect()
  const boxOf = (element: Element): Box => {
    const box = element.getBoundingClientRect()
    return {
      left: box.left - origin.left,
      right: box.right - origin.left,
      top: box.top - origin.top,
      bottom: box.bottom - origin.top,
    }
  }
  const columns = [...content.querySelectorAll("[data-column]")]
  const placeOf = (row: Element) => {
    const area = row.closest("[data-area]")
    const box = boxOf(row)
    const { left, right } = area ? boxOf(area) : box
    return {
      left,
      right,
      y: Math.round((box.top + box.bottom) / 2) + 0.5,
      column: columns.findIndex((column) => column.contains(row)),
    }
  }

  const rows = new Map(
    [...content.querySelectorAll<HTMLElement>("[data-type]")].map((row) => [row.dataset.type, row])
  )
  const row = rows.get(active)
  if (!row) return noWires
  const from = placeOf(row)
  const others = [...near].flatMap(([id, link]) => {
    const other = rows.get(id)
    return other ? [{ link, at: placeOf(other) }] : []
  })

  // Types in the same column are reached on the side most of the others are on.
  const lean = others.reduce((sum, { at }) => sum + Math.sign(at.column - from.column), 0)
  const ownSideRight = from.column === 0 || (lean >= 0 && from.column < columns.length - 1)
  const half = COLUMN_GAP / 2

  let lines = ""
  let arrows = ""
  const arrived = { left: false, right: false }
  for (const { link, at } of others) {
    const same = at.column === from.column
    const right = same ? ownSideRight : at.column > from.column
    const step = right ? half : -half
    const end = same ? (right ? at.right : at.left) : right ? at.left : at.right
    const points: Point[] = [[right ? from.right : from.left, from.y]]

    let [x, y] = points[0] as Point
    if (!same) {
      const direction = right ? 1 : -1
      for (let index = from.column + direction; index !== at.column; index += direction) {
        const areas = [...(columns[index]?.querySelectorAll("[data-area]") ?? [])].map(boxOf)
        const first = areas[0]
        if (!first) continue
        const crossing = crossingNear(areas, y, at.y)
        points.push([x + step, y], [x + step, crossing])
        x = right ? first.right : first.left
        y = crossing
        points.push([x, y])
      }
    }
    lines += wirePath([...points, [x + step, y], [x + step, at.y], [end, at.y]])

    if (link.out) arrows += wireArrow([end, at.y], right === same ? "left" : "right")
    if (link.in) arrived[right ? "right" : "left"] = true
  }
  if (arrived.right) arrows += wireArrow([from.right, from.y], "left")
  if (arrived.left) arrows += wireArrow([from.left, from.y], "right")
  return { lines, arrows }
}

/** The height between two areas, or below the last, that takes the least way from `from` to `to`. */
function crossingNear(areas: readonly Box[], from: number, to: number): number {
  const gaps = areas.map((area, index) => {
    const next = areas[index + 1]
    return Math.round(next ? (area.bottom + next.top) / 2 : area.bottom + 7) + 0.5
  })
  const detour = (gap: number) => Math.abs(gap - from) + Math.abs(gap - to)
  return gaps.reduce((best, gap) => (detour(gap) < detour(best) ? gap : best))
}
