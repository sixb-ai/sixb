import { useLocale } from "@sixb/ui/lib/i18n"
import { fileExtension } from "../../artifacts/card-details"
import { FileThumbnail } from "../../artifacts/card-thumbnail"
import { formatFileSize } from "../../artifacts/file-size"
import { type FileView, fileView } from "../../artifacts/file-view"
import { viewerTargetKey } from "../../artifacts/target"
import { useArtifactPanel } from "../artifact-panel"
import { useAgentMessages } from "../i18n"
import type { AgentMessages } from "../i18n/en"
import type { NormalizedFile } from "../parts"
import { ThumbnailRow, ThumbnailRows } from "./thumbnail-rows"

/** The files of a message, a tool's result, or a sub-agent, as one card with a row for each. */
export function FileAttachments({
  files,
  className,
}: {
  readonly files: readonly NormalizedFile[]
  readonly className?: string
}) {
  if (files.length === 0) return null
  return (
    <ThumbnailRows className={className}>
      {files.map((file, index) => (
        <FileRow key={`${file.fileRef.blobId}:${index}`} {...file} />
      ))}
    </ThumbnailRows>
  )
}

function FileRow({ fileRef, source }: NormalizedFile) {
  const panel = useArtifactPanel()
  const messages = useAgentMessages().files
  const locale = useLocale()
  const name = fileRef.fileName?.trim() || messages.file
  const target = source ? ({ type: "file", source } as const) : null
  const format = fileExtension(name)?.toUpperCase() ?? formatName(fileView(fileRef), messages)
  return (
    <ThumbnailRow
      thumbnail={<FileThumbnail fileRef={fileRef} source={source} />}
      title={name}
      detail={`${format} · ${formatFileSize(fileRef.sizeBytes, locale, messages)}`}
      label={target && panel ? messages.preview(name) : messages.open(name)}
      action={
        target && panel
          ? {
              onOpen: () => panel.open(target),
              selected: panel.openKey === viewerTargetKey(target),
            }
          : source
            ? { href: source.inlineUrl, newTab: true }
            : undefined
      }
    />
  )
}

/** What to call the format of a file whose name does not say. */
function formatName(view: FileView, messages: AgentMessages["files"]): string {
  switch (view) {
    case "csv":
    case "tsv":
      return messages.spreadsheet
    case "download":
      return messages.file
    default:
      return messages[view]
  }
}
