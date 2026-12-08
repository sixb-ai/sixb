import { type ProjectMarkConnectorOptions, projectmark } from "../src"

export const BASE_URL = "https://app.projectmark.com/api/v2/"

export const CONTEXT = {
  projectId: "demo",
  connectorId: "projectmark",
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

export function connect(options: Partial<ProjectMarkConnectorOptions> = {}) {
  return projectmark({ token: "token", ...options }).connect(CONTEXT)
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
  return Array.from({ length: count }, (_, index) => ({ id: `record-${first + index}` }))
}
