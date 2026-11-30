import { LakeStorageError } from "@sixb/core/lake-storage"

/**
 * The slice token a branch reaches production's lake routes with, shared by them: asked for once,
 * and again when production answers that it expired, once however many requests it failed.
 */
export class SliceToken {
  private current: Promise<string> | undefined

  constructor(private readonly issue: () => string | Promise<string>) {}

  get(): Promise<string> {
    this.current ??= this.issued()
    return this.current
  }

  /** A token other than `failed`: the one a concurrent renewal got, or a new one. */
  async renew(failed: string): Promise<string> {
    const current = this.current
    const value = current ? await current.catch(() => undefined) : undefined

    if (this.current !== current) return this.get()
    if (value !== undefined && value !== failed) return value

    this.current = this.issued()
    return this.current
  }

  private issued(): Promise<string> {
    const token = Promise.resolve().then(() => this.issue())
    token.catch(() => {
      if (this.current === token) this.current = undefined
    })
    return token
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
   * One request to the route, `target` (encoded, or a query) appended to it, with a fresh token
   * once if the last one expired. Any answer but a second 401 is returned as it is. `body` is called for each attempt.
   */
  async request(
    target: string,
    init: {
      readonly method?: string
      readonly headers?: Readonly<Record<string, string>>
      readonly body?: () => BodyInit
    } = {}
  ): Promise<Response> {
    let token = await this.token.get()
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) token = await this.token.renew(token)

      // Appended, never resolved: a target cannot leave the route.
      const response = await fetch(`${this.url}${target}`, {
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

/**
 * A path relative to a route, each segment percent-encoded once. A path with an empty, `.` or
 * `..` segment is refused: a URL would resolve it out of the route.
 */
export function encodeRoutePath(path: string): string {
  if (!isRoutePath(path)) throw new RoutePathError(`'${path}' is not a path a route serves.`)
  return path.split("/").map(encodeURIComponent).join("/")
}

/** Whether a path names a file under a route: no segment is empty, `.` or `..`. */
export function isRoutePath(path: string): boolean {
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
}

/** A path DuckDB asked for that names no file of the route. */
export class RoutePathError extends Error {
  readonly name = "RoutePathError"
}
