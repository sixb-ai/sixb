import type { ListObjectTypesResponse } from "@sixb/client"
import { Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { ChevronLeft } from "lucide-react"
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { objectsOfTypeHref, objectTypeHref, objectTypesMapHref } from "../../routes"
import { humanize, useNumbers } from "../../section-ui"
import { ObjectTypeSource } from "../data/source-strip"
import { noWires, type Point, wireArrow, wirePath, type Wires } from "./lib/map-wires"
import {
  mapFolder,
  mapPhrase,
  type MapSide,
  mapSide,
  mapTypeName,
  type OntologyMap,
} from "./lib/ontology-map"
import { areaClass, WirePaths } from "./map-board"
import { useMapMessages } from "./map-messages"

type ObjectType = ListObjectTypesResponse[number]

const PROPERTIES_SHOWN = 7
const ACTIONS_SHOWN = 5

/** The Map on one type: what links to it, what it links to, and what it holds. */
export function MapTypeView({
  type,
  types,
  map,
  count,
}: {
  readonly type: ObjectType
  readonly types: readonly ObjectType[]
  readonly map: OntologyMap
  readonly count: number | undefined
}) {
  const messages = useMapMessages()
  const numbers = useNumbers()
  const content = useRef<HTMLDivElement>(null)
  const incoming = useMemo(() => mapSide(map, types, type.id, "in"), [map, types, type.id])
  const outgoing = useMemo(() => mapSide(map, types, type.id, "out"), [map, types, type.id])
  const wires = useSideWires(content, incoming, outgoing)
  const folder = mapFolder(type)
  const figures = [
    [messages.figures.objects, count],
    [messages.figures.properties, type.properties.length],
    [messages.figures.actions, type.actions.length],
  ] as const

  // Sized by its own box, not the window's: beside the links there is room for the panel or there
  // is not, whatever the sidebar takes. The heights keep a short side by the type, in view, when
  // the other runs past the screen.
  const sideClass =
    "relative flex min-w-0 flex-col gap-2 @min-[44rem]:min-h-[min(100%,100cqh)] @min-[44rem]:justify-center"

  return (
    <div className="[container-type:size] min-h-0 flex-1">
      <div className="flex h-full flex-col overflow-y-auto @min-[66rem]:grid @min-[66rem]:grid-cols-[minmax(0,1fr)_23.25rem] @min-[66rem]:overflow-hidden">
        <div className="@min-[66rem]:min-h-0 @min-[66rem]:overflow-y-auto">
          <div
            ref={content}
            className="relative mx-auto flex max-w-[60rem] flex-col gap-6 px-4 pt-1 pb-8 @min-[44rem]:grid @min-[44rem]:grid-cols-[minmax(0,16.25rem)_11.5rem_minmax(0,16.25rem)] @min-[44rem]:items-start @min-[44rem]:justify-between @min-[44rem]:gap-x-10 @min-[44rem]:px-7 @min-[44rem]:py-6 @min-[66rem]:min-h-full"
          >
            <svg
              key={type.id}
              aria-hidden
              className="pointer-events-none absolute inset-0 hidden size-full animate-in overflow-visible fade-in duration-150 motion-reduce:animate-none @min-[44rem]:block"
            >
              <WirePaths wires={wires} />
            </svg>

            <div className={cn(sideClass, "order-3 @min-[44rem]:order-none")}>
              <Side title={messages.linksHere} side="in" areas={incoming} types={types} />
            </div>
            <div className={cn(sideClass, "order-1 @min-[44rem]:order-none")}>
              <div
                data-center=""
                className="relative rounded-2xl @min-[44rem]:bg-card @min-[44rem]:p-[18px] @min-[44rem]:shadow-[0_0_0_1.5px_var(--foreground),0_12px_32px_-12px_rgb(0_0_0/0.18)]"
              >
                <Link
                  to={objectTypesMapHref()}
                  className="-ml-1 mb-2 flex w-fit items-center gap-0.5 rounded-md py-1 pr-1 text-sm text-muted-foreground md:hidden"
                >
                  <ChevronLeft className="size-4" />
                  {messages.title}
                </Link>
                {folder ? (
                  <p className="text-xs leading-5 text-muted-foreground max-md:text-sm">
                    {humanize(folder)}
                  </p>
                ) : null}
                <h2 className="text-[1.0625rem] leading-6 font-semibold tracking-[-0.015em] break-words max-md:text-[1.375rem] max-md:leading-7">
                  {mapTypeName(type)}
                </h2>
                <dl className="mt-3 flex gap-8 text-xs @min-[44rem]:block @min-[44rem]:space-y-0.5">
                  {figures.map(([label, value]) => (
                    <div key={label} className="@min-[44rem]:flex @min-[44rem]:justify-between">
                      <dt className="leading-5 text-muted-foreground max-md:text-[0.8125rem]">
                        {label}
                      </dt>
                      <dd className="leading-5 tabular-nums max-md:text-[0.9375rem] max-md:font-medium">
                        {numbers.count(value)}
                      </dd>
                    </div>
                  ))}
                </dl>
                {incoming.length + outgoing.length === 0 ? (
                  <p className="mt-3 text-xs text-muted-foreground max-md:text-sm">
                    {messages.noLinks}
                  </p>
                ) : null}
              </div>
            </div>
            <div className={cn(sideClass, "order-2 @min-[44rem]:order-none")}>
              <Side title={messages.linksTo} side="out" areas={outgoing} types={types} />
            </div>
          </div>
        </div>
        <TypePanel type={type} types={types} />
      </div>
    </div>
  )
}

function Side({
  title,
  side,
  areas,
  types,
}: {
  readonly title: string
  readonly side: "in" | "out"
  readonly areas: readonly MapSide[]
  readonly types: readonly ObjectType[]
}) {
  const messages = useMapMessages()
  if (areas.length === 0) return null
  const nameOf = (id: string) => {
    const type = types.find((candidate) => candidate.id === id)
    return type ? mapTypeName(type) : id
  }
  // As on the whole map, a folder of one type is that type.
  const isShared = (folder: string) => types.filter((type) => mapFolder(type) === folder).length > 1

  return (
    <>
      <h3 className="px-2.5 text-xs font-medium text-muted-foreground max-md:px-0.5 max-md:text-sm">
        {title}
      </h3>
      {areas.map((area) => (
        <section key={area.folder} data-area="" className={cn(areaClass, "p-1.5")}>
          {isShared(area.folder) && area.folder ? (
            <h4 className="px-2.5 pt-1 text-xs leading-[18px] font-medium text-muted-foreground">
              {humanize(area.folder)}
            </h4>
          ) : null}
          <ul>
            {area.types.map(({ id, links }) => {
              const lines = links
                .map(({ name, many }) =>
                  [name, many ? messages.many : undefined].filter(Boolean).join(" · ")
                )
                .filter(Boolean)
              const content = (
                <>
                  <span className={cn("max-w-full font-medium", id === undefined && "italic")}>
                    {id === undefined ? messages.anyType : nameOf(id)}
                  </span>
                  {lines.length > 0 ? (
                    <span className="ml-auto flex max-w-full min-w-0 flex-col text-right text-xs leading-5 text-muted-foreground max-md:text-[0.8125rem]">
                      {lines.map((line, index) => (
                        <span key={index} className="truncate">
                          {line}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </>
              )
              const rowClass =
                "flex flex-wrap gap-x-2.5 rounded-[7px] px-2.5 py-[3px] text-[0.8125rem] leading-5 outline-none max-md:min-h-10 max-md:items-center max-md:py-2 max-md:text-base"
              return (
                <li key={id ?? "*"} data-side={side}>
                  {id === undefined ? (
                    <div className={rowClass}>{content}</div>
                  ) : (
                    <Link
                      to={objectTypesMapHref(id)}
                      className={cn(
                        rowClass,
                        "transition-colors hover:bg-muted focus-visible:bg-muted"
                      )}
                    >
                      {content}
                    </Link>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </>
  )
}

/** What the type holds, beside its links. */
function TypePanel({
  type,
  types,
}: {
  readonly type: ObjectType
  readonly types: readonly ObjectType[]
}) {
  const messages = useMapMessages()
  const parent = types.find((candidate) => candidate.id === type.extends)
  const children = types.filter((candidate) => candidate.extends === type.id)

  return (
    <aside className="grow px-4 pb-10 @min-[44rem]:border-t @min-[44rem]:border-border @min-[44rem]:bg-card @min-[44rem]:px-7 @min-[44rem]:pt-6 @min-[66rem]:min-h-0 @min-[66rem]:overflow-y-auto @min-[66rem]:border-t-0 @min-[66rem]:border-l @min-[66rem]:px-[22px] @min-[66rem]:pt-[18px]">
      <h2 className="text-[0.9375rem] leading-6 font-semibold max-md:sr-only">
        {mapTypeName(type)}
      </h2>
      {type.description ? (
        <p className="mt-1 max-w-[70ch] text-[0.8125rem] leading-5 text-muted-foreground max-md:mt-0 max-md:text-[0.9375rem] max-md:leading-6">
          {type.description}
        </p>
      ) : null}
      <div className="mt-3.5 flex gap-2">
        <Button asChild variant="outline" size="sm" className="max-md:h-10 max-md:flex-1">
          <Link to={objectsOfTypeHref(type.id)}>{messages.browse}</Link>
        </Button>
        <Button asChild variant="outline" size="sm" className="max-md:h-10 max-md:flex-1">
          <Link to={objectTypeHref(type.id)}>{messages.open}</Link>
        </Button>
      </div>

      <div className="gap-x-12 @min-[44rem]:columns-2 @min-[66rem]:columns-1">
        <PanelBlock title={messages.source}>
          <ObjectTypeSource objectTypeId={type.id} />
        </PanelBlock>
        {parent ? (
          <PanelBlock title={messages.extends}>
            <TypeLinks types={[parent]} />
          </PanelBlock>
        ) : null}
        {children.length > 0 ? (
          <PanelBlock title={messages.extendedBy}>
            <TypeLinks types={children} />
          </PanelBlock>
        ) : null}

        {type.properties.length > 0 ? (
          <PanelBlock title={messages.properties} more={type.properties.length - PROPERTIES_SHOWN}>
            {type.properties.slice(0, PROPERTIES_SHOWN).map((property) => (
              <PanelLine key={property.id}>
                <code className="min-w-0 truncate font-mono text-xs">{property.id}</code>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {schemaLabel(property.schema)}
                </span>
              </PanelLine>
            ))}
          </PanelBlock>
        ) : null}
        {type.actions.length > 0 ? (
          <PanelBlock title={messages.actions} more={type.actions.length - ACTIONS_SHOWN}>
            {type.actions.slice(0, ACTIONS_SHOWN).map((action) => (
              <PanelLine key={action.id}>
                <span className="min-w-0 truncate">{mapPhrase(action)}</span>
              </PanelLine>
            ))}
          </PanelBlock>
        ) : null}
      </div>
    </aside>
  )
}

function PanelBlock({
  title,
  more = 0,
  children,
}: {
  readonly title: string
  /** How many of the list are left out. */
  readonly more?: number
  readonly children: ReactNode
}) {
  const messages = useMapMessages()
  return (
    <section className="break-inside-avoid pt-6 text-[0.8125rem] max-md:text-[0.9375rem]">
      <h3 className="mb-1.5 text-xs font-medium text-muted-foreground max-md:text-sm">{title}</h3>
      {children}
      {more > 0 ? (
        <p className="pt-1 text-xs text-muted-foreground">{messages.more(more)}</p>
      ) : null}
    </section>
  )
}

function PanelLine({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-[3px] leading-5 max-md:py-1.5">
      {children}
    </div>
  )
}

function TypeLinks({ types }: { readonly types: readonly ObjectType[] }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {types.map((type) => (
        <Link
          key={type.id}
          to={objectTypesMapHref(type.id)}
          className="underline-offset-2 hover:underline"
        >
          {mapTypeName(type)}
        </Link>
      ))}
    </div>
  )
}

/** A property's type in a word or two: `string`, `enum`, `Address[]`. */
function schemaLabel(schema: unknown): string {
  if (typeof schema === "string") return schema
  if (typeof schema !== "object" || schema === null || !("type" in schema)) return ""
  if (schema.type === "array" && "items" in schema) return `${schemaLabel(schema.items)}[]`
  if (schema.type === "valueTypeRef" && "valueTypeId" in schema) return String(schema.valueTypeId)
  return String(schema.type)
}

/** A line from each type that links here to the type, and from it to each it links to. */
function useSideWires(
  ref: React.RefObject<HTMLElement | null>,
  incoming: readonly MapSide[],
  outgoing: readonly MapSide[]
): Wires {
  const [wires, setWires] = useState(noWires)

  // biome-ignore lint/correctness/useExhaustiveDependencies: other links are other rows.
  useLayoutEffect(() => {
    const content = ref.current
    if (!content) return
    const measure = () => setWires(measureSides(content))
    measure()
    // The text's own size counts too, as fonts arrive and the window changes.
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [ref, incoming, outgoing])

  return wires
}

function measureSides(content: HTMLElement): Wires {
  const center = content.querySelector("[data-center]")
  if (!center) return noWires
  const origin = content.getBoundingClientRect()
  const box = center.getBoundingClientRect()
  const left = box.left - origin.left
  const right = box.right - origin.left
  const y = Math.round((box.top + box.bottom) / 2 - origin.top) + 0.5

  const endsOf = (side: "in" | "out") =>
    [...content.querySelectorAll(`[data-side="${side}"]`)].map((row): Point => {
      const at = row.getBoundingClientRect()
      const area = (row.closest("[data-area]") ?? row).getBoundingClientRect()
      const x = (side === "in" ? area.right : area.left) - origin.left
      // At the name, the first line of a row that may have several.
      return [x, Math.round(at.top - origin.top + Math.min(at.height / 2, 13)) + 0.5]
    })
  const line = (from: Point, to: Point) => {
    const middle = (from[0] + to[0]) / 2
    return wirePath([from, [middle, from[1]], [middle, to[1]], to])
  }

  const from = endsOf("in")
  const to = endsOf("out")
  return {
    lines: [
      ...from.map((end) => line(end, [left, y])),
      ...to.map((end) => line([right, y], end)),
    ].join(""),
    arrows: [
      ...(from.length > 0 ? [wireArrow([left, y], "right")] : []),
      ...to.map((end) => wireArrow(end, "right")),
    ].join(""),
  }
}
