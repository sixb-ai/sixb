import { afterEach, describe, expect, test } from "bun:test"
import { resolveAuthCookieOptions, shouldUseSecureCookies } from "../src/auth"

const nodeEnv = process.env.NODE_ENV

afterEach(() => {
  process.env.NODE_ENV = nodeEnv
})

const secure = (url: string) =>
  shouldUseSecureCookies(new Request(url), resolveAuthCookieOptions(undefined))

describe("auth cookies", () => {
  // `sixb dev --branch` runs on a developer's loopback with `NODE_ENV=production`: a Secure cookie
  // over plain http there is one the browser never sends back. Guard check: drop the loopback
  // return in `shouldUseSecureCookies` (`auth/cookies.ts`), or match `::1` without its brackets.
  test("are Secure on this machine's own address only over https, whatever NODE_ENV", () => {
    process.env.NODE_ENV = "production"

    for (const origin of [
      "http://localhost:3001",
      "http://app.localhost:3001",
      "http://127.0.0.1:3001",
      "http://[::1]:3001",
    ]) {
      expect(secure(`${origin}/api/auth/session`), origin).toBe(false)
    }
    expect(secure("https://localhost:3001/api/auth/session")).toBe(true)
  })

  test("are Secure elsewhere in production, and over https anywhere", () => {
    process.env.NODE_ENV = "production"
    expect(secure("http://api.shop.example/api/auth/session")).toBe(true)

    process.env.NODE_ENV = "development"
    expect(secure("http://api.shop.example/api/auth/session")).toBe(false)
    expect(secure("https://api.shop.example/api/auth/session")).toBe(true)
  })
})
