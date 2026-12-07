import { describe, expect, test } from "bun:test"
import type { ClaimedJob, JobRef, JobStorage, PutJobInput } from "../storage/jobs"
import { JOB_PURGE_BATCH } from "../storage/jobs/plan"

export interface JobStorageContractSuiteOptions<TStorage extends JobStorage> {
  /** Returns an isolated store for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Moves the store's clock on by `ms`. A store on a clock the test cannot move, such as the
   * database's, moves every time its jobs hold back by `ms` instead.
   */
  readonly elapse: (storage: TStorage, ms: number) => void | Promise<void>
}

const projectId = "jobs-contract"
const kind = "test.index"
const ref = { projectId, kind, key: "a" } as const satisfies JobRef

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

// Time a test's own statements take on a store whose clock runs on. Every wait it checks is longer.
const SLACK_MS = 500

/** Provider-neutral contract for the `jobs` table: the put table, claims, leases and attempts. */
export function runJobStorageContractSuite<TStorage extends JobStorage>(
  label: string,
  options: JobStorageContractSuiteOptions<TStorage>
): void {
  const withJobs = async (body: (jobs: TStorage) => Promise<void>): Promise<void> => {
    const jobs = await options.createStorage()
    try {
      await body(jobs)
    } finally {
      await options.cleanup?.(jobs)
    }
  }

  const put = (jobs: TStorage, payload: PutJobInput["payload"], extra: Partial<PutJobInput> = {}) =>
    jobs.put({ ...ref, payload, ...extra })

  const claim = (jobs: TStorage, kinds: readonly string[] = [kind]) =>
    jobs.claimNext({ projectId, kinds })

  const held = (job: ClaimedJob | null) => {
    if (!job) throw new Error("[JobContract] No job was claimed.")
    return { ...ref, key: job.key, executionToken: job.execution.token }
  }

  describe(`${label} jobs contract`, () => {
    describe("put", () => {
      // Reproduce: return null from `planJobPut` for a replace of an absent key; the ask is dropped.
      test("a key nothing holds gets the job, with replace or without", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await jobs.put({ ...ref, key: "b", payload: { n: 2 }, replace: true })

          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 1 } })
          expect(await jobs.get({ ...ref, key: "b" })).toMatchObject({
            state: "waiting",
            attempt: 0,
            payload: { n: 2 },
          })
        }))

      // Reproduce: let a put without `replace` update a waiting job; the first ask is lost.
      test("a waiting job stays as it is, or takes the replacing job's place", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await put(jobs, { n: 2 })
          expect(await jobs.get(ref)).toMatchObject({ payload: { n: 1 } })

          await put(jobs, { n: 3 }, { replace: true, delayMs: MINUTE })
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 3 } })
          expect(await claim(jobs)).toBeNull()
        }))

      // Reproduce: overwrite a running job's payload on replace; its claim runs a payload it never
      // read, and the newer ask is never run.
      test("a running job keeps its claim, and a replace waits for it to finish", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          const first = await claim(jobs)

          await put(jobs, { n: 2 })
          await put(jobs, { n: 3 }, { replace: true })
          expect(await jobs.get(ref)).toMatchObject({
            state: "running",
            payload: { n: 1 },
            replacement: { payload: { n: 3 } },
          })
          expect(await claim(jobs)).toBeNull()

          // Its end lets the replacement wait, from attempt 0.
          expect(await jobs.complete(held(first))).toBe(true)
          const replaced = await jobs.get(ref)
          expect(replaced).toMatchObject({ state: "waiting", attempt: 0, payload: { n: 3 } })
          expect(replaced?.replacement).toBeUndefined()
          expect(replaced?.finishedAt).toBeUndefined()

          expect(await claim(jobs)).toMatchObject({ attempt: 1, payload: { n: 3 } })
        }))

      // Reproduce: treat a finished job as absent on put; work that just ran runs again.
      test("a job finished within a day stays finished, unless a replace asks for it again", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await jobs.complete(held(await claim(jobs)))

          await put(jobs, { n: 2 })
          expect(await jobs.get(ref)).toMatchObject({ state: "done", payload: { n: 1 } })

          await put(jobs, { n: 3 }, { replace: true })
          expect(await jobs.get(ref)).toMatchObject({
            state: "waiting",
            attempt: 0,
            payload: { n: 3 },
          })
          expect((await jobs.get(ref))?.finishedAt).toBeUndefined()
        }))

      // Reproduce: leave failed jobs out of the replace; a job that failed can never be asked again.
      test("a failed job can be asked for again by a replace", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await failForGood(jobs, options)
          expect(await jobs.get(ref)).toMatchObject({ state: "failed" })

          await put(jobs, { n: 2 })
          expect(await jobs.get(ref)).toMatchObject({ state: "failed", payload: { n: 1 } })

          await put(jobs, { n: 3 }, { replace: true })
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 3 } })
          expect((await jobs.get(ref))?.error).toBeUndefined()
        }))

      // Reproduce: let `replace: "failed"` through for every state in `planJobPut`; the waiting, the
      // running and the done job each lose their place to an ask that only follows up.
      test("a replace of failed jobs takes only a failed job's place", () =>
        withJobs(async (jobs) => {
          const ask = (n: number) => put(jobs, { n }, { replace: "failed" })

          await ask(1)
          await ask(2)
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 1 } })

          const first = await claim(jobs)
          await ask(3)
          expect((await jobs.get(ref))?.replacement).toBeUndefined()

          await jobs.complete(held(first))
          await ask(4)
          expect(await jobs.get(ref)).toMatchObject({ state: "done", payload: { n: 1 } })

          await put(jobs, { n: 5 }, { replace: true })
          await failForGood(jobs, options)
          await ask(6)
          const asked = await jobs.get(ref)
          expect(asked).toMatchObject({ state: "waiting", attempt: 0, payload: { n: 6 } })
          expect(asked?.error).toBeUndefined()
        }))

      // Reproduce: drop the retention from the put; a day-old job holds its key until the purge.
      test("a job finished a day ago is put again, with or without replace", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await jobs.complete(held(await claim(jobs)))

          await options.elapse(jobs, DAY - MINUTE)
          await put(jobs, { n: 2 })
          expect(await jobs.get(ref)).toMatchObject({ state: "done" })

          await options.elapse(jobs, MINUTE)
          await put(jobs, { n: 3 })
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 3 } })
        }))
    })

    describe("claims", () => {
      // Reproduce: drop the `ORDER BY`, or the project or kind filter, from the claim.
      test("a claim takes the oldest ready job of its project and kinds, under a lease", () =>
        withJobs(async (jobs) => {
          await put(jobs, {}, { key: "later", delayMs: 2 * MINUTE })
          await put(jobs, {}, { key: "soon", delayMs: MINUTE })
          await put(jobs, {}, { key: "elsewhere", projectId: "another-project" })
          await put(jobs, {}, { key: "other-kind", kind: "test.render" })

          expect(await claim(jobs)).toBeNull()
          await options.elapse(jobs, 2 * MINUTE)

          const first = await claim(jobs)
          expect(first).toMatchObject({ projectId, kind, key: "soon", attempt: 1 })
          expect(first?.execution.token).toEqual(expect.any(String))
          expect(await jobs.get({ ...ref, key: "soon" })).toMatchObject({
            state: "running",
            execution: first?.execution,
          })

          expect(await claim(jobs)).toMatchObject({ key: "later" })
          expect(await claim(jobs)).toBeNull()
          expect(await claim(jobs, [])).toBeNull()
          expect(await claim(jobs, ["test.render"])).toMatchObject({ key: "other-kind" })
        }))

      // Reproduce: drop the row lock from the PostgreSQL claim; two claims take one job.
      // Reproduce: count from each job's first put, or count other kinds; the orchestrator starts a
      // worker for work its running one is about to take, or for another kind's.
      test("countReady counts the ready jobs of its kinds, and how many have waited", () =>
        withJobs(async (jobs) => {
          await put(jobs, {}, { key: "older" })
          await options.elapse(jobs, MINUTE)
          await put(jobs, {}, { key: "newer" })
          await put(jobs, {}, { key: "other", kind: "test.other" })

          const count = () => jobs.countReady({ projectId, kinds: [kind], waitedMs: 30_000 })
          expect(await count()).toMatchObject([{ size: "small", count: 2, waited: 1 }])

          // A failed attempt waits out its backoff before it counts again.
          const older = await claim(jobs)
          expect(older?.key).toBe("older")
          await jobs.retry({ ...held(older), error: "failed" })
          expect(await count()).toMatchObject([{ count: 1, waited: 0 }])

          await claim(jobs)
          expect(await count()).toEqual([])
        }))

      test("concurrent claims take different jobs", () =>
        withJobs(async (jobs) => {
          await Promise.all(["a", "b", "c"].map((key) => put(jobs, {}, { key })))

          const claims = await Promise.all([1, 2, 3, 4].map(() => claim(jobs)))

          const keys = claims.flatMap((job) => (job ? [job.key] : []))
          expect(keys.sort()).toEqual(["a", "b", "c"])
        }))

      // Reproduce: let `renew` skip the token check, or let a claim take a running job before its
      // lease ends.
      test("a lease is renewed only by its holder, and a lapsed one is the next claim's", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})
          const first = await claim(jobs)

          expect(await jobs.renew(held(first))).toBe(true)
          expect(await jobs.renew({ ...held(first), executionToken: "stale" })).toBe(false)

          await options.elapse(jobs, MINUTE - 1_000)
          expect(await claim(jobs)).toBeNull()

          await options.elapse(jobs, 1_000)
          const second = await claim(jobs)
          expect(second).toMatchObject({ key: "a", attempt: 2 })
          expect(second?.execution.token).not.toBe(first?.execution.token)

          // The first claim can no longer write.
          expect(await jobs.renew(held(first))).toBe(false)
          expect(await jobs.complete(held(first))).toBe(false)
          expect(await jobs.retry({ ...held(first), error: "late" })).toBe(false)
          expect(await jobs.handBack(held(first))).toBe(false)
          expect(await jobs.get(ref)).toMatchObject({ state: "running", attempt: 2 })
        }))

      // Reproduce: count `attempt` down from a lapsed claim's, and a job that kills its worker runs
      // on forever; fail it inside the claim, and its kind never hears why it ended.
      test("a job whose claims all lapsed comes back given up, and its retry fails it", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})
          for (let attempt = 1; attempt <= 5; attempt += 1) {
            const job = await claim(jobs)
            expect(job).toMatchObject({ attempt })
            expect(job?.givenUp).toBeUndefined()
            await options.elapse(jobs, MINUTE)
          }

          const givenUp = await claim(jobs)
          expect(givenUp).toMatchObject({ attempt: 6 })
          expect(givenUp?.givenUp).toContain("stopped 5 times")
          expect(await jobs.retry({ ...held(givenUp), error: givenUp?.givenUp ?? "" })).toBe(true)

          const failed = await jobs.get(ref)
          expect(failed).toMatchObject({ state: "failed", attempt: 6 })
          expect(failed?.error).toContain("stopped 5 times")
          expect(failed?.finishedAt).toBeInstanceOf(Date)
          expect(await claim(jobs)).toBeNull()
        }))

      // Reproduce: claim a lapsed job's own payload while it holds a replacement.
      test("a lapsed job with a replacement is claimed as the replacement, once its time comes", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await claim(jobs)
          await put(jobs, { n: 2 }, { replace: true, delayMs: 2 * MINUTE })

          await options.elapse(jobs, MINUTE)
          expect(await claim(jobs)).toBeNull()
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", payload: { n: 2 } })

          await options.elapse(jobs, MINUTE)
          expect(await claim(jobs)).toMatchObject({ attempt: 1, payload: { n: 2 } })
        }))
    })

    describe("attempts", () => {
      // Reproduce: wait the same delay on every retry, or fail a job before its fifth attempt.
      test("a failed attempt waits one second, doubling, and the fifth fails the job", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})

          for (const [attempt, delayMs] of [
            [1, 1_000],
            [2, 2_000],
            [3, 4_000],
            [4, 8_000],
          ] as const) {
            const job = await claim(jobs)
            expect(job).toMatchObject({ attempt })
            expect(await jobs.retry({ ...held(job), error: `failure ${attempt}` })).toBe(true)
            expect(await jobs.get(ref)).toMatchObject({
              state: "waiting",
              attempt,
              error: `failure ${attempt}`,
            })

            await options.elapse(jobs, delayMs - SLACK_MS)
            expect(await claim(jobs)).toBeNull()
            await options.elapse(jobs, SLACK_MS)
          }

          const last = await claim(jobs)
          expect(await jobs.retry({ ...held(last), error: "failure 5" })).toBe(true)
          const failed = await jobs.get(ref)
          expect(failed).toMatchObject({ state: "failed", attempt: 5, error: "failure 5" })
          expect(failed?.finishedAt).toBeInstanceOf(Date)
          expect(failed?.execution).toBeUndefined()
        }))

      // Reproduce: ignore `delayMs` in the release plan; the retry waits its one-second backoff.
      test("a retry with a delay waits it instead of its backoff, and spends its attempt", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})
          const job = await claim(jobs)

          expect(await jobs.retry({ ...held(job), error: "busy", delayMs: 30_000 })).toBe(true)
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", attempt: 1 })

          await options.elapse(jobs, 30_000 - SLACK_MS)
          expect(await claim(jobs)).toBeNull()
          await options.elapse(jobs, SLACK_MS)
          expect(await claim(jobs)).toMatchObject({ attempt: 2 })
        }))

      // Reproduce: spend the attempt on a hand-back; every deploy uses up an attempt of each job.
      test("a hand-back is ready at once and spends no attempt", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})
          const first = await claim(jobs)

          expect(await jobs.handBack(held(first))).toBe(true)
          expect(await jobs.get(ref)).toMatchObject({ state: "waiting", attempt: 0 })
          expect(await claim(jobs)).toMatchObject({ attempt: 1 })
        }))

      // Reproduce: drop the attempt filter from the claim; a worker already holding work takes a
      // retry into the process that may be the one that killed it.
      test("a claim for first tries leaves a job whose attempt was spent", () =>
        withJobs(async (jobs) => {
          await put(jobs, {})
          await jobs.retry({ ...held(await claim(jobs)), error: "failed" })
          await options.elapse(jobs, MINUTE)

          expect(await jobs.claimNext({ projectId, kinds: [kind], firstTryOnly: true })).toBeNull()
          expect(await jobs.countReady({ projectId, kinds: [kind], waitedMs: 0 })).toMatchObject([
            { count: 1, retries: 1 },
          ])
          expect(await claim(jobs)).toMatchObject({ attempt: 2 })
        }))

      // Reproduce: let `retry` keep the replacement aside; the newer ask waits behind the old one's
      // backoff, or is dropped when it fails.
      test("a replacement waits in the job's place however its claim lets go", () =>
        withJobs(async (jobs) => {
          await put(jobs, { n: 1 })
          await put(jobs, { n: 2 }, { replace: true })
          const retried = await claim(jobs)
          await put(jobs, { n: 3 }, { replace: true })
          await jobs.retry({ ...held(retried), error: "failed" })
          expect(await jobs.get(ref)).toMatchObject({
            state: "waiting",
            attempt: 0,
            payload: { n: 3 },
          })
          expect((await jobs.get(ref))?.error).toBeUndefined()

          const handedBack = await claim(jobs)
          await put(jobs, { n: 4 }, { replace: true })
          await jobs.handBack(held(handedBack))
          expect(await jobs.get(ref)).toMatchObject({
            state: "waiting",
            attempt: 0,
            payload: { n: 4 },
          })
        }))
    })

    // Reproduce: purge every finished job, or another project's; a repeat put the next minute runs
    // the work again.
    test("the purge deletes the project's jobs that finished a day ago, and nothing else", () =>
      withJobs(async (jobs) => {
        await put(jobs, {}, { key: "waiting", delayMs: 2 * DAY })
        await put(jobs, {}, { key: "failed" })
        await failForGood(jobs, options, "failed")

        await put(jobs, {}, { key: "done" })
        await put(jobs, {}, { key: "elsewhere", projectId: "another-project" })
        await jobs.complete(held(await claim(jobs)))
        const elsewhere = await jobs.claimNext({ projectId: "another-project", kinds: [kind] })
        await jobs.complete({ ...held(elsewhere), projectId: "another-project" })

        // The failed job finished a minute before the done one.
        await options.elapse(jobs, DAY - MINUTE)
        expect(await jobs.purge({ projectId })).toBe(1)
        expect(await jobs.get({ ...ref, key: "failed" })).toBeNull()
        expect(await jobs.get({ ...ref, key: "done" })).toMatchObject({ state: "done" })

        await options.elapse(jobs, MINUTE)
        expect(await jobs.purge({ projectId })).toBe(1)
        expect(await jobs.get({ ...ref, key: "done" })).toBeNull()
        expect(await jobs.get({ ...ref, key: "waiting" })).toMatchObject({ state: "waiting" })
        expect(
          await jobs.get({ projectId: "another-project", kind, key: "elsewhere" })
        ).toMatchObject({ state: "done" })
      }))

    // Reproduce: return after the first batch in `purge`; the job past it stays.
    // A thousand jobs through a database pool takes seconds.
    test(
      "the purge deletes past its batch size",
      () =>
        withJobs(async (jobs) => {
          const keys = Array.from({ length: JOB_PURGE_BATCH + 1 }, (_, n) => `done-${n}`)
          await Promise.all(keys.map((key) => put(jobs, {}, { key })))
          await Promise.all(keys.map(async () => jobs.complete(held(await claim(jobs)))))

          await options.elapse(jobs, DAY)
          expect(await jobs.purge({ projectId })).toBe(JOB_PURGE_BATCH + 1)
          expect(await jobs.get({ ...ref, key: `done-${JOB_PURGE_BATCH}` })).toBeNull()
        }),
      30_000
    )
  })
}

/** Fails the key's job for good, through five failed attempts. */
async function failForGood<TStorage extends JobStorage>(
  jobs: TStorage,
  options: JobStorageContractSuiteOptions<TStorage>,
  key: string = ref.key
): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const job = await jobs.claimNext({ projectId, kinds: [kind] })
    if (job?.key !== key) throw new Error(`[JobContract] Claimed '${job?.key}', not '${key}'.`)

    await jobs.retry({ ...ref, key, executionToken: job.execution.token, error: "failed" })
    await options.elapse(jobs, MINUTE)
  }
}
