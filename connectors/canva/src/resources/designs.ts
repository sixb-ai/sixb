import type { CanvaHttp } from "../http"
import { listAll } from "../pagination"
import type { CanvaClient, CanvaDataset, CanvaDesign, CanvaDesignPage } from "../types"
import { envelope, isRecord, page, pathId } from "../validation"

export function createDesignsResource(http: CanvaHttp): CanvaClient["designs"] {
  const resource: CanvaClient["designs"] = {
    async list(options = {}) {
      const { signal, ...query } = options

      return page<CanvaDesign>(await http.json("GET", "designs", { query, signal }))
    },

    listAll(options = {}) {
      return listAll(resource.list, options)
    },

    async get(designId, options) {
      return envelope(await http.json("GET", designPath(designId), options), "design")
    },

    async create(input, options) {
      const body = await http.json("POST", "designs", { body: input, signal: options?.signal })

      return envelope(body, "design")
    },

    async listPages(designId, options = {}) {
      const { signal, ...query } = options
      const body = await http.json("GET", `${designPath(designId)}/pages`, { query, signal })

      return page<CanvaDesignPage>(body).items
    },

    async exportFormats(designId, options) {
      const body = await http.json("GET", `${designPath(designId)}/export-formats`, options)

      return envelope(body, "formats")
    },

    async dataset(designId, options) {
      return dataset(await http.json("GET", `${designPath(designId)}/dataset`, options))
    },
  }

  return resource
}

export function designPath(designId: string): string {
  return `designs/${pathId(designId, "design id")}`
}

/** Canva leaves `dataset` out when a design or brand template has no autofill field. */
export function dataset(body: Record<string, unknown>): CanvaDataset {
  return isRecord(body.dataset) ? (body.dataset as CanvaDataset) : {}
}
