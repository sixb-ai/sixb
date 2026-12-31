import { describe, expect, test } from "bun:test"
import { InMemoryBlobStorage } from "@sixb/core"
import { createFileContentResponse } from "../src/files/content"

const SANDBOXED = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

describe("file content helpers", () => {
  // The header is the last check before a browser reads the bytes, so it re-parses the type
  // instead of trusting it. Regression proof: send `fileRef.mediaType` verbatim and decide `inline`
  // with `startsWith("image/")` again; the lists then go out inline, as sent.
  test("serves one canonical type, inline only from an exact list, and never runs script", async () => {
    const blobStorage = new InMemoryBlobStorage()
    const stored = await blobStorage.put({ body: new TextEncoder().encode("file bytes") })

    for (const [mediaType, contentType, disposition] of [
      ["image/png", "image/png", "inline"],
      ["IMAGE/PNG", "image/png", "inline"],
      ["Text/Plain; Charset=UTF-8", "text/plain;charset=UTF-8", "inline"],
      ["text/plain;charset=windows-1252", "text/plain;charset=windows-1252", "inline"],
      // What a browser uploads names no charset, and showing it without one garbles its accents.
      ["text/plain", "text/plain;charset=utf-8", "inline"],
      ["text/markdown", "text/markdown;charset=utf-8", "inline"],
      ["application/json", "application/json", "inline"],
      ["image/tiff", "image/tiff", "attachment"],
      ["image/svg+xml", "image/svg+xml", "attachment"],
      ["Image/SVG+XML; charset=utf-8", "image/svg+xml;charset=utf-8", "attachment"],
      ["text/html", "text/html", "attachment"],
      ["application/xhtml+xml", "application/xhtml+xml", "attachment"],
      ["text/xml", "text/xml", "attachment"],
      ["video/x-msvideo", "video/x-msvideo", "attachment"],
      ["image/png,text/html", "application/octet-stream", "attachment"],
      ["image/png, text/html", "application/octet-stream", "attachment"],
      [" image/png", "application/octet-stream", "attachment"],
      ["", "application/octet-stream", "attachment"],
      [undefined, "application/octet-stream", "attachment"],
    ] as const) {
      // Asking for `inline` explicitly cannot lift a type off the list.
      for (const requested of [undefined, "inline"] as const) {
        const response = await createFileContentResponse({
          blobStorage,
          fileRef: {
            ...stored,
            fileName: "file",
            ...(mediaType === undefined ? {} : { mediaType }),
          },
          disposition: requested,
        })
        const label = `${mediaType} (${requested ?? "default"})`
        expect(response?.headers.get("content-type"), label).toBe(contentType)
        expect(response?.headers.get("content-disposition"), label).toStartWith(`${disposition};`)
        expect(response?.headers.get("content-security-policy"), label).toBe(SANDBOXED)
        expect(response?.headers.get("x-content-type-options"), label).toBe("nosniff")
      }
    }
  })

  // Chrome's player page loads the file again as media, and stays empty in a sandboxed page.
  // Reproduce by serving video under the sandboxed policy and opening it in Chrome: the player
  // shows no picture, and the console says the media load was blocked.
  test("serves the video and sound browsers play inline, able to play and never to run script", async () => {
    const blobStorage = new InMemoryBlobStorage()
    const stored = await blobStorage.put({ body: new TextEncoder().encode("media bytes") })

    for (const [mediaType, served] of [
      ["video/mp4", "video/mp4"],
      ["Video/WebM", "video/webm"],
      ["audio/mpeg", "audio/mpeg"],
      ["audio/wav", "audio/wav"],
      // What macOS names an M4A file: under its own name, a browser downloads it.
      ["audio/x-m4a", "audio/mp4"],
    ]) {
      const response = await createFileContentResponse({
        blobStorage,
        fileRef: { ...stored, fileName: "clip", mediaType },
      })
      expect(response?.headers.get("content-type"), mediaType).toBe(served)
      expect(response?.headers.get("content-disposition"), mediaType).toStartWith("inline;")
      expect(response?.headers.get("content-security-policy"), mediaType).toBe(
        "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'"
      )
      expect(response?.headers.get("x-content-type-options"), mediaType).toBe("nosniff")
    }
  })

  // Chrome's PDF viewer does not render in a sandboxed page.
  test("keeps PDFs out of the sandbox while still blocking script", async () => {
    const blobStorage = new InMemoryBlobStorage()
    const stored = await blobStorage.put({ body: new TextEncoder().encode("%PDF test") })

    const response = await createFileContentResponse({
      blobStorage,
      fileRef: { ...stored, mediaType: "Application/PDF" },
    })

    expect(response?.headers.get("content-type")).toBe("application/pdf")
    expect(response?.headers.get("content-disposition")).toStartWith("inline;")
    expect(response?.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'"
    )
  })
})
