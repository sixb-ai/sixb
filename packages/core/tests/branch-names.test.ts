import { describe, expect, test } from "bun:test"
import { assertBranchName, assertGitBranchName } from "../src/branches"

describe("branch names", () => {
  test("a git branch name of at most 255 bytes is one", () => {
    for (const name of [
      "main",
      "feature/churn",
      "release-2.1",
      "user@host",
      "café/ü",
      "x".repeat(255),
      // 85 characters of two bytes and 85 of one: 255 bytes.
      "é".repeat(85) + "x".repeat(85),
    ]) {
      expect(() => assertBranchName(name)).not.toThrow()
    }
  })

  test("anything git refuses, or longer than 255 bytes, is not", () => {
    for (const name of [
      "",
      "has space",
      "tab\there",
      "line\nbreak",
      "x".repeat(256),
      "é".repeat(128),
      "a..b",
      "a//b",
      "/leading",
      "trailing/",
      "trailing.",
      "-leading",
      ".hidden",
      "feature/.hidden",
      "feature.lock",
      "feature.lock/child",
      "@",
      "a@{b",
      "a~b",
      "a^b",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a\u007fb",
      42,
      undefined,
    ]) {
      expect(() => assertBranchName(name)).toThrow("Invalid branch name")
    }
  })

  test("the caller chooses the error", () => {
    class LakeError extends Error {}
    const refused = (() => {
      try {
        assertBranchName("a b", (message) => new LakeError(`[Lake] ${message}`))
      } catch (error) {
        return error
      }
    })()

    expect(refused).toBeInstanceOf(LakeError)
    expect(String(refused)).toContain('[Lake] Invalid branch name "a b"')
  })

  // A branch's checkout puts its name in a shell command. Without the character set in
  // `assertGitBranchName`, these git branch names reach the sandbox's shell.
  test("a branch a sandbox checks out is also one word to a shell", () => {
    expect(() => assertGitBranchName("feature/invoices-2.1_b")).not.toThrow()

    for (const name of ["feature/$(id)", "a;b", "a'b", "a`b", "a&b", "a|b", "a>b"]) {
      expect(() => assertBranchName(name)).not.toThrow()
      expect(() => assertGitBranchName(name)).toThrow("letters, digits")
    }
    expect(() => assertGitBranchName("a b")).toThrow("Invalid branch name")
  })
})
