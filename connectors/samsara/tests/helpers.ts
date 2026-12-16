import { type SamsaraConnectorOptions, samsara } from "../src"

export const BASE_URL = "https://api.samsara.com/"

export const CONTEXT = {
  projectId: "demo",
  connectorId: "samsara",
  signal: new AbortController().signal,
}

export interface RecordedCall {
  url: URL
  method: string
  headers: Headers
  body: unknown
}

/** Replaces `fetch`, records every call and answers with `respond`. */
export function recordFetch(respond: (call: RecordedCall, index: number) => Response) {
  const calls: RecordedCall[] = []

  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = {
      url: new URL(String(input)),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body,
    }
    calls.push(call)

    return respond(call, calls.length - 1)
  }) as typeof fetch

  return calls
}

export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers })
}

/** A page of `data`, with a next page at `next` when there is one. */
export function page(data: unknown[], next?: string): Response {
  return json({ data, pagination: { endCursor: next ?? "", hasNextPage: next !== undefined } })
}

/** No pacing by default, so tests run at full speed. */
export function connect(options: Partial<SamsaraConnectorOptions> = {}) {
  return samsara({ token: "token", minDelayMs: 0, ...options }).connect(CONTEXT)
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = []
  for await (const item of items) collected.push(item)

  return collected
}

/** Resolves with the rejection of a promise that is expected to fail. */
export function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("Expected the promise to reject.")
    },
    (error: unknown) => error
  )
}

/** `count` records with ids `first`, `first + 1`, … */
export function rows(first: number, count: number): { id: string }[] {
  return Array.from({ length: count }, (_, index) => ({ id: String(first + index) }))
}
