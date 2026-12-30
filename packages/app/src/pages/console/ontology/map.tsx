import type { ListObjectTypesResponse } from "@sixb/client"
import { listObjectTypesOptions, objectCountOptions } from "@sixb/client/hooks"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { LayoutGrid, X } from "lucide-react"
import { Fragment, type ReactNode, useMemo, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { usePageTitle } from "../../../shell/page-title"
import { objectTypesMapHref } from "../../routes"
import { SectionWorkspace } from "../../section-page"
import { PanelEmpty, useLoadFailure, useNumbers, useSectionUiMessages } from "../../section-ui"
import { useObjectTypeCounts } from "./hooks/object-type-counts"
import { buildOntologyMap, mapTypeName } from "./lib/ontology-map"
import { MapBoard, MapBoardSkeleton } from "./map-board"
import { useMapMessages } from "./map-messages"
import { MapTypeView } from "./map-type"

const noTypes: ListObjectTypesResponse = []
const TRAIL_LENGTH = 4

/**
 * Console › Object types as a map: every type at once, or one type and its links. `views` switches
 * back to the list.
 */
export function ObjectTypesMap({
  selected,
  views,
}: {
  /** The type to show, or `null` for all of them. */
  readonly selected: string | null
  readonly views: ReactNode
}) {
  const messages = useMapMessages()
  const { notFound, notFoundTitle } = useSectionUiMessages()
  const numbers = useNumbers()
  const navigate = useNavigate()
  const [search, setSearch] = useState("")
  const [active, setActive] = useState<string | null>(null)
  const typesQuery = useQuery({ ...listObjectTypesOptions(), retry: false })
  const types = typesQuery.data ?? noTypes
  const map = useMemo(() => buildOntologyMap(types), [types])
  const counts = useObjectTypeCounts(types)
  const total = useQuery({ ...objectCountOptions(), retry: false }).data
  const failure = useLoadFailure(typesQuery.error)
  const trail = useTrail(selected)

  const byId = useMemo(() => new Map(types.map((type) => [type.id, type])), [types])
  const nameOf = (id: string) => {
    const type = byId.get(id)
    return type ? mapTypeName(type) : id
  }
  const query = search.trim().toLowerCase()
  const found = useMemo(
    () =>
      query
        ? new Set(
            types
              .filter((type) => `${mapTypeName(type)} ${type.id}`.toLowerCase().includes(query))
              .map((type) => type.id)
          )
        : null,
    [types, query]
  )
  usePageTitle(selected ? nameOf(selected) : messages.title)

  // Looking for a type shows them all, wherever the search started.
  const showsType = selected !== null && !found
  const type = selected === null ? undefined : byId.get(selected)
  const pointed = active === null ? undefined : byId.get(active)
  const linkCount = types.reduce((count, each) => count + each.links.length, 0)

  return (
    <SectionWorkspace section="console" page="object-types">
      <header
        className={cn(
          "flex min-h-15 shrink-0 items-center gap-3.5 px-4 py-2 md:px-6 max-md:min-h-0 max-md:pt-1 max-md:pb-2.5",
          showsType && "border-b border-border max-md:hidden"
        )}
      >
        {showsType ? (
          <nav
            aria-label={messages.title}
            className="flex min-w-0 flex-1 items-center gap-2 text-[0.8125rem] whitespace-nowrap text-muted-foreground"
          >
            <Link to={objectTypesMapHref()} className="transition-colors hover:text-foreground">
              {messages.title}
            </Link>
            {trail.map((id, index) => (
              <Fragment key={id}>
                <span aria-hidden>›</span>
                {index === trail.length - 1 ? (
                  <h1 className="truncate text-[0.9375rem] font-semibold text-foreground">
                    {nameOf(id)}
                  </h1>
                ) : (
                  <Link
                    to={objectTypesMapHref(id)}
                    className="truncate transition-colors hover:text-foreground"
                  >
                    {nameOf(id)}
                  </Link>
                )}
              </Fragment>
            ))}
          </nav>
        ) : (
          <div className="flex min-w-0 flex-1 items-baseline gap-3.5 max-md:sr-only">
            <h1 className="shrink-0 text-[1.0625rem] leading-6 font-semibold tracking-[-0.015em]">
              {messages.title}
            </h1>
            {types.length > 0 ? (
              <p className="truncate text-[0.8125rem] text-muted-foreground">
                {pointed ? (
                  <>
                    <span className="mr-2 font-medium text-foreground">{mapTypeName(pointed)}</span>
                    {pointed.description}
                  </>
                ) : (
                  [
                    messages.types(types.length, numbers.count(types.length)),
                    messages.links(linkCount, numbers.count(linkCount)),
                    ...(typeof total === "number"
                      ? [messages.objects(total, numbers.count(total))]
                      : []),
                  ].join(", ")
                )}
              </p>
            ) : null}
          </div>
        )}
        <form
          role="search"
          className="w-50 shrink-0 max-md:w-auto max-md:min-w-0 max-md:flex-1"
          onSubmit={(event) => {
            event.preventDefault()
            const [first] = found ?? []
            if (first === undefined) return
            setSearch("")
            navigate(objectTypesMapHref(first))
          }}
        >
          <InputGroup className="h-8 rounded-lg max-md:h-10">
            <InputGroupInput
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSearch("")
              }}
              placeholder={messages.find}
              aria-label={messages.find}
              className="h-full"
            />
            {search ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  onClick={() => setSearch("")}
                  aria-label={messages.clearFind}
                >
                  <X />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </form>
        {views}
      </header>

      {typesQuery.isPending ? (
        <MapBoardSkeleton />
      ) : typesQuery.isError && !typesQuery.data ? (
        <PanelEmpty
          tone="error"
          icon={LayoutGrid}
          title={failure.title}
          description={failure.description}
        />
      ) : types.length === 0 ? (
        <PanelEmpty
          icon={LayoutGrid}
          title={messages.emptyTitle}
          description={messages.emptyDescription}
        />
      ) : found?.size === 0 ? (
        <p className="px-6 py-16 text-center text-sm text-muted-foreground">
          {messages.noMatch(search.trim())}
        </p>
      ) : showsType && type ? (
        <MapTypeView
          key={type.id}
          type={type}
          types={types}
          map={map}
          count={counts.get(type.id)}
        />
      ) : showsType ? (
        <PanelEmpty
          icon={LayoutGrid}
          title={notFoundTitle}
          description={notFound(selected ?? "")}
        />
      ) : (
        <MapBoard
          types={types}
          map={map}
          counts={counts}
          found={found}
          active={active}
          onActive={setActive}
        />
      )}
    </SectionWorkspace>
  )
}

/** The last types opened on the way to this one; going back to one drops those after it. */
function useTrail(selected: string | null): readonly string[] {
  const [trail, setTrail] = useState<readonly string[]>([])
  if ((trail.at(-1) ?? null) === selected) return trail

  const at = selected === null ? -1 : trail.indexOf(selected)
  const next =
    selected === null
      ? []
      : at >= 0
        ? trail.slice(0, at + 1)
        : [...trail, selected].slice(-TRAIL_LENGTH)
  setTrail(next)
  return next
}
