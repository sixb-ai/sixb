import type { CanvaHttp } from "../http"
import { listAll } from "../pagination"
import type { CanvaClient, CanvaDesignReview } from "../types"
import { envelope, page } from "../validation"
import { designPath } from "./designs"

export function createReviewsResource(http: CanvaHttp): CanvaClient["reviews"] {
  const resource: CanvaClient["reviews"] = {
    async list(options = {}) {
      const { signal, status = "needs_review", ...query } = options
      const body = await http.json("GET", "reviews", { query: { status, ...query }, signal })

      return page<CanvaDesignReview>(body)
    },

    listAll(options = {}) {
      return listAll(resource.list, options)
    },

    async update(designId, input, options) {
      const body = await http.json("PATCH", `${designPath(designId)}/review`, {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "review")
    },
  }

  return resource
}
