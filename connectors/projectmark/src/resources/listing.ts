import type { RestQueryParams } from "@sixb/connector-rest"
import type { ProjectMarkHttp } from "../http"
import { walkPages } from "../pagination"
import type { ProjectMarkListOptions } from "../types"
import { listQuery, MAX_PAGE_SIZE } from "../validation"

export interface ListMethods<TRecord, TOptions extends ProjectMarkListOptions> {
  list(options?: TOptions): Promise<TRecord[]>
  listAll(options?: TOptions): AsyncIterable<TRecord>
}

/**
 * `list` and `listAll` of a paged route. `filters` turns the options a route has of its own into
 * its query parameters.
 */
export function listMethods<
  TRecord extends { id: string | number },
  TOptions extends ProjectMarkListOptions = ProjectMarkListOptions,
>(
  http: ProjectMarkHttp,
  path: string,
  filters: (options: TOptions | undefined) => RestQueryParams = () => ({})
): ListMethods<TRecord, TOptions> {
  const methods: ListMethods<TRecord, TOptions> = {
    async list(options) {
      return http.records<TRecord>("GET", path, {
        query: { ...listQuery(options), ...filters(options) },
      })
    },

    listAll(options) {
      const amount = options?.amount ?? MAX_PAGE_SIZE

      return walkPages(
        (page) => methods.list({ ...options, amount, page } as TOptions),
        amount,
        options?.page
      )
    },
  }

  return methods
}
