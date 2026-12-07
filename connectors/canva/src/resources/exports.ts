import type { CanvaHttp } from "../http"
import { createJobResource } from "../jobs"
import type { CanvaClient } from "../types"

export function createExportsResource(http: CanvaHttp): CanvaClient["exports"] {
  return createJobResource(http, {
    path: "exports",
    label: "export",
    result: "urls",
    start: (input, signal) => http.json("POST", "exports", { body: input, signal }),
  })
}
