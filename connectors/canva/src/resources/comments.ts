import type { CanvaHttp } from "../http"
import { listAll } from "../pagination"
import type { CanvaClient, CanvaReply } from "../types"
import { envelope, page, pathId } from "../validation"
import { designPath } from "./designs"

export function createCommentsResource(http: CanvaHttp): CanvaClient["comments"] {
  const resource: CanvaClient["comments"] = {
    async createThread(designId, input, options) {
      const body = await http.json("POST", `${designPath(designId)}/comments`, {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "thread")
    },

    async getThread(designId, threadId, options) {
      return envelope(await http.json("GET", threadPath(designId, threadId), options), "thread")
    },

    async createReply(designId, threadId, input, options) {
      const body = await http.json("POST", `${threadPath(designId, threadId)}/replies`, {
        body: input,
        signal: options?.signal,
      })

      return envelope(body, "reply")
    },

    async getReply(designId, threadId, replyId, options) {
      const path = `${threadPath(designId, threadId)}/replies/${pathId(replyId, "reply id")}`

      return envelope(await http.json("GET", path, options), "reply")
    },

    async listReplies(designId, threadId, options = {}) {
      const { signal, ...query } = options
      const path = `${threadPath(designId, threadId)}/replies`

      return page<CanvaReply>(await http.json("GET", path, { query, signal }))
    },

    listAllReplies(designId, threadId, options = {}) {
      return listAll((next) => resource.listReplies(designId, threadId, next), options)
    },
  }

  return resource
}

function threadPath(designId: string, threadId: string): string {
  return `${designPath(designId)}/comments/${pathId(threadId, "thread id")}`
}
