import { afterEach, expect, jest, test } from "bun:test"
import type { SixbErrorContext } from "@sixb/core"
import { attachSixbErrorReporter, flushSixbErrors } from "@sixb/core/internal/error-reporting"
import type { DatasetIngestSummary } from "@sixb/core/storage"
import { ingestPass } from "../src/maintenance/passes/ingest-pass"
import { InMemoryJobStorage, JOB_MAX_ATTEMPTS } from "../src/storage/jobs"
import { RUN_LEASE_MS } from "../src/storage/run-claim"

const PROJECT_ID = "ingest-pass"
const MINUTE = 60_000

const signal = new AbortController().signal

afterEach(() => {
  jest.useRealTimers()
})

function summary(
  input: Partial<DatasetIngestSummary> & { datasetId: string }
): DatasetIngestSummary {
  return {
    pendingDeliveries: 1,
    pendingChanges: 1,
    oldestReceivedAt: new Date(),
    flushStartedAt: null,
    request: 0,
    leaseExpiresAt: null,
    failureStreak: 0,
    lastFlushedAt: null,
    rejectedDeliveries: 0,
    ...input,
  }
}

function inboxOf(summaries: readonly DatasetIngestSummary[]) {
  return { summarize: async () => summaries, purgeRejected: async () => {} }
}

/** The keys of the flushes that wait, each claimed once. */
async function waitingFlushes(jobs: InMemoryJobStorage): Promise<string[]> {
  const keys: string[] = []
  for (;;) {
    const job = await jobs.claimNext({ projectId: PROJECT_ID, kinds: ["dataset.ingest.flush"] })
    if (!job) return keys
    keys.push(job.key)
  }
}

// Reproduce: skip the put in `run` (ingest-pass.ts); the waiting dataset gets no job.
test("asks for a flush for each dataset whose deliveries wait with no flush holding it", async () => {
  const jobs = new InMemoryJobStorage()
  const inbox = inboxOf([
    summary({ datasetId: "crm.people", request: 4 }),
    // A flush holds this one: it writes the deliveries itself.
    summary({ datasetId: "crm.orgs", leaseExpiresAt: new Date(Date.now() + MINUTE) }),
    // A lease whose flush has finished and found nothing pending.
    summary({ datasetId: "crm.deals", pendingDeliveries: 0 }),
  ])

  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs,
    inbox,
    reporter: {},
  })
  await pass.run(signal)

  expect(await waitingFlushes(jobs)).toEqual(["crm.people:4"])
})

// Reproduce: key the job by anything but the request in `putIngestFlush`; each pass then adds one.
test("asks for a request's flush again without a second job", async () => {
  const jobs = new InMemoryJobStorage()
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs,
    inbox: inboxOf([summary({ datasetId: "crm.people", request: 4 })]),
    reporter: {},
  })

  await pass.run(signal)
  await pass.run(signal)

  expect(await waitingFlushes(jobs)).toEqual(["crm.people:4"])
})

// Reproduce: drop `replace` from `putIngestFlush`; the failed job holds the request's key, so every
// pass asks for nothing and the changes wait a day for it to be purged.
test("asks again for a flush whose workers were all lost, once its job failed", async () => {
  let now = Date.now()
  const jobs = new InMemoryJobStorage({ now: () => new Date(now) })
  const claim = () => jobs.claimNext({ projectId: PROJECT_ID, kinds: ["dataset.ingest.flush"] })
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs,
    inbox: inboxOf([summary({ datasetId: "crm.people", request: 4 })]),
    reporter: {},
  })
  await pass.run(signal)

  // Each worker dies holding the job. A pass that finds one on it asks for nothing.
  for (let attempt = 1; attempt <= JOB_MAX_ATTEMPTS; attempt += 1) {
    const job = await claim()
    expect(job?.attempt).toBe(attempt)
    await pass.run(signal)
    now += RUN_LEASE_MS
  }
  // The claim past its attempts gives it up.
  const lost = await claim()
  await jobs.retry({ ...lost!, executionToken: lost!.execution.token, error: lost!.givenUp! })
  expect(await claim()).toBeNull()

  await pass.run(signal)
  expect(await claim()).toMatchObject({ key: "crm.people:4", attempt: 1 })
})

