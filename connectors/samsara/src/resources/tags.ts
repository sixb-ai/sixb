import type { SamsaraHttp } from "../http"
import type { SamsaraLimitedPageOptions, SamsaraTag, SamsaraTagsResource } from "../types"
import { pageSize } from "../validation"
import { listMethods } from "./listing"

export function createTagsResource(http: SamsaraHttp): SamsaraTagsResource {
  return listMethods<SamsaraTag, SamsaraLimitedPageOptions | undefined>(
    http,
    "tags",
    (options) => ({
      limit: pageSize(options?.limit),
    })
  )
}
