import type { CanvaHttp } from "../http"
import { createJobResource } from "../jobs"
import type { CanvaClient } from "../types"

export function createResizesResource(http: CanvaHttp): CanvaClient["resizes"] {
  return createJobResource(http, {
    path: "resizes",
    label: "resize",
    result: "result",
    start: (input, signal) => http.json("POST", "resizes", { body: input, signal }),
  })
}
