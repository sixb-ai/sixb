import type { CanvaHttp } from "../http"
import { listAll } from "../pagination"
import type { CanvaClient, CanvaFolderItem } from "../types"
import { envelope, page, pathId } from "../validation"

export function createFoldersResource(http: CanvaHttp): CanvaClient["folders"] {
  const resource: CanvaClient["folders"] = {
    async create(input, options) {
      const body = await http.json("POST", "folders", { body: input, signal: options?.signal })

      return envelope(body, "folder")
    },

    async get(folderId, options) {
      return envelope(await http.json("GET", folderPath(folderId), options), "folder")
    },

    async update(folderId, input, options) {
      const body = await http.json("PATCH", folderPath(folderId), {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "folder")
    },

    async delete(folderId, options) {
      await http.empty("DELETE", folderPath(folderId), options)
    },

    async listItems(folderId, options = {}) {
      const { signal, ...query } = options
      const body = await http.json("GET", `${folderPath(folderId)}/items`, { query, signal })

      return page<CanvaFolderItem>(body)
    },

    listAllItems(folderId, options = {}) {
      return listAll((next) => resource.listItems(folderId, next), options)
    },

    async moveItem(input, options) {
      await http.empty("POST", "folders/move", { body: input, signal: options?.signal })
    },
  }

  return resource
}

function folderPath(folderId: string): string {
  return `folders/${pathId(folderId, "folder id")}`
}
