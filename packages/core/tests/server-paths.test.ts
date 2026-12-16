import { describe, expect, test } from "bun:test"
import { isSixbServerPath } from "../src/http/server-paths"

describe("isSixbServerPath", () => {
  test.each([
    ["/api", true],
    ["/api/project", true],
    ["/api/webhooks/stripe/hook", true],
    ["/ws", true],
    ["/ws/events", true],
    ["/auth", true],
    ["/auth/session", true],
    ["/docs", true],
    ["/docs/json", true],
    ["/health", true],
    ["/ready", true],
    ["/%61pi/project", true],
    ["/api%2Fproject", true],
    ["/api/%E0", true],
    ["/", false],
    ["/objects/Customer/1", false],
    ["/s/secret-link", false],
    ["/api-docs", false],
    ["/healthz", false],
    ["/__sixb/assets/logo.svg", false],
  ])("%s -> %s", (pathname, expected) => {
    expect(isSixbServerPath(pathname)).toBe(expected)
  })
})
