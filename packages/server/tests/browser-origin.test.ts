import { describe, expect, test } from "bun:test"
import { frameContentSecurityPolicy } from "../src/artifacts/frame"
import {
  isAllowedApiBrowserOrigin,
  resolveApiBrowserAuthContext,
  resolveApiBrowserPolicy,
} from "../src/auth/browser-origin"

function fromOrigin(origin: string): Request {
  return new Request("https://api.example.com/api/auth/session", { headers: { Origin: origin } })
}

describe("API browser policy", () => {
  // A deploy without the app (`services: { app: false }`) starts the API with no browser origin.
  // Regression proof: refuse an empty `allowedOrigins` in resolveApiBrowserPolicy and this throws.
  test("an API serving no app admits only its own origin", () => {
    const policy = resolveApiBrowserPolicy({
      publicOrigin: "https://api.example.com",
      allowedOrigins: [],
    })

    expect(isAllowedApiBrowserOrigin(policy, fromOrigin("https://api.example.com"))).toBe(true)
    expect(isAllowedApiBrowserOrigin(policy, fromOrigin("https://app.example.com"))).toBe(false)
  })

  // Regression proof: drop `origin !== policy.shareOrigin` from isAllowedOrigin and the share
  // domain's page signs in as a member.
  test("admits the share domain's pages for links, never with a member's session", () => {
    const policy = resolveApiBrowserPolicy({
      publicOrigin: "https://api.example.com",
      allowedOrigins: ["https://app.example.com"],
      shareOrigin: "https://share.example.com",
    })

    expect(isAllowedApiBrowserOrigin(policy, fromOrigin("https://share.example.com"))).toBe(true)
    expect(() =>
      resolveApiBrowserAuthContext(policy, fromOrigin("https://share.example.com"))
    ).toThrow("is not allowed")
    expect(resolveApiBrowserAuthContext(policy, fromOrigin("https://app.example.com"))).toEqual({
      browserOrigin: "https://app.example.com",
      returnToOrigin: "https://api.example.com",
    })
  })

  test("refuses a share origin that is the app's or the API's", () => {
    for (const shareOrigin of ["https://api.example.com", "https://app.example.com/"]) {
      expect(() =>
        resolveApiBrowserPolicy({
          publicOrigin: "https://api.example.com",
          allowedOrigins: ["https://app.example.com"],
          shareOrigin,
        })
      ).toThrow("must differ from the app's and the API's")
    }
  })

  test("bases a frame on the domain it was opened through", () => {
    const policy = resolveApiBrowserPolicy({
      publicOrigin: "https://api.example.com",
      allowedOrigins: ["https://app.example.com"],
      shareOrigin: "https://share.example.com",
    })
    const scriptSource = (url: string) =>
      frameContentSecurityPolicy({ policy, request: new Request(url), token: "t" })
        .split("; ")
        .find((directive) => directive.startsWith("script-src"))

    expect(scriptSource("https://share.example.com/api/artifact-frames/t/")).toStartWith(
      "script-src https://share.example.com/api/artifact-frames/t/ "
    )
    expect(scriptSource("https://api.example.com/api/artifact-frames/t/")).toStartWith(
      "script-src https://api.example.com/api/artifact-frames/t/ "
    )
  })
})
