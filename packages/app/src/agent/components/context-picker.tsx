import { type AgentContextInput, agentContextIdentity } from "@sixb/core/agents/context"
import { Spinner } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { Search } from "lucide-react"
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
  /** The object type's name. */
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
  const typesRef = useRef<HTMLDivElement>(null)
  const active = results.length > 0 ? activeIndex % results.length : -1
  const terms = searchTerms(query)

  // The row the keyboard moved to stays in sight.
  useEffect(() => {
    if (!open || active < 0) return
    listRef.current
      ?.querySelector(`[data-option-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [open, active])

  // So does the type Tab moved to, past the edge the row fades out at.
  useEffect(() => {
    if (!open) return
    const chips = typesRef.current?.querySelectorAll<HTMLElement>("[data-type-id]") ?? []
    for (const chip of chips) {
      if (chip.dataset.typeId === (typeId ?? "")) {
        chip.scrollIntoView({ block: "nearest", inline: "nearest" })
      }
    }
  }, [open, typeId])

  return (
    <div
      className={cn(
        "absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-20 origin-bottom-left overflow-hidden rounded-2xl border border-border/70 bg-popover/90 text-popover-foreground shadow-[0_12px_32px_-12px_rgb(0_0_0/0.22),0_2px_6px_-2px_rgb(0_0_0/0.06)] backdrop-blur-2xl backdrop-saturate-150 sm:right-auto sm:w-[30rem] sm:max-w-full",
        "transition-[opacity,transform,visibility] duration-150 ease-out motion-reduce:transition-none",
        open
          ? "visible translate-y-0 scale-100 opacity-100"
          : "pointer-events-none invisible translate-y-1 scale-[0.985] opacity-0"
      )}
      aria-hidden={!open}
    >
      <div className="flex min-h-10 items-center gap-2 pt-2 pr-3 pb-1 pl-2">
        {types.length > 0 ? (
          <div
            ref={typesRef}
            role="toolbar"
            aria-label={messages.types}
            className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto pr-6 [mask-image:linear-gradient(to_right,#000_calc(100%_-_2rem),transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <TypeChip
              id=""
              selected={typeId === null}
              disabled={!open}
              onSelect={() => onTypeChange(null)}
            >
              {messages.allTypes}
            </TypeChip>
            {types.map((type) => (
              <TypeChip
                key={type.id}
                id={type.id}
                selected={typeId === type.id}
                disabled={!open}
                onSelect={() => onTypeChange(type.id)}
              >
                {type.name}
              </TypeChip>
            ))}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-2 text-sm">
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
        className="max-h-72 overflow-y-auto px-1.5 pt-0.5 pb-1.5 empty:hidden"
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
                  className="px-2 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground"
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
                  "flex w-full items-center gap-2.5 rounded-[9px] px-2 py-1.5 text-left",
                  index === active && "bg-[#007aff] text-white dark:bg-[#0a84ff]"
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-[26px] shrink-0 items-center justify-center rounded-[7px] text-[11.5px] font-semibold uppercase",
                    index === active ? "bg-white/20 text-white" : typeTint(result.context, types)
                  )}
                >
                  {initial(result.title)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] leading-[18px]">
                    <Highlighted text={result.title} terms={terms} />
                  </span>
                  <ResultDetail
                    // With one type kept to, every row would name it.
                    kind={typeId === null ? result.kind : null}
                    detail={result.detail}
                    terms={terms}
                    active={index === active}
                  />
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
  id,
  selected,
  disabled,
  onSelect,
  children,
}: {
  /** The type's id, empty for every type. */
  readonly id: string
  readonly selected: boolean
  readonly disabled: boolean
  readonly onSelect: () => void
  readonly children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-type-id={id}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className={cn(
        "h-6 shrink-0 rounded-[7px] px-2 text-xs whitespace-nowrap transition-colors duration-100",
        selected
          ? "bg-foreground/[0.07] font-medium text-foreground dark:bg-foreground/10"
          : "text-muted-foreground hover:text-foreground"
      )}
    >
      {children}
    </button>
  )
}

/** The row's second line: its type, then the field that tells it from others of that name. */
function ResultDetail({
  kind,
  detail,
  terms,
  active,
}: {
  readonly kind: string | null
  readonly detail: string | undefined
  readonly terms: readonly string[]
  readonly active: boolean
}) {
  if (!kind && !detail) return null
  return (
    <span
      className={cn(
        "block truncate text-xs leading-4",
        active ? "text-white/80" : "text-muted-foreground"
      )}
    >
      {kind}
      {kind && detail ? " · " : null}
      {detail ? <Highlighted text={detail} terms={terms} /> : null}
    </span>
  )
}

/** One tint per object type, so a type is known by its color before its name is read. */
const TYPE_TINTS = [
  "bg-blue-500/12 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300",
  "bg-amber-500/14 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
  "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300",
  "bg-violet-500/12 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300",
  "bg-rose-500/12 text-rose-600 dark:bg-rose-400/15 dark:text-rose-300",
  "bg-cyan-500/14 text-cyan-700 dark:bg-cyan-400/15 dark:text-cyan-300",
  "bg-orange-500/12 text-orange-600 dark:bg-orange-400/15 dark:text-orange-300",
  "bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-300",
] as const

/** By the type's place among those offered, so the first eight never share a color. */
function typeTint(context: AgentContextInput, types: readonly ContextPickerType[]): string {
  const key = context.kind === "object" ? context.ref.objectTypeId : context.kind
  const listed = types.findIndex((type) => type.id === key)
  return TYPE_TINTS[(listed === -1 ? hashed(key) : listed) % TYPE_TINTS.length] ?? TYPE_TINTS[0]
}

/** FNV-1a: a type not offered as a filter still keeps one color. */
function hashed(key: string): number {
  let hash = 0x811c9dc5
  for (const char of key) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193)
  return hash >>> 0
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
