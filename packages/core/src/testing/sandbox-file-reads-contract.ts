import { beforeEach, describe, expect, test } from "bun:test"
import {
  type Sandbox,
  type SandboxFactory,
  SandboxNotRunningError,
  SandboxRequestRefusedError,
} from "../sandboxes"

export interface SandboxFileReadsContractSuiteOptions {
  /** A factory whose sandboxes read files themselves: each has `readFile`. */
  readonly createFactory: () => SandboxFactory | Promise<SandboxFactory>
}

/**
 * Provider-independent contract for `Sandbox.readFile`, which a provider implements when it reads
 * files itself. It needs only `writeFiles` and `stop` besides, so a provider whose commands run
 * nowhere hermetic can still prove its reads.
 */
export function runSandboxFileReadsContractSuite(
  label: string,
  options: SandboxFileReadsContractSuiteOptions
): void {
  describe(label, () => {
    let factory: SandboxFactory

    beforeEach(async () => {
      factory = await options.createFactory()
    })

    /** A sandbox of the factory, destroyed once `use` is done with it. */
    const withSandbox = async (
      use: (sandbox: Sandbox, readFile: NonNullable<Sandbox["readFile"]>) => Promise<void>
    ) => {
      const sandbox = await factory.create()
      try {
        expect(typeof sandbox.readFile).toBe("function")
        await use(sandbox, (sandbox.readFile as NonNullable<Sandbox["readFile"]>).bind(sandbox))
      } finally {
        await sandbox.destroy()
      }
    }

    test("streams back the exact bytes writeFiles wrote", async () => {
      await withSandbox(async (sandbox, readFile) => {
        const path = `${sandbox.workingDirectory}/binary.dat`
        const bytes = new Uint8Array([0x00, 0x01, 0xfe, 0xff, 0x0a, 0x7f])
        await sandbox.writeFiles([{ path, contents: bytes }])

        expect(await bytesOf(await readFile(path))).toEqual(bytes)
      })
    })

    test("resolves a relative path against the working directory", async () => {
      await withSandbox(async (sandbox, readFile) => {
        await sandbox.writeFiles([{ path: "nested/relative.txt", contents: "relative" }])

        expect(await bytesOf(await readFile("nested/relative.txt"))).toEqual(
          new TextEncoder().encode("relative")
        )
      })
    })

    test("resolves to null when nothing is at the path", async () => {
      await withSandbox(async (_sandbox, readFile) => {
        expect(await readFile("missing.txt")).toBeNull()
      })
    })

    test("refuses a relative path that leaves the working directory", async () => {
      await withSandbox(async (_sandbox, readFile) => {
        const error = await readFile("../outside.txt").catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(SandboxRequestRefusedError)
      })
    })

    test("rejects once the sandbox is stopped", async () => {
      await withSandbox(async (sandbox, readFile) => {
        await sandbox.writeFiles([{ path: "kept.txt", contents: "kept" }])
        await sandbox.stop()

        const error = await readFile("kept.txt").catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(SandboxNotRunningError)
      })
    })
  })
}

async function bytesOf(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  expect(stream === null).toBe(false)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
