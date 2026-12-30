import { cn } from "@sixb/ui/lib/utils"
import { Cable, CalendarClock } from "lucide-react"
import { Link } from "react-router-dom"
import { scheduleHref } from "../../routes"
import { MetaDot } from "../../section-ui"
import { type DataMessages, useDataMessages } from "./messages"

// Keyed by the adapter `type` each `@sixb/connector-*` package declares; the files live in
// `assets/connector-icons/`. Any other type, such as a project's own connector, gets a plug.
const connectorIconFiles: Readonly<Record<string, string>> = {
  "ace-iot": "ace-iot.ico",
  canva: "canva.ico",
  companycam: "companycam.png",
  ctm: "ctm.png",
  exa: "exa.png",
  fleetio: "fleetio.ico",
  github: "github.svg",
  google: "google.ico",
  "google-ads": "googleads.svg",
  linkedin: "linkedin.svg",
  mercury: "mercury.svg",
  meta: "meta.svg",
  microsoft: "microsoft.ico",
  notion: "notion.svg",
  pandadoc: "pandadoc.png",
  pennylane: "pennylane.ico",
  pipedrive: "pipedrive.png",
  plaud: "plaud.png",
  procore: "procore.ico",
  projectmark: "projectmark.png",
  quickbooks: "quickbooks.svg",
  samsara: "samsara.ico",
  stripe: "stripe.svg",
  teamleader: "teamleader.ico",
  tiktok: "tiktok.svg",
  unipile: "unipile.png",
}

/**
 * A connector's brand mark on a white tile, in both themes since several marks are black. Unknown
 * types get a plug. `sm` is the mark alone, for a line of text; it takes its tile in the dark.
 */
export function ConnectorIcon({
  type,
  size = "md",
}: {
  readonly type: string
  readonly size?: "sm" | "md" | "lg"
}) {
  const file = Object.hasOwn(connectorIconFiles, type) ? connectorIconFiles[type] : undefined
  if (size === "sm") {
    return file ? (
      <img
        src={connectorIconSrc(file)}
        alt=""
        draggable={false}
        className="size-4 shrink-0 object-contain dark:rounded-[4px] dark:bg-white dark:p-px"
      />
    ) : (
      <Cable aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    )
  }
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center border border-border shadow-[0_1px_2px_0_rgb(0_0_0/0.04)]",
        size === "lg" ? "size-12 rounded-xl" : "size-9 rounded-lg",
        file ? "bg-white" : "bg-background text-muted-foreground"
      )}
    >
      {file ? (
        <img
          src={connectorIconSrc(file)}
          alt=""
          draggable={false}
          className="size-[55%] object-contain"
        />
      ) : (
        <Cable className={size === "lg" ? "size-5" : "size-4"} />
      )}
    </span>
  )
}

function connectorIconSrc(file: string): string {
  return `/__sixb/assets/connector-icons/${file}`
}

/** What starts a definition on its own, for its panel. */
export function scheduleFacts(
  triggers: readonly { readonly scheduleId: string }[],
  { common }: DataMessages
) {
  if (triggers.length === 0) return []
  return [
    {
      label: triggers.length === 1 ? common.schedule : common.schedules,
      value: (
        <span className="flex flex-col font-mono text-xs leading-5">
          {triggers.map(({ scheduleId }) => (
            <Link
              key={scheduleId}
              to={scheduleHref(scheduleId)}
              className="truncate hover:underline"
              title={scheduleId}
            >
              {scheduleId}
            </Link>
          ))}
        </span>
      ),
    },
  ]
}

/** The schedule that starts something, on a row's second line. */
export function ScheduleMeta({ id }: { readonly id: string }) {
  const messages = useDataMessages().common
  return (
    <>
      <MetaDot />
      <Link
        to={scheduleHref(id)}
        className="inline-flex min-w-0 items-center gap-1 hover:text-foreground hover:underline"
        title={messages.schedule}
      >
        <CalendarClock className="size-3.5 shrink-0" />
        <span className="truncate">{id}</span>
      </Link>
    </>
  )
}
