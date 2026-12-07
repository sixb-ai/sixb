import type { CanvaHttp } from "../http"
import { createJobResource } from "../jobs"
import type { CanvaClient } from "../types"
import { base64, fileBody } from "../validation"

export function createImportsResource(http: CanvaHttp): CanvaClient["imports"] {
  return createJobResource(http, {
    path: "imports",
    label: "design import",
    result: "result",
    start: (input, signal) =>
      http.upload(
        "imports",
        fileBody(input.file, "The file to import"),
        {
          header: "Import-Metadata",
          value: {
            title_base64: base64(input.title, "The design title"),
            ...(input.mime_type ? { mime_type: input.mime_type } : {}),
          },
        },
        signal
      ),
  })
}

export function createUrlImportsResource(http: CanvaHttp): CanvaClient["urlImports"] {
  return createJobResource(http, {
    path: "url-imports",
    label: "URL design import",
    result: "result",
    start: (input, signal) => http.json("POST", "url-imports", { body: input, signal }),
  })
}

export function createImageToDesignImportsResource(
  http: CanvaHttp
): CanvaClient["imageToDesignImports"] {
  return createJobResource(http, {
    path: "image-to-design-imports",
    label: "image-to-design import",
    result: "result",
    start: (input, signal) => http.json("POST", "image-to-design-imports", { body: input, signal }),
  })
}
