import { expect, test } from "bun:test"
import { param } from "../src"
import { sandboxConfig } from "../src/sandboxes/config"
import { captureEnvironment } from "../src/sandboxes/configuration"

test("captures common defaults without retaining caller-owned environment data", () => {
  const options = {
    source: { type: "git" as const, url: "https://example.com/app.git" },
    setup: ["prepare"],
    env: { MODE: "test" },
    network: {
      mode: "restricted" as const,
      allow: [{ name: "source", origin: "https://example.com" }],
    },
  }
  const config = sandboxConfig(options)
  options.setup.push("unexpected")
  options.source.url = "https://other.example.com/app.git"
  options.env.MODE = "changed"
  options.network.allow.length = 0
  expect(config.setup).toEqual(["prepare"])
  expect(config.source?.url).toBe("https://example.com/app.git")
  expect(config.env).toEqual({ MODE: "test" })
  expect(config.network).toMatchObject({
    allow: [{ name: "source", origin: "https://example.com" }],
  })
})

test("rejects ambiguous recipes before registration or provisioning", () => {
  expect(() => sandboxConfig({ params: { id: param("string") } })).toThrow("require a resolve")
  expect(() => sandboxConfig({ setup: [], resolve: () => ({}) })).toThrow("not both")
  expect(() =>
    sandboxConfig({ source: { type: "git", url: "https://secret@example.com" } })
  ).toThrow("credential-free HTTPS")
})

test("captures the auth method without invoking it during configuration", async () => {
  let calls = 0
  const auth = {
    async authorize(): Promise<never> {
      calls += 1
      throw new Error("original auth")
    },
  }
  const config = sandboxConfig({
    source: { type: "git", url: "https://example.com/app.git", auth },
  })
  auth.authorize = async () => {
    throw new Error("replacement auth")
  }
  expect(calls).toBe(0)
  await expect(
    config.source!.auth!.authorize({
      source: { type: "git", url: "https://example.com/app.git" },
      signal: new AbortController().signal,
    })
  ).rejects.toThrow("original auth")
  expect(calls).toBe(1)
})

// A project that still has `auth` beside the source would otherwise run without it. Guard check:
// drop `assertAuthOnSource`.
test("says where `auth` goes when it is not in the source", () => {
  const source = { type: "git" as const, url: "https://example.com/app.git" }
  const auth = { authorize: async () => Promise.reject(new Error("not asked")) }
  const configurations = [
    { source, auth },
    { source, auth: undefined },
    { resolve: () => ({ source }), auth },
  ]
  for (const configuration of configurations) {
    expect(() => sandboxConfig(configuration)).toThrow(
      "[Sixb] A sandbox's `auth` belongs to its source"
    )
  }
  // What `resolve` returns.
  expect(() => captureEnvironment({ source, auth })).toThrow(
    "[Sixb] A sandbox's `auth` belongs to its source"
  )
})