// Reproduce: wrap the put in `run` in a catch; the loop then counts storage that refuses the job
// as a pass that worked, and nothing says so.
test("fails the pass when storage refuses the job, for the loop to count and report", async () => {
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs: {
      put: async () => {
        throw new Error("storage offline")
      },
    },
    inbox: inboxOf([summary({ datasetId: "crm.people" })]),
    reporter: {},
  })

  const failure = await pass.run(signal).catch((error) => error)

  expect(failure).toEqual(new Error("storage offline"))
})

// Reproduce: drop `purgeRejected` from `run`; refused deliveries then stay for good.
test("purges the refused deliveries past a week", async () => {
  const purged: number[] = []
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs: new InMemoryJobStorage(),
    inbox: {
      summarize: async () => [],
      purgeRejected: async ({ olderThanMs }) => {
        purged.push(olderThanMs)
      },
    },
    reporter: {},
  })

  await pass.run(signal)

  expect(purged).toEqual([7 * 24 * 60 * MINUTE])
})

// Reproduce: report after asking in `run`; storage that refuses the job then silences the report.
test("reports a stall even when storage refuses the job", async () => {
  const host = {}
  const reports: SixbErrorContext[] = []
  attachSixbErrorReporter(
    host,
    (_error, context) => {
      reports.push(context)
    },
    null
  )
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs: {
      put: async () => {
        throw new Error("storage offline")
      },
    },
    inbox: inboxOf([
      summary({ datasetId: "crm.people", oldestReceivedAt: new Date(Date.now() - 11 * MINUTE) }),
    ]),
    reporter: host,
  })

  await pass.run(signal).catch(() => {})
  await flushSixbErrors(host)

  expect(reports).toEqual([expect.objectContaining({ datasetId: "crm.people" })])
})

// Reproduce: measure the stall from the oldest delivery in `reportStalled`, and the dataset a
// flush drained 2 min ago is reported, then again with each new oldest; drop the lease check, and
// the dataset a flush holds is reported; or drop the `reported` check, and each pass reports.
test("reports a dataset whose changes nothing wrote for 10 minutes, once per stall", async () => {
  jest.useFakeTimers()
  const host = {}
  const reports: SixbErrorContext[] = []
  attachSixbErrorReporter(
    host,
    (_error, context) => {
      reports.push(context)
    },
    null
  )

  const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE)
  const lastFlushedAt = ago(11)
  let looks = 0
  const inbox = {
    purgeRejected: async () => {},
    summarize: async () => {
      looks += 1
      return [
        // Nothing written for 11 minutes. Its oldest delivery changes between passes, the stall
        // does not.
        summary({
          datasetId: "crm.people",
          pendingDeliveries: 3,
          oldestReceivedAt: ago(looks === 1 ? 40 : 30),
          lastFlushedAt,
        }),
        // An old backlog, but a flush completed a batch 2 minutes ago.
        summary({ datasetId: "crm.deals", oldestReceivedAt: ago(40), lastFlushedAt: ago(2) }),
        // A flush holds it.
        summary({
          datasetId: "crm.notes",
          oldestReceivedAt: ago(40),
          leaseExpiresAt: new Date(Date.now() + MINUTE),
        }),
        // Flushes run and fail: the flush reports those itself.
        summary({ datasetId: "crm.orgs", oldestReceivedAt: ago(40), failureStreak: 2 }),
      ]
    },
  }
  const pass = ingestPass({
    projectId: PROJECT_ID,
    jobs: new InMemoryJobStorage(),
    inbox,
    reporter: host,
  })

  await pass.run(signal)
  jest.advanceTimersByTime(MINUTE)
  await pass.run(signal)
  await flushSixbErrors(host)

  expect(looks).toBe(2)
  expect(reports).toEqual([
    expect.objectContaining({
      type: "dataset.ingest.flush.failed",
      projectId: PROJECT_ID,
      datasetId: "crm.people",
      failureStreak: 0,
      pendingDeliveries: 3,
      notificationId: `dataset-ingest:${PROJECT_ID}:crm.people:stalled:${lastFlushedAt.toISOString()}`,
    }),
  ])
})
