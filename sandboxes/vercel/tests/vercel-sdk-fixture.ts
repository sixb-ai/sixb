import { posix } from "node:path"
import { gunzipSync } from "node:zlib"
import { Sandbox as VercelSdkSandbox } from "@vercel/sandbox"
import type { VercelPersistenceOperations } from "../src/vercel-persistence"
import { createVercelSandbox, VercelSandboxFactory } from "../src/vercel-sandbox-factory"

export interface RecordedRequest {
  readonly path: string
  readonly method: string
  readonly body: Record<string, unknown>
}

/** Exercise the installed SDK over a fake transport, not a fake auto-resume implementation. */
export function fixture(setup?: readonly string[]) {
  type Status =
    | "pending"
    | "running"
    | "stopping"
    | "snapshotting"
    | "stopped"
    | "failed"
    | "aborted"
  const requests: RecordedRequest[] = []
  let status: Status = "running"
  let generation = 1
  let exists = false
  // Persistent names are chosen by the caller; ephemeral names are random and learned on create.
  let name = "workspace-1"
  let persistent = true
  let errorStatus = 0
  let errorCode = ""
  let resumeError = false
  let snapshotStatus = "created"
  let snapshotMissing = false
  let networkFails = false
  let networkMissing = false
  let deleteFailure = 0
  let stopGate: Promise<void> | undefined
  let sessionCreatedAt = 1
  let sessionTimeout = 60_000
  const files = new Map<string, Uint8Array>()
  let commandResult:
    | { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
    | undefined
  // Vercel routes each port the sandbox was created with to a subdomain of its own.
  let ports: number[] = []
  const session = () => ({
    id: `session-${generation}`,
    status,
    memory: 2048,
    vcpus: 1,
    region: "iad1",
    runtime: "node24",
    timeout: sessionTimeout,
    requestedAt: 1,
    createdAt: sessionCreatedAt,
    updatedAt: 1,
    cwd: "/vercel/sandbox",
  })
  const named = () => ({
    name,
    persistent,
    status,
    currentSessionId: session().id,
    createdAt: 1,
    updatedAt: 1,
  })
  const response = () => ({
    sandbox: named(),
    session: session(),
    routes: ports.map((port) => ({
      port,
      subdomain: `sb-${port}`,
      url: `https://sb-${port}.vercel.run`,
    })),
  })
  const fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace("/api", "")
      const method = init?.method ?? "GET"
      const body: Record<string, unknown> =
        typeof init?.body === "string" ? JSON.parse(init.body) : {}
      requests.push({ path: `${path}${url.search}`, method, body })
      const failure = (status: number, code: string) =>
        Response.json({ error: { code, message: "provider detail" } }, { status })
      if (path === "/v2/sandboxes" && method === "POST") {
        if (exists) return failure(409, "conflict")
        exists = true
        name = typeof body.name === "string" ? body.name : name
        ports = Array.isArray(body.ports) ? body.ports.map(Number) : []
        return Response.json(response())
      }
      if (path === `/v2/sandboxes/${encodeURIComponent(name)}`) {
        if (method === "DELETE") {
          if (deleteFailure) return failure(deleteFailure, "delete_failed")
          exists = false
          return Response.json({ sandbox: named() })
        }
        if (errorStatus) return failure(errorStatus, errorCode)
        if (!exists) return failure(404, "not_found")
        if (resumeError && url.searchParams.get("resume") === "true") {
          return failure(410, "snapshot_not_found")
        }
        if (url.searchParams.get("resume") === "true" && status === "stopped") {
          generation += 1
          status = "running"
        }
        return Response.json(response())
      }
      if (path.endsWith("/network-policy")) {
        if (networkMissing) return failure(404, "not_found")
        if (networkFails) return failure(400, "invalid_policy")
        return Response.json({ session: session() })
      }
      if (path.endsWith("/stop")) {
        await stopGate
        status = "stopped"
        return Response.json({
          ...response(),
          ...(snapshotMissing
            ? {}
            : {
                snapshot: {
                  id: "snapshot-1",
                  sourceSessionId: session().id,
                  region: "iad1",
                  status: snapshotStatus,
                  sizeBytes: 10,
                  createdAt: 1,
                  updatedAt: 1,
                },
              }),
        })
      }
      if (path.endsWith("/extend-timeout")) {
        sessionTimeout += Number(body.duration)
        return Response.json({ session: session() })
      }
      if (path.endsWith("/fs/write")) {
        // A gzipped tarball, its paths relative to the directory it extracts into.
        if (init?.body instanceof Uint8Array) {
          const root = new Headers(init.headers).get("x-cwd") ?? "/"
          for (const [name, contents] of untar(init.body)) {
            files.set(posix.resolve(root, name), contents)
          }
        }
        return Response.json({})
      }
      if (path.endsWith("/fs/read")) {
        const requested = typeof body.path === "string" ? body.path : ""
        const stored = files.get(requested)
        if (stored === undefined) return new Response("not found", { status: 404 })
        return new Response(Buffer.from(stored), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
      }
      if (path.includes("/cmd")) {
        if (commandResult) {
          // A command run to its end in one request: the command, its output, then how it ended.
          const command = (ended: { readonly exitCode: number | null; durationMs?: number }) =>
            JSON.stringify({
              command: {
                id: `cmd-${requests.length}`,
                name: String(body.command ?? ""),
                args: Array.isArray(body.args) ? body.args : [],
                cwd: String(body.cwd ?? "/vercel/sandbox"),
                sessionId: session().id,
                startedAt: 1,
                ...ended,
              },
            })
          const { exitCode, stdout, stderr } = commandResult
          const lines = [
            command({ exitCode: null }),
            ...(stdout ? [JSON.stringify({ stream: "stdout", data: stdout })] : []),
            ...(stderr ? [JSON.stringify({ stream: "stderr", data: stderr })] : []),
            command({ exitCode, durationMs: 1 }),
          ]
          return new Response(`${lines.join("\n")}\n`, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          })
        }
        return failure(410, "session_stopped")
      }
      throw new Error(`Unexpected SDK request: ${method} ${path}`)
    },
    { preconnect() {} }
  )
  const remote: VercelPersistenceOperations = {
    create: (params) => VercelSdkSandbox.create({ ...params, fetch }),
    get: (params) => VercelSdkSandbox.get({ ...params, fetch }),
  }
  const factory = new VercelSandboxFactory(
    {
      credentials: { token: "test", teamId: "team", projectId: "project" },
      snapshotExpiration: 7 * 24 * 60 * 60 * 1000,
      keepLastSnapshots: { count: 1 },
      env: { DEFAULT_ENV: "current" },
      setup,
    },
    (params) => createVercelSandbox({ ...params, fetch }),
    remote
  )
  return {
    factory,
    requests,
    setStatus: (value: Status) => {
      status = value
    },
    setPersistent: (value: boolean) => {
      persistent = value
    },
    setError: (status: number, code: string) => {
      errorStatus = status
      errorCode = code
    },
    failSnapshot: () => {
      snapshotStatus = "failed"
    },
    expireSnapshot: () => {
      resumeError = true
    },
    omitSnapshot: () => {
      snapshotMissing = true
    },
    failNetwork: () => {
      networkFails = true
    },
    loseNetworkSession: () => {
      networkMissing = true
    },
    failDelete: (status: number) => {
      deleteFailure = status
    },
    gateStop: (gate: Promise<void>) => {
      stopGate = gate
    },
    /** Sessions start now, by the test's clock, with Vercel's 60-second default. */
    startSessionsNow: () => {
      sessionCreatedAt = Date.now()
    },
    setFile: (path: string, contents: Uint8Array | string) => {
      files.set(path, typeof contents === "string" ? new TextEncoder().encode(contents) : contents)
    },
    setCommandResult: (result: {
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
    }) => {
      commandResult = result
    },
  }
}

/** The regular files of a gzipped tarball, as the SDK writes them, by their path in it. */
function untar(gzipped: Uint8Array): Map<string, Uint8Array> {
  const tar = gunzipSync(gzipped)
  const text = (from: number, length: number) =>
    tar
      .subarray(from, from + length)
      .toString("utf-8")
      .replace(/\0.*$/s, "")

  const files = new Map<string, Uint8Array>()
  for (let at = 0; at + 512 <= tar.length; ) {
    const name = text(at, 100)
    if (!name) break

    const prefix = text(at + 345, 155)
    const size = Number.parseInt(text(at + 124, 12).trim() || "0", 8)
    const type = text(at + 156, 1)
    if (type === "" || type === "0") {
      const contents = new Uint8Array(tar.subarray(at + 512, at + 512 + size))
      files.set(prefix ? `${prefix}/${name}` : name, contents)
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}
