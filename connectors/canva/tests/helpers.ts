import type { ConnectorTokenSource } from "@sixb/core"
import { type CanvaConnectorOptions, canva } from "../src"

export const OPTIONS = {
  clientId: "client-id",
  clientSecret: "client-secret",
  scopes: ["design:meta:read", "design:content:read"],
} as const satisfies CanvaConnectorOptions

export const CONTEXT = {
  projectId: "demo",
  connectorId: "canva",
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

export function tokens(
  next: () => string = () => "access",
  invalidate: () => void = () => {}
): ConnectorTokenSource {
  return {
    async get() {
      return { accessToken: next(), invalidate }
    },
  }
}

export function connect(
  options: Partial<CanvaConnectorOptions> = {},
  tokenSource: ConnectorTokenSource = tokens(),
  signal: AbortSignal = CONTEXT.signal
) {
  return canva({ ...OPTIONS, ...options }).connect({
    ...CONTEXT,
    signal,
    connectionId: "connection-1",
    account: { id: "user-1:team-1", label: "Ada" },
    tokenSource,
  })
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
