import { jest } from "bun:test"
import type { ConnectorTokenSource } from "@sixb/core"
import { procore, type ProcoreConnectorOptions } from "../src"

export const CREDENTIALS = { clientId: "client-id", clientSecret: "client-secret" }

export const CONTEXT = {
  projectId: "demo",
  connectorId: "procore",
  signal: new AbortController().signal,
}

export interface RecordedCall {
  url: URL
  method: string
  headers: Headers
  body: unknown
}

/** Replaces `fetch`, records every call and answers with `respond`. */
export function recordFetch(
  respond: (call: RecordedCall, index: number) => Response | Promise<Response>
) {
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

/** The form a request to Procore's sign-in host carried. */
export function form(call: RecordedCall | undefined): Record<string, string> {
  return Object.fromEntries(call?.body instanceof URLSearchParams ? call.body : [])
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

/** A client as a connected user, with the tokens Sixb delivers. */
export function connect(
  options: Partial<ProcoreConnectorOptions> = {},
  tokenSource: ConnectorTokenSource = tokens(),
  signal: AbortSignal = CONTEXT.signal
) {
  return procore({ ...options, auth: { oauth: CREDENTIALS } }).connect({
    ...CONTEXT,
    signal,
    connectionId: "connection-1",
    account: { id: "42", label: "Ada Lovelace" },
    tokenSource,
  })
}

/** A client as the app's service account. */
export function connectServiceAccount(options: Partial<ProcoreConnectorOptions> = {}) {
  return procore({ auth: CREDENTIALS, ...options }).connect(CONTEXT)
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  return Array.fromAsync(items)
}

/** Resolves with the rejection of a promise that is expected to fail. */
export function rejection(promise: unknown): Promise<unknown> {
  return Promise.resolve(promise).then(
    () => {
      throw new Error("Expected the promise to reject.")
    },
    (error: unknown) => error
  )
}

/** Fires timers one after the other until the promise settles. */
export async function runTimers<T>(promise: Promise<T>): Promise<T> {
  let pending = true
  const settled = promise.finally(() => {
    pending = false
  })
  settled.catch(() => {})

  while (pending) {
    await new Promise((resolve) => setImmediate(resolve))
    jest.advanceTimersToNextTimer()
  }

  return settled
}
