import type { RestQueryParams } from "@sixb/connector-rest"
import type { SamsaraHttp } from "../http"
import { walkPages } from "../pagination"
import type { SamsaraListMethods, SamsaraPageOptions } from "../types"

/**
 * `list` and `listAll` of a list route. `query` checks a call's options and turns them into the
 * route's query parameters, apart from `after`, which is added here.
 */
export function listMethods<TRecord, TOptions extends SamsaraPageOptions | undefined>(
  http: SamsaraHttp,
  path: string,
  query: (options: TOptions) => RestQueryParams
): SamsaraListMethods<TRecord, TOptions> {
  return {
    async list(options) {
      return http.page<TRecord>(path, { ...query(options), after: options?.after })
    },

    listAll(options) {
      // Checked here, so a bad option throws at the call rather than at the first iteration.
      const params = query(options)

      return walkPages((after) => http.page<TRecord>(path, { ...params, after }), options?.after)
    },
  }
}
