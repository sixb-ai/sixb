import type { CanvaHttp } from "../http"
import { listAll } from "../pagination"
import type { CanvaBrandTemplate, CanvaClient } from "../types"
import { envelope, page, pathId } from "../validation"
import { dataset } from "./designs"

export function createBrandTemplatesResource(http: CanvaHttp): CanvaClient["brandTemplates"] {
  const resource: CanvaClient["brandTemplates"] = {
    async list(options = {}) {
      const { signal, ...query } = options

      return page<CanvaBrandTemplate>(await http.json("GET", "brand-templates", { query, signal }))
    },

    listAll(options = {}) {
      return listAll(resource.list, options)
    },

    async get(brandTemplateId, options) {
      const body = await http.json("GET", brandTemplatePath(brandTemplateId), options)

      return envelope(body, "brand_template")
    },

    async dataset(brandTemplateId, options) {
      const path = `${brandTemplatePath(brandTemplateId)}/dataset`

      return dataset(await http.json("GET", path, options))
    },

    async publish(input, options) {
      const body = await http.json("POST", "brand-templates", {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "brand_template")
    },
  }

  return resource
}

function brandTemplatePath(brandTemplateId: string): string {
  return `brand-templates/${pathId(brandTemplateId, "brand template id")}`
}
