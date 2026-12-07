import { CanvaJobError } from "./errors"
import type { CanvaHttp } from "./http"
import type { CanvaJob, CanvaJobResource, CanvaRequestOptions } from "./types"
import { envelope, integer, invalidResponse, isRecord, type JsonObject, pathId } from "./validation"

/** The polling pace of Canva's own starter kit: 0.5 s, growing by 1.6 each time, up to 10 s. */
const FIRST_DELAY_MS = 500
const DELAY_GROWTH = 1.6
const LONGEST_DELAY_MS = 10_000

const DEFAULT_TIMEOUT_MS = 10 * 60_000

const STATUSES: ReadonlySet<unknown> = new Set(["in_progress", "success", "failed"])

interface JobDefinition<TInput> {
  /** The collection the job is created in and read from, such as `exports`. */
  path: string
  /** How errors name the job, such as `export`. */
  label: string
  /** The property a finished job carries its outcome in, such as `urls`. */
  result: string
  /** Starts the job and returns Canva's answer. */
  start(input: TInput, signal?: AbortSignal): Promise<JsonObject>
}

/** Canva's asynchronous jobs all work alike: create one, then read it until it settles. */
export function createJobResource<TInput, TJob extends CanvaJob, TCompleted extends TJob>(
  http: CanvaHttp,
  definition: JobDefinition<TInput>
): CanvaJobResource<TInput, TJob, TCompleted> {
  const { path, label, result } = definition

  function parse(body: JsonObject): TJob {
    const job = envelope<JsonObject>(body, "job")

    if (typeof job.id !== "string" || !job.id) throw invalidResponse(`the ${label} job has no id`)
    if (!STATUSES.has(job.status)) throw invalidResponse(`the ${label} job has an unknown status`)

    return job as unknown as TJob
  }

  const resource: CanvaJobResource<TInput, TJob, TCompleted> = {
    async create(input, options) {
      return parse(await definition.start(input, options?.signal))
    },

    async get(jobId, options) {
      const id = pathId(jobId, `${label} job id`)

      return parse(await http.json("GET", `${path}/${id}`, { signal: options?.signal }))
    },

    async wait(job, options = {}) {
      const timeoutMs = integer(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, "timeoutMs")
      const deadline = Date.now() + timeoutMs
      const signal = waitSignal(http, options)

      let current = job

      for (let poll = 0; ; poll++) {
        if (current.status === "success") return completed(current)
        if (current.status === "failed") throw failure(current)

        const remainingMs = deadline - Date.now()

        if (remainingMs <= 0)
          throw new CanvaJobError(
            label,
            current.id,
            "timed_out",
            `still in progress after ${timeoutMs} ms.`
          )

        // The last poll lands on the deadline rather than past it.
        const backoffMs = Math.min(FIRST_DELAY_MS * DELAY_GROWTH ** poll, LONGEST_DELAY_MS)
        await sleep(Math.min(backoffMs, remainingMs), signal)

        current = await resource.get(current.id, options)
      }
    },
  }

  function completed(job: TJob): TCompleted {
    const outcome = (job as JsonObject)[result]
    if (outcome === undefined || outcome === null)
      throw invalidResponse(`the successful ${label} job has no "${result}"`)

    return job as TCompleted
  }

  function failure(job: TJob): CanvaJobError {
    const { error } = job as JsonObject
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "unknown"
    const message =
      isRecord(error) && typeof error.message === "string" ? error.message : "Canva gave no reason."

    return new CanvaJobError(label, job.id, code, message)
  }

  return resource
}

function waitSignal(http: CanvaHttp, options: CanvaRequestOptions): AbortSignal {
  return options.signal ? AbortSignal.any([http.signal, options.signal]) : http.signal
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)

    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)

    signal.addEventListener("abort", onAbort, { once: true })
  })
}
