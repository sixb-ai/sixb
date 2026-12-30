import type { LogLevel, SixbLogLine } from "@sixb/client/logs"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useMemo } from "react"
import { Link, type LinkProps } from "react-router-dom"
import { groupFields, type LineGroup } from "./lines"
import type { RunName } from "./names"

export const levelTextClass: Record<LogLevel, string> = {
  debug: "text-muted-foreground",
  info: "",
  warn: "font-medium",
  error: "font-medium text-red-700 dark:text-red-400",
}

const levelDotClass: Partial<Record<LogLevel, string>> = {
  warn: "bg-amber-500 dark:bg-amber-400",
  error: "bg-red-600 dark:bg-red-400",
}

// Two lines where there is no room for columns: whose it is and when, then what it says.
const gridClass =
  "grid grid-cols-[7px_minmax(0,1fr)_auto_auto] items-center gap-x-2.5 px-2 py-2 @[40rem]/logs:h-7 @[40rem]/logs:gap-x-3 @[40rem]/logs:py-0"
const namedClass =
  "@[40rem]/logs:grid-cols-[7px_5.25rem_12rem_minmax(0,1fr)_auto] @[60rem]/logs:grid-cols-[7px_5.25rem_4rem_14.5rem_minmax(0,1fr)_auto]"
const unnamedClass = "@[40rem]/logs:grid-cols-[7px_5.25rem_minmax(0,1fr)_auto]"

/** One message of a run, however many times over it wrote it. Its panel has the rest. */
export function LineRow({
  group: { lines, newRun },
  run,
  query = "",
  link,
}: {
  readonly group: LineGroup
  /** Whose lines these are. Left out where every row is one run's. */
  readonly run?: { readonly kind: string; readonly name: RunName }
  /** What was searched for, in lowercase, to mark where it is. */
  readonly query?: string
  readonly link: Pick<LinkProps, "to" | "replace" | "state" | "aria-current">
}) {
  const [line] = lines
  const definitionId = line.context.run.definitionId ?? line.context.run.id

  return (
    <Link
      {...link}
      className={cn(
        "rounded-lg text-[0.8125rem] leading-5 outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-card aria-[current]:shadow-[0_0_0_1px_var(--border),0_1px_3px_rgb(0_0_0/0.06)]",
        gridClass,
        run ? namedClass : unnamedClass
      )}
    >
      <i
        aria-hidden
        className={cn("col-start-1 row-start-1 size-[7px] rounded-full", levelDotClass[line.level])}
      />
      <LineTime
        at={line.at}
        className={cn(
          "col-start-4 row-start-1 text-xs @[40rem]/logs:col-start-2",
          !run && "col-start-2"
        )}
      />
      {run ? (
        <>
          <span className="col-start-3 row-start-1 hidden truncate text-xs text-muted-foreground @[60rem]/logs:block">
            {newRun ? run.kind : null}
          </span>
          <span
            title={definitionId}
            className={cn(
              "col-start-2 row-start-1 truncate @[40rem]/logs:col-start-3 @[60rem]/logs:col-start-4",
              !newRun && "@[40rem]/logs:invisible"
            )}
          >
            <RunLabel name={run.name} query={query} />
          </span>
        </>
      ) : null}
      <span
        className={cn(
          "col-span-3 col-start-2 row-start-2 flex min-w-0 gap-3.5 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(90deg,#000_calc(100%-28px),transparent)] @[40rem]/logs:col-span-1 @[40rem]/logs:row-start-1",
          run ? "@[40rem]/logs:col-start-4 @[60rem]/logs:col-start-5" : "@[40rem]/logs:col-start-3"
        )}
      >
        <span className={cn("shrink-0", levelTextClass[line.level])}>
          <Marked text={firstLine(line.message)} query={query} />
        </span>
        {groupFields(lines).map(({ name, value }) => (
          <span key={name} className="shrink-0 text-xs leading-5 text-muted-foreground/70">
            <Marked text={name} query={query} />{" "}
            <span className="text-muted-foreground">
              <Marked text={value} query={query} />
            </span>
          </span>
        ))}
      </span>
      <span
        className={cn(
          "col-start-3 row-start-1 text-xs text-muted-foreground tabular-nums",
          run ? "@[40rem]/logs:col-start-5 @[60rem]/logs:col-start-6" : "@[40rem]/logs:col-start-4"
        )}
      >
        {lines.length > 1 ? `×${lines.length}` : null}
      </span>
    </Link>
  )
}

export function RunLabel({
  name,
  query = "",
}: {
  readonly name: RunName
  readonly query?: string
}) {
  return (
    <>
      {name.within ? (
        <span className="font-normal text-muted-foreground">
          <Marked text={name.within} query={query} /> /{" "}
        </span>
      ) : null}
      <span className="font-medium">
        <Marked text={name.name} query={query} />
      </span>
    </>
  )
}

/** The time of day to the second, with the seconds quieter. */
export function LineTime({ at, className }: { readonly at: string; readonly className?: string }) {
  const locale = useLocale()
  const format = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", second: "2-digit" }),
    [locale]
  )
  const parts = format.formatToParts(new Date(at))
  const second = parts.findIndex(({ type }) => type === "second")
  const text = (from: number, to?: number) =>
    parts
      .slice(from, to)
      .map(({ value }) => value)
      .join("")

  return (
    <time
      dateTime={at}
      className={cn("whitespace-nowrap text-muted-foreground tabular-nums", className)}
    >
      {text(0, second - 1)}
      <span className="opacity-60">{text(second - 1, second + 1)}</span>
      {text(second + 1)}
    </time>
  )
}

function Marked({ text, query }: { readonly text: string; readonly query: string }) {
  const at = query ? text.toLowerCase().indexOf(query) : -1
  if (at === -1) return text
  return (
    <>
      {text.slice(0, at)}
      <mark className="-mx-px rounded-[3px] bg-[#ffe9a8] px-px text-[#171717]">
        {text.slice(at, at + query.length)}
      </mark>
      {text.slice(at + query.length)}
    </>
  )
}

function firstLine(message: SixbLogLine["message"]): string {
  return message.split("\n", 1)[0] ?? message
}
