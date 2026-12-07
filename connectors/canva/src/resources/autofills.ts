import type { CanvaHttp } from "../http"
import { createJobResource } from "../jobs"
import type { CanvaClient } from "../types"

export function createAutofillsResource(http: CanvaHttp): CanvaClient["autofills"] {
  return createJobResource(http, {
    path: "autofills",
    label: "autofill",
    result: "result",
    start: (input, signal) => http.json("POST", "autofills", { body: input, signal }),
  })
}
