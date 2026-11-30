import { LakeStorageError } from "@sixb/core/lake-storage"

/**
 * The slice token a branch reaches production's lake routes with, shared by them: asked for once,
 * and again when production answers that it expired.
 */
export class SliceToken {
  private current: Promise<string> | undefined

  constructor(private readonly issue: () => string | Promise<string>) {}

  get(renew: boolean): Promise<string> {
    if (renew || this.current === undefined) {
      const token = Promise.resolve().then(() => this.issue())
      this.current = token
      token.catch(() => {
        if (this.current === token) this.current = undefined
      })
    }
    return this.current
  }
}

/** One of production's lake routes, as a branch reaches it with its slice token. */
export class ProductionRoute {
  readonly url: string

  constructor(
    url: string,
    private readonly token: SliceToken,
    name: string
  ) {
    const parsed = new URL(url)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new LakeStorageError(
        `[SixbDuckLake] ${name} must be production's HTTPS route; got '${url}'.`
      )
    }
    this.url = parsed.href.endsWith("/") ? parsed.href : `${parsed.href}/`
  }

  /**
   * One request to the route, `target` relative to it, with a fresh token once if the last one
   * expired. Any answer but a second 401 is returned as it is. `body` is called for each attempt.
   */
  async request(
    target: string,
    init: {
      readonly method?: string
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: () => BodyInit
    } = {}
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token.get(attempt > 0)
      const response = await fetch(new URL(target, this.url), {
        method: init.method ?? "GET",
        headers: { ...init.headers, authorization: `Bearer ${token}` },
        ...(init.body ? { body: init.body() } : {}),
        redirect: "error",
      })
      if (response.status !== 401) return response

      await response.body?.cancel()
      if (attempt > 0) {
        const message =
          "Production refused the branch's lake token. Open the branch again from production to get a new one."
        console.error(`[SixbDuckLake] ${message}`)
        throw new LakeStorageError(`[SixbDuckLake] ${message}`)
      }
    }
  }
}

/** A path relative to a route, each segment percent-encoded once. */
export function encodeRoutePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/")
}
