import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CommandResult, RunCommandOptions } from "@sixb/core"
import { LocalSandboxFactory } from "@sixb/sandboxes-local"
import { listHandedSources } from "../src/child-files"
import { endsWhenStopped, SANDBOX_CONTEXT_DIRECTORY } from "../src/run-sandbox"
import {
  listSandboxFiles,
  readSandboxFile,
  readSandboxFiles,
  resolveSandboxPath,
  SandboxFileError,
} from "../src/sandbox-files"
import { AgentFileBudget } from "../src/tools/tool-files"
import { LocalBashSandbox } from "./helpers"

// The scripts run in a real local bash against a temporary directory, so the symlink, escape, and
// size checks are exercised as a sandbox would run them.

let root: string
let outside: string

beforeEach(() => {
  // realpath: on macOS the temporary directory sits behind the /var → /private/var symlink, and
  // the read script compares physical paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), "sixb-sandbox-files-")))
  outside = realpathSync(mkdtempSync(join(tmpdir(), "sixb-sandbox-outside-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

const signal = new AbortController().signal
const handle = () => ({
  sandbox: new LocalBashSandbox(root),
  contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
})

describe("resolveSandboxPath", () => {
  const at = (workingDirectory: string, contextDirectory = SANDBOX_CONTEXT_DIRECTORY) => ({
    sandbox: new LocalBashSandbox(workingDirectory),
    contextDirectory,
  })

  test("resolves relative and absolute paths inside the working directory", () => {
    expect(resolveSandboxPath(at("/workspace"), "out/report.md")).toBe("/workspace/out/report.md")
    expect(resolveSandboxPath(at("/workspace/"), "/workspace/a/../b.txt")).toBe("/workspace/b.txt")
  })

  test("finds the run's files on a computer where a cloud sandbox has them", () => {
    const computer = at("/Users/ava/site", "/tmp/sixb-agent/run-1")
    expect(resolveSandboxPath(computer, ".sixb/agent/out/a.png")).toBe(
      "/tmp/sixb-agent/run-1/out/a.png"
    )
    expect(resolveSandboxPath(computer, "out/a.png")).toBe("/Users/ava/site/out/a.png")
    // Beside a turn's own files, inside the working directory, the path leads where it says.
    const lent = at("/workspace", ".sixb/agent/threads/thr_1")
    expect(resolveSandboxPath(lent, ".sixb/agent/out/a.png")).toBe(
      "/workspace/.sixb/agent/out/a.png"
    )
  })

  test("rejects empty paths, the directory itself, and paths that leave it", () => {
    for (const [path, reason] of [
      ["", "invalid_path"],
      ["a\0b", "invalid_path"],
      [".", "outside_root"],
      ["../etc/passwd", "outside_root"],
      ["/etc/passwd", "outside_root"],
      ["/workspace-other/file", "outside_root"],
    ] as const) {
      expect(() => resolveSandboxPath(at("/workspace"), path), path).toThrow(
        expect.objectContaining({ reason })
      )
    }
  })

  test("also resolves paths in a context directory outside the working directory", () => {
    const handle = at("/home/me/project", "/home/me/.sixb/runs/run-1")
    expect(resolveSandboxPath(handle, "/home/me/.sixb/runs/run-1/attachments/a.pdf")).toBe(
      "/home/me/.sixb/runs/run-1/attachments/a.pdf"
    )
    for (const path of ["/home/me/.sixb/runs/run-2/x", "../.sixb/runs/run-1", "/home/me/.ssh/id"]) {
      expect(() => resolveSandboxPath(handle, path), path).toThrow(
        expect.objectContaining({ reason: "outside_root" })
      )
    }
  })
})

describe("listSandboxFiles", () => {
  test("lists regular files with their sizes, sorted, and never symbolic links", async () => {
    mkdirSync(join(root, "out", "figures"), { recursive: true })
    writeFileSync(join(root, "out", "report.md"), "# Report")
    writeFileSync(join(root, "out", "figures", "chart one.svg"), "<svg/>")
    writeFileSync(join(outside, "secret.txt"), "secret")
    symlinkSync(join(outside, "secret.txt"), join(root, "out", "linked.txt"))

    const listing = await listSandboxFiles(handle(), {
      directory: join(root, "out"),
      maxFiles: 10,
      signal,
      timeoutMs: 10_000,
    })

    expect(listing).toEqual({
      directory: true,
      files: [
        { relativePath: "figures/chart one.svg", sizeBytes: 6 },
        { relativePath: "report.md", sizeBytes: 8 },
      ],
      truncated: false,
    })
  })

  test("refuses output it cannot parse rather than leave a file out", async () => {
    // Reproduce by skipping the line: the listing succeeds without the file.
    const sandbox = new LocalBashSandbox(root)
    sandbox.runCommand = async () => ({
      exitCode: 0,
      stdout: `DIRECTORY\n8\t${Buffer.from("report.md").toString("base64")}\nsize?\tZmlndXJlLnN2Zw==\n`,
      stderr: "",
      durationMs: 1,
    })
    await expect(
      listSandboxFiles(
        { sandbox, contextDirectory: SANDBOX_CONTEXT_DIRECTORY },
        { directory: root, maxFiles: 10, signal, timeoutMs: 10_000 }
      )
    ).rejects.toMatchObject({ reason: "failed" })
  })

  test("stops at the file limit and says so", async () => {
    mkdirSync(join(root, "out"))
    for (const name of ["a", "b", "c"]) writeFileSync(join(root, "out", name), name)

    const listing = await listSandboxFiles(handle(), {
      directory: join(root, "out"),
      maxFiles: 2,
      signal,
      timeoutMs: 10_000,
    })

    expect(listing.files).toHaveLength(2)
    expect(listing.truncated).toBe(true)
  })

  test("lists a missing directory as missing in a login shell whose logout file fails", async () => {
    // A login shell runs ~/.bash_logout when `exit` ends it, under the script's `set -e`: Debian's
    // and Ubuntu's runs `clear_console`, which fails without a terminal. Reproduce by passing
    // ["-lc", script] in place of loginShell(script).args in sandbox-files.ts: the listing fails
    // with "exit 1".
    const home = join(outside, "home")
    mkdirSync(home)
    writeFileSync(join(home, ".bash_logout"), "false\n")
    const sandbox = await new LocalSandboxFactory({ isolation: "none" }).create({
      workingDirectory: root,
    })

    try {
      const listing = await listSandboxFiles(
        { sandbox, env: { HOME: home }, contextDirectory: SANDBOX_CONTEXT_DIRECTORY },
        { directory: join(root, "missing"), maxFiles: 10, signal, timeoutMs: 10_000 }
      )

      expect(listing).toEqual({ directory: false, files: [], truncated: false })
    } finally {
      await sandbox.destroy()
    }
  })
})

describe("readSandboxFile", () => {
  const read = (path: string, maxBytes = 1024) =>
    readSandboxFile(handle(), { path, maxBytes, signal, timeoutMs: 10_000 })

  test("returns a regular file's bytes, and refuses missing files and symbolic links", async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255])
    writeFileSync(join(root, "data.bin"), bytes)
    writeFileSync(join(outside, "secret.txt"), "secret")
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"))

    expect(await read(join(root, "data.bin"))).toEqual(bytes)
    await expect(read(join(root, "missing.txt"))).rejects.toMatchObject({ reason: "not_found" })
    await expect(read(join(root, "link.txt"))).rejects.toMatchObject({ reason: "not_found" })
  })

  test("refuses a file whose parent directory resolves outside the working directory", async () => {
    writeFileSync(join(outside, "secret.txt"), "secret")
    symlinkSync(outside, join(root, "escape"))

    await expect(read(join(root, "escape", "secret.txt"))).rejects.toMatchObject({
      reason: "outside_root",
    })
  })

  test("reads a file in a context directory outside the working directory, and no other", async () => {
    const context = join(outside, "context")
    mkdirSync(join(context, "attachments"), { recursive: true })
    writeFileSync(join(context, "attachments", "a.txt"), "attached")
    writeFileSync(join(outside, "secret.txt"), "secret")
    const elsewhere = { sandbox: new LocalBashSandbox(root), contextDirectory: context }
    const readThere = (path: string) =>
      readSandboxFile(elsewhere, { path, maxBytes: 1024, signal, timeoutMs: 10_000 })

    expect(new TextDecoder().decode(await readThere(join(context, "attachments", "a.txt")))).toBe(
      "attached"
    )
    // Removal proof: check only the working directory in the read script; this read fails.
    await expect(readThere(join(outside, "secret.txt"))).rejects.toMatchObject({
      reason: "outside_root",
    })
  })

  test("refuses a file over the byte limit", async () => {
    writeFileSync(join(root, "large.txt"), "12345")
    const error = await read(join(root, "large.txt"), 4).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SandboxFileError)
    expect(error).toMatchObject({
      reason: "too_large",
      message: "file exceeds the 4-byte limit",
    })
  })
})

/** Runs each command in a local bash, without a login shell, in the given working directory. */

describe("listHandedSources", () => {
  const sources = (contextDirectory: string, paths: readonly string[]) =>
    listHandedSources({
      files: {
        sandbox: async () => ({ sandbox: new LocalBashSandbox(root), contextDirectory }),
        blobStorage: { put: unused, open: unused, stat: unused },
        budget: new AgentFileBudget(),
      },
      paths,
      signal,
    })

  test("hands over the run's files from a context directory outside the working directory", async () => {
    const context = join(outside, "context")
    mkdirSync(join(context, "attachments"), { recursive: true })
    mkdirSync(join(context, "memory"), { recursive: true })
    writeFileSync(join(context, "attachments", "a.txt"), "attached")
    writeFileSync(join(context, "memory", "notes.md"), "memory")
    writeFileSync(join(root, "data.csv"), "a,b")

    expect(
      await sources(context, ["data.csv", join(context, "attachments", "a.txt")])
    ).toMatchObject([
      { path: "data.csv", absolutePath: join(root, "data.csv") },
      { path: "attachments/a.txt", absolutePath: join(context, "attachments", "a.txt") },
    ])
    // Only what the run was given or made: never the rest of its context.
    const refused = await sources(context, [join(context, "memory", "notes.md")]).catch(
      (error: unknown) => error
    )
    expect(refused).toMatchObject({ message: expect.stringContaining("part of the run context") })
  })

  // Guard proof: drop CHECKS_DIRECTORY from child-files.ts's HANDED_RUN_DIRECTORIES; the sheet is
  // refused as run context, and the video guide's reviewer never gets what the publish named.
  test("hands over the contact sheets a publish was checked with, for a reviewer", async () => {
    const sheet = `${SANDBOX_CONTEXT_DIRECTORY}/checks/art_k3m9q2x7tp-r2/frames/contact-sheet-1.jpg`
    mkdirSync(join(root, sheet, ".."), { recursive: true })
    writeFileSync(join(root, sheet), "sheet")

    expect(await sources(SANDBOX_CONTEXT_DIRECTORY, [sheet])).toMatchObject([
      { path: sheet, absolutePath: join(root, sheet) },
    ])
  })
})

function unused(): never {
  throw new Error("Not used by this test.")
}

describe("readSandboxFiles", () => {
  test("reads many files in one command, each in its place, and says why one was not read", async () => {
    // Reproduce by stopping at the first failure: the files after the missing one are lost.
    writeFileSync(join(root, "a.png"), "first")
    writeFileSync(join(root, "big.png"), "x".repeat(32))
    writeFileSync(join(outside, "secret"), "secret")
    symlinkSync(join(outside, "secret"), join(root, "link.png"))
    writeFileSync(join(root, "b.webp"), new Uint8Array([0, 255, 10, 13]))
    const sandbox = new LocalBashSandbox(root)
    const runs: string[] = []
    const run = sandbox.runCommand.bind(sandbox)
    sandbox.runCommand = (command, args, options) => {
      runs.push(command)
      return run(command, args, options)
    }

    const read = await readSandboxFiles(
      { sandbox, contextDirectory: SANDBOX_CONTEXT_DIRECTORY },
      {
        paths: ["a.png", "missing.png", "big.png", "link.png", "b.webp"].map((name) =>
          join(root, name)
        ),
        maxBytes: 16,
        signal,
        timeoutMs: 10_000,
      }
    )

    expect(runs).toHaveLength(1)
    expect(
      read.map((file) =>
        "bytes" in file
          ? [...file.bytes].join(",")
          : `${file.path.slice(root.length)} ${file.error}`
      )
    ).toEqual([
      [..."first"].map((letter) => letter.charCodeAt(0)).join(","),
      "/missing.png not_found",
      "/big.png too_large",
      "/link.png not_found",
      "0,255,10,13",
    ])
  })
})

/** Keeps the first `maxCommandOutput` bytes of a command's streams, as Azure's sandbox does. */
class BoundedOutputSandbox extends LocalBashSandbox {
  readonly maxCommandOutput = 72 * 1024
  readonly outputs: number[] = []
  /** Runs after each command, as another command might between two reads. */
  afterCommand: () => void = () => {}

  override async runCommand(
    command: string,
    args?: readonly string[],
    options?: RunCommandOptions
  ): Promise<CommandResult> {
    const result = await super.runCommand(command, args, options)
    this.outputs.push(result.stdout.length)
    this.afterCommand()
    const kept = this.maxCommandOutput
    if (result.stdout.length <= kept && result.stderr.length <= kept) return result
    return {
      ...result,
      stdout: result.stdout.slice(0, kept),
      stderr: result.stderr.slice(0, kept),
      outputTruncated: true,
    }
  }
}

// Removal proof: drop pieceEnv from the read scripts' environment in sandbox-files.ts; each large
// file then comes back in one command, past what the sandbox keeps, and the reads fail.
describe("a file larger than a command's output holds", () => {
  // Through the wrapper a run's tools get. Removal proof: drop maxCommandOutput from
  // endsWhenStopped in run-sandbox.ts; the reads then fail as they do without pieces.
  const bounded = () => {
    const sandbox = new BoundedOutputSandbox(root)
    const handle = {
      sandbox: endsWhenStopped(sandbox, () => {}),
      contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
    }
    return { sandbox, handle }
  }

  test("is read in pieces, each within what the sandbox keeps", async () => {
    const bytes = new Uint8Array(randomBytes(80_000))
    writeFileSync(join(root, "data.json"), bytes)
    const { sandbox, handle } = bounded()

    const read = await readSandboxFile(handle, {
      path: join(root, "data.json"),
      maxBytes: 1024 * 1024,
      signal,
      timeoutMs: 10_000,
    })

    expect(read).toEqual(bytes)
    // One command finds the size, then 6 KiB pieces, as base64 within 72 KiB less 64 KiB of room,
    // then one takes the digest.
    expect(sandbox.outputs).toHaveLength(1 + Math.ceil(80_000 / 6144) + 1)
    expect(Math.max(...sandbox.outputs)).toBeLessThanOrEqual(sandbox.maxCommandOutput)
  })

  test("is read in pieces from a batch, while the small files share its command", async () => {
    const large = new Uint8Array(randomBytes(20_000))
    writeFileSync(join(root, "a.txt"), "first")
    writeFileSync(join(root, "large.bin"), large)
    writeFileSync(join(root, "b.txt"), "last")
    const { sandbox, handle } = bounded()

    const read = await readSandboxFiles(handle, {
      paths: ["a.txt", "large.bin", "b.txt"].map((name) => join(root, name)),
      maxBytes: 1024 * 1024,
      signal,
      timeoutMs: 10_000,
    })

    expect(read.map((file) => ("bytes" in file ? file.bytes : file.error))).toEqual([
      new TextEncoder().encode("first"),
      large,
      new TextEncoder().encode("last"),
    ])
    expect(sandbox.outputs).toHaveLength(1 + Math.ceil(20_000 / 6144) + 1)
  })

  test("is refused as changed when its size changes between pieces", async () => {
    writeFileSync(join(root, "growing.log"), randomBytes(20_000))
    const { sandbox, handle } = bounded()
    sandbox.afterCommand = () => appendFileSync(join(root, "growing.log"), "more")

    const error = await readSandboxFile(handle, {
      path: join(root, "growing.log"),
      maxBytes: 1024 * 1024,
      signal,
      timeoutMs: 10_000,
    }).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ reason: "changed" })
  })

  // Removal proof: drop the digest check at the end of readSandboxFileInPieces in
  // sandbox-files.ts; the read then returns the old first piece stitched to the new rest.
  test("is refused as changed when it is rewritten at the same size between pieces", async () => {
    writeFileSync(join(root, "data.db"), randomBytes(20_000))
    const { sandbox, handle } = bounded()
    sandbox.afterCommand = () => {
      if (sandbox.outputs.length === 2) writeFileSync(join(root, "data.db"), randomBytes(20_000))
    }

    const error = await readSandboxFile(handle, {
      path: join(root, "data.db"),
      maxBytes: 1024 * 1024,
      signal,
      timeoutMs: 10_000,
    }).catch((caught: unknown) => caught)

    expect(error).toMatchObject({ reason: "changed" })
  })
})
