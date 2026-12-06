import { type AgentContextInput, agentContextIdentity } from "@sixb/core/agents/context"
import { Spinner } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { FileText, Search } from "lucide-react"
import { Fragment, type ReactNode, useEffect, useRef } from "react"
import { useAgentMessages } from "../i18n"

export interface ContextPickerResult {
  readonly context: AgentContextInput
  /** What its chip, and the message's history, call it. */
  readonly label: string
  /** What its row shows: the object's name. */
  readonly title: string
  /** Another of its fields, such as an email beside a name, to tell matches apart. */
  readonly detail?: string
  /** The object type's name, or the page's. */
  readonly kind: string
  /** Before anything is typed, where it comes from. */
  readonly section?: "page" | "recent"
}

/** An object type the picker can keep to. */
export interface ContextPickerType {
  readonly id: string
  readonly name: string
}

export interface ContextPickerProps {
  readonly open: boolean
  readonly query: string
  readonly loading: boolean
  /** The search for the query came back with nothing. */
  readonly empty: boolean
  readonly results: readonly ContextPickerResult[]
  readonly activeIndex: number
  readonly onActiveIndexChange: (index: number) => void
  readonly onSelect: (result: ContextPickerResult) => void
  readonly types: readonly ContextPickerType[]
  /** The type the results keep to, or null for every type. */
  readonly typeId: string | null
  readonly onTypeChange: (typeId: string | null) => void
}

export function ContextPicker({
  open,
  query,
  loading,
  empty,
  results,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  types,
  typeId,
  onTypeChange,
}: ContextPickerProps) {
  const messages = useAgentMessages().context
  const listRef = useRef<HTMLDivElement>(null)
  const active = results.length > 0 ? activeIndex % results.length : -1
  const terms = searchTerms(query)

  // The row the keyboard moved to stays in sight.
  useEffect(() => {
    if (!open || active < 0) return
    listRef.current
      ?.querySelector(`[data-option-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [open, active])

  return (
    <div
      className={cn(
        "absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-20 origin-bottom overflow-hidden rounded-2xl border border-border/80 bg-popover/95 text-popover-foreground shadow-xl shadow-black/5 backdrop-blur-xl",
        "transition-[opacity,transform,visibility] duration-150 ease-out motion-reduce:transition-none",
        open
          ? "visible translate-y-0 scale-100 opacity-100"
          : "pointer-events-none invisible translate-y-1 scale-[0.985] opacity-0"
      )}
      aria-hidden={!open}
    >
      <div className="flex min-h-11 items-center gap-2 border-b border-border/60 py-1.5 pr-3 pl-1.5">
        {types.length > 0 ? (
          <div
            role="toolbar"
            aria-label={messages.types}
            className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <TypeChip
              selected={typeId === null}
              disabled={!open}
              onSelect={() => onTypeChange(null)}
            >
              {messages.allTypes}
            </TypeChip>
            {types.map((type) => (
              <TypeChip
                key={type.id}
                selected={typeId === type.id}
                disabled={!open}
                onSelect={() => onTypeChange(type.id)}
              >
                {type.name}
              </TypeChip>
            ))}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-1.5 text-sm">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className={cn("min-w-0 flex-1 truncate", !query && "text-muted-foreground")}>
              {query || messages.search}
            </span>
          </div>
        )}
        <span className="flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
          {loading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
        </span>
      </div>

      <div
        ref={listRef}
        role="listbox"
        aria-label={messages.add}
        className="max-h-64 overflow-y-auto p-1.5 empty:hidden"
      >
        {results.map((result, index) => {
          const heading =
            result.section && result.section !== results[index - 1]?.section
              ? result.section === "page"
                ? messages.onThisPage
                : messages.recent
              : null
          return (
            <Fragment key={agentContextIdentity(result.context)}>
              {heading ? (
                <p
                  role="presentation"
                  className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-muted-foreground first:pt-1"
                >
                  {heading}
                </p>
              ) : null}
              <button
                type="button"
                disabled={!open}
                role="option"
                aria-selected={index === active}
                data-option-index={index}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => {
                  if (index !== active) onActiveIndexChange(index)
                }}
                onClick={() => onSelect(result)}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm transition-colors duration-100",
                  index === active ? "bg-accent text-accent-foreground" : "hover:bg-muted"
                )}
              >
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-xs font-medium text-muted-foreground uppercase"
                >
                  {result.context.kind === "object" ? (
                    initial(result.title)
                  ) : (
                    <FileText className="size-4" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    <Highlighted text={result.title} terms={terms} />
                  </span>
                  {result.detail ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      <Highlighted text={result.detail} terms={terms} />
                    </span>
                  ) : null}
                </span>
                <span className="max-w-[40%] shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {result.kind}
                </span>
              </button>
            </Fragment>
          )
        })}
      </div>

      {results.length === 0 && (empty || loading) && query ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          {empty ? messages.empty(query) : messages.searching}
        </p>
      ) : null}
    </div>
  )
}

function TypeChip({
  selected,
  disabled,
  onSelect,
  children,
}: {
  readonly selected: boolean
  readonly disabled: boolean
  readonly onSelect: () => void
  readonly children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className={cn(
        "h-7 shrink-0 rounded-full px-2.5 text-xs whitespace-nowrap transition-colors duration-100",
        selected
          ? "bg-foreground text-background"
          : "text-muted-foreground hover:bg-muted hover:text-foreground"
      )}
    >
      {children}
    </button>
  )
}

/** The words typed, each matched on its own: "dana rey" finds "Dana Reyes". */
export function searchTerms(query: string): readonly string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean)
}

/** The text with every typed word in it marked. */
function Highlighted({
  text,
  terms,
}: {
  readonly text: string
  readonly terms: readonly string[]
}) {
  const ranges = matchedRanges(text, terms)
  if (ranges.length === 0) return text

  const parts: ReactNode[] = []
  let at = 0
  for (const [start, end] of ranges) {
    if (start > at) parts.push(text.slice(at, start))
    parts.push(
      <mark key={start} className="bg-transparent font-semibold text-current">
        {text.slice(start, end)}
      </mark>
    )
    at = end
  }
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

/** Where each term first appears in the text, merged where they overlap. */
function matchedRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.toLowerCase()
  const ranges = terms
    .map((term): [number, number] | null => {
      const start = lower.indexOf(term)
      return start === -1 ? null : [start, start + term.length]
    })
    .filter((range) => range !== null)
    .sort((a, b) => a[0] - b[0])

  const merged: [number, number][] = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  return merged
}

function initial(title: string): string {
  return title.match(/[\p{L}\p{N}]/u)?.[0] ?? "#"
}
