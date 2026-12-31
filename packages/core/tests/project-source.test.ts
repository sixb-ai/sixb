import { describe, expect, test } from "bun:test"
import { captureProjectSource } from "../src/branches/source"

const grant = { requests: [], expiresAt: new Date(0), revoke: async () => {} }

describe("the project's source", () => {
  test("is a repository, and the auth that reads a private one", async () => {
    expect(captureProjectSource({ repository: "acme/shop" })).toEqual({ repository: "acme/shop" })

    // Its method is called on the project's own object. Guard check: drop `bind` from
    // `captureSourceAuth`.
    const auth = {
      grant,
      async authorize() {
        return this.grant
      },
    }
    const source = captureProjectSource({ repository: "acme/shop", auth })
    const input = {
      source: { type: "git", url: "https://github.com/acme/shop.git" },
      signal: new AbortController().signal,
    } as const
    expect(await source.auth?.authorize(input)).toBe(grant)
  })

  // A project whose variable is unset, or that forgot to call `githubApp`, hears of it at startup.
  test("refuses an auth that authorizes nothing, and options it does not know", () => {
    for (const auth of [null, {}, "token", () => {}]) {
      expect(() => captureProjectSource({ repository: "acme/shop", auth })).toThrow(
        "[Sixb] source.auth must have an `authorize` function"
      )
    }
    expect(() => captureProjectSource({ repository: "acme/shop", path: "app" })).toThrow(
      "[Sixb] source takes the project's `repository`"
    )
    expect(() => captureProjectSource({ repository: " " })).toThrow("source.repository must name")
  })
})
