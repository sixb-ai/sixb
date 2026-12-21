import { describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { ArtifactPanelRoot } from "../src/agent/artifact-panel"
import { FileAttachments } from "../src/agent/components/file-attachments"
import { AssistantBody } from "../src/agent/components/message-parts"
import type { NormalizedFile, NormalizedPart } from "../src/agent/parts"
import { messageFileSource } from "../src/artifacts/file-source"

/** A message's file, stored and readable. */
function file(fileName: string | undefined, mediaType: string, sizeBytes = 2_048): NormalizedFile {
  const id = (fileName ?? mediaType).length.toString(16).padStart(64, "0")
  const fileRef = {
    blobId: `blob_${id}`,
    digest: `sha256:${id}`,
    sizeBytes,
    mediaType,
    ...(fileName ? { fileName } : {}),
  }
  return {
    fileRef,
    source: messageFileSource({
      threadId: "thread",
      messageId: "message",
      path: `/parts/${fileName}`,
      fileRef,
      baseUrl: "https://example.test",
    }),
  }
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
  )
}

const inPanel = (node: ReactNode) => (
  <MemoryRouter>
    <ArtifactPanelRoot scopeKey="thread">{node}</ArtifactPanelRoot>
  </MemoryRouter>
)

describe("attached files", () => {
  test("open beside the conversation, or in a tab of their own where there is no panel", () => {
    const files = [file("roof.jpg", "image/jpeg")]
    expect(render(inPanel(<FileAttachments files={files} />))).toMatch(
      /<button[^>]*aria-label="Preview roof.jpg" aria-pressed="false"/
    )
    expect(render(<FileAttachments files={files} />)).toMatch(
      /<a [^>]*aria-label="Open roof.jpg" target="_blank"/
    )
  })

  test("show as their format, with nothing to open, while their message is being sent", () => {
    const { fileRef } = file("quote.pdf", "application/pdf")
    const html = render(inPanel(<FileAttachments files={[{ fileRef }]} />))
    expect(html).toContain(">pdf<")
    expect(html).toContain(">PDF · 2 KB<")
    expect(html).not.toContain("aria-label=")
  })

  test("are named by what they are when their name does not say", () => {
    expect(render(<FileAttachments files={[file(undefined, "text/csv")]} />)).toContain(
      ">Spreadsheet · 2 KB<"
    )
    expect(render(<FileAttachments files={[file("LICENSE", "text/plain")]} />)).toContain(
      ">Text · 2 KB<"
    )
  })

  test("are read for their thumbnails only up to a megabyte", () => {
    // Reproduce by reading them without MAX_TEXT_BYTES, up to what a preview reads: the log, two
    // megabytes, is on its way too.
    const row = (attached: NormalizedFile) => render(<FileAttachments files={[attached]} />)
    const notes = row(file("notes.md", "text/markdown"))
    expect(notes).toContain("animate-pulse")
    expect(notes).not.toContain(">md<")

    const log = row(file("fleet.log", "text/plain", 2 * 1024 * 1024))
    expect(log).not.toContain("animate-pulse")
    expect(log).toContain(">log<")
  })

  test("of one answer share a card when they follow one another", () => {
    // Reproduce by adding a block for each file in AssistantBody: each has a card of its own.
    const part = (attached: NormalizedFile) => ({ kind: "file", ...attached }) as NormalizedPart
    const chart = part(file("chart.svg", "image/svg+xml"))
    const readings = part(file("october-readings.csv", "text/csv"))
    const report = part(file("report.pdf", "application/pdf"))
    const html = render(
      <AssistantBody parts={[chart, readings, { kind: "text", text: "And the report." }, report]} />
    )
    expect(html.match(/<ul/g)).toHaveLength(2)
    expect(html.indexOf("october-readings.csv")).toBeLessThan(html.indexOf("And the report."))
    expect(html.indexOf("And the report.")).toBeLessThan(html.indexOf("report.pdf"))
  })
})
