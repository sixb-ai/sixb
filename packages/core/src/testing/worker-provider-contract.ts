import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { WorkerProvider, WorkerRequest, WorkerSize } from "../workers/provider"

export interface WorkerProviderContractSuiteOptions {
  /** The provider under test, with a stand-in for `sixb` that the two argument lists below run. */
  readonly createProvider: () => WorkerProvider | Promise<WorkerProvider>
  /** The arguments of a stand-in worker that runs until it is retired or stopped, then exits 0. */
  readonly untilStopped: readonly string[]
  /** The arguments of a stand-in worker that exits 0 at once. */
  readonly exitsAtOnce: readonly string[]
  /** The arguments of a stand-in worker that exits 3 at once. */
  readonly failsAtOnce: readonly string[]
  /** How many `small` workers it has room for at once. Omitted, the room test is skipped. */
  readonly room?: number
  /** A size it can never run. Omitted, that test is skipped. */
  readonly tooLarge?: WorkerSize
  /** How long a worker may take to start or exit. Defaults to 5 s. */
  readonly timeoutMs?: number
}

/** What every `WorkerProvider` does, whatever runs its workers. */
export function runWorkerProviderContractSuite(
  label: string,
  options: WorkerProviderContractSuiteOptions
): void {
  const timeoutMs = options.timeoutMs ?? 5_000
  let provider: WorkerProvider
  let requests = 0

  function request(args: readonly string[], size: WorkerSize = "small"): WorkerRequest {
    requests += 1
    return { id: `sync-${String(requests).padStart(4, "0")}`, kind: "sync", size, args }
  }

  async function runningIds(): Promise<string[]> {
    return (await provider.running()).map((worker) => worker.id)
  }

  async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`[WorkerProviderContract] ${what}`)
      await Bun.sleep(20)
    }
  }

  describe(label, () => {
    beforeEach(async () => {
      provider = await options.createProvider()
    })

    afterEach(async () => {
      await provider.close()
    })

    test("start runs the worker it is asked for, and running lists it", async () => {
      const asked = request(options.untilStopped)
      const before = Date.now()
      const worker = await provider.start(asked)

      expect(worker).toMatchObject({ id: asked.id, kind: "sync", size: "small" })
      expect(worker?.startedAt.getTime()).toBeGreaterThanOrEqual(before - 1_000)
      expect(await runningIds()).toEqual([asked.id])
    })

    test("a worker that exits leaves running, and says how it exited", async () => {
      const done = request(options.exitsAtOnce)
      const failed = request(options.failsAtOnce)

      expect(await (await provider.start(done))?.exited).toBe(0)
      expect(await (await provider.start(failed))?.exited).toBe(3)
      await eventually(async () => (await runningIds()).length === 0, "they never left")
    })

    test.skipIf(options.room === undefined)(
      "start returns null once its room is taken",
      async () => {
        const room = options.room ?? 0
        const workers = []
        for (let index = 0; index < room; index += 1) {
          workers.push(await provider.start(request(options.untilStopped)))
        }
        expect(workers.every((worker) => worker !== null)).toBe(true)
        expect(await provider.start(request(options.untilStopped))).toBeNull()
        expect(await runningIds()).toHaveLength(room)
      }
    )

    test.skipIf(options.tooLarge === undefined)(
      "cannotRun says why a size past its budget can never run",
      () => {
        expect(provider.cannotRun("small")).toBeNull()
        expect(provider.cannotRun(options.tooLarge ?? "xlarge")).toEqual(expect.any(String))
      }
    )

    test("retire asks one worker to finish and exit, and it leaves running", async () => {
      const retired = request(options.untilStopped)
      const kept = request(options.untilStopped)
      expect(await provider.start(retired)).not.toBeNull()
      expect(await provider.start(kept)).not.toBeNull()

      await provider.retire(retired.id)
      await provider.retire("not-a-worker")

      await eventually(async () => !(await runningIds()).includes(retired.id), "it never left")
      expect(await runningIds()).toEqual([kept.id])
    })

    test("close stops every worker, and start starts none after it", async () => {
      expect(await provider.start(request(options.untilStopped))).not.toBeNull()
      expect(await provider.start(request(options.untilStopped))).not.toBeNull()

      await provider.close()

      expect(await runningIds()).toEqual([])
      expect(await provider.start(request(options.untilStopped))).toBeNull()
    })
  })
}
