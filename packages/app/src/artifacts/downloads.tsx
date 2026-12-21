import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { ArrowDownToLine, LoaderCircle } from "lucide-react"
import { Fragment, useState } from "react"
import { formatFileSize } from "./file-size"
import { FileTypeIcon, type FileTypeName, fileTypeOf } from "./file-type-icon"
import { HEADER_MENU_ACTION } from "./header-parts"
import type { ArtifactKindName } from "./kind-icon"
import { useArtifactMessages } from "./messages"
import { downloadDocumentPdf } from "./pdf"
import { type ArtifactVersion, versionFileSource } from "./queries"
import { isDesignedDocument } from "./renderers/designed-document"

/** One file an artifact downloads as: a file to fetch, or one built when chosen. */
export interface DownloadOption {
  readonly key: string
  readonly type: FileTypeName
  readonly title: string
  /** A quieter line under the title: the file's name, or what it holds. */
  readonly detail?: string
  /** The heading of the group it starts or belongs to, in the menu. */
  readonly section?: string
  readonly href?: string
  /** The name it saves as, for a file fetched by `href`. */
  readonly fileName?: string
  /** Builds and saves the file, for a download made in the browser. */
  readonly run?: () => Promise<void>
}

/**
 * The header's Download: a menu of the files an artifact downloads as, each with its type's icon,
 * its name, and what it holds. A file built in the browser shows its progress on the button, and
 * says so beside it when it fails.
 */
export function DownloadMenu({
  options,
  className,
}: {
  readonly options: readonly DownloadOption[]
  readonly className?: string
}) {
  const messages = useArtifactMessages().viewer
  const { state, choose } = useDownload()
  if (options.length === 0) return null

  return (
    <span className={cn("flex shrink-0 items-center gap-2", className)}>
      {state === "failed" ? (
        <span role="status" className="hidden text-xs text-destructive @lg:inline">
          {messages.downloadFailed}
        </span>
      ) : null}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          aria-label={messages.downloadLabel}
          title={messages.downloadLabel}
          className={HEADER_MENU_ACTION}
        >
          {state === "working" ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            <ArrowDownToLine aria-hidden="true" />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={6}
          className="max-h-[min(28rem,70vh)] w-72 p-1.5"
        >
          <DownloadEntries options={options} busy={state === "working"} onChoose={choose} />
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}

/** Building a file in the browser when it is chosen: whether one is being built, or failed. */
export function useDownload() {
  const [state, setState] = useState<"idle" | "working" | "failed">("idle")

  const choose = async (option: DownloadOption) => {
    if (!option.run) return
    setState("working")
    try {
      await option.run()
      setState("idle")
    } catch (error) {
      console.warn(`[SixbApp] Could not build ${option.title}:`, error)
      setState("failed")
    }
  }

  return { state, choose }
}

/** The files as entries of a menu, under the heading of the group each belongs to. */
export function DownloadEntries({
  options,
  busy,
  onChoose,
}: {
  readonly options: readonly DownloadOption[]
  readonly busy: boolean
  readonly onChoose: (option: DownloadOption) => Promise<void>
}) {
  return (
    <>
      {options.map((option, index) => {
        const startsSection = option.section && option.section !== options[index - 1]?.section
        const content = (
          <>
            <FileTypeIcon type={option.type} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[13px] font-medium text-foreground">
                {option.title}
              </span>
              {option.detail ? (
                <span className="truncate text-xs text-muted-foreground">{option.detail}</span>
              ) : null}
            </span>
          </>
        )
        return (
          <Fragment key={option.key}>
            {startsSection ? (
              <>
                {index > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {option.section}
                </DropdownMenuLabel>
              </>
            ) : null}
            {option.href ? (
              <DropdownMenuItem asChild className="gap-3 rounded-md px-2 py-1.5">
                <a href={option.href} download={option.fileName}>
                  {content}
                </a>
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                className="gap-3 rounded-md px-2 py-1.5"
                disabled={busy}
                onSelect={() => void onChoose(option)}
              >
                {content}
              </DropdownMenuItem>
            )}
          </Fragment>
        )
      })}
    </>
  )
}

/**
 * What an artifact other than a sheet or a video downloads as. A document or a file is its entry.
 * A deck's, a page's or a canvas's entry is only its markup, no file the reader wants without the
 * files beside it, and neither is a designed document's: that one is its PDF, in a project that
 * can print it.
 */
export function useEntryDownloads(
  version: ArtifactVersion,
  kind: ArtifactKindName
): readonly DownloadOption[] {
  const messages = useArtifactMessages()
  const locale = useLocale()
  if (kind !== "document" && kind !== "file") return []

  const source = versionFileSource(version, version.entry)
  if (!source) return []
  if (version.printable) {
    return [
      {
        key: "pdf",
        type: "pdf",
        title: messages.document.pdf,
        detail: messages.document.pdfDetail,
        run: () => downloadDocumentPdf(version),
      },
    ]
  }
  if (isDesignedDocument(version)) return []
  return [
    {
      key: "entry",
      type: fileTypeOf(source.name),
      title: source.name,
      detail: formatFileSize(source.fileRef.sizeBytes, locale, messages.files),
      href: source.downloadUrl,
      fileName: source.name,
    },
  ]
}
