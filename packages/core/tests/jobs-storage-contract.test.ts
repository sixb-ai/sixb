import { InMemoryJobStorage } from "../src/storage/jobs"
import { runJobStorageContractSuite } from "../src/testing"

const clocks = new WeakMap<InMemoryJobStorage, { offsetMs: number }>()

runJobStorageContractSuite("InMemoryJobStorage", {
  createStorage: () => {
    const clock = { offsetMs: 0 }
    const jobs = new InMemoryJobStorage({ now: () => new Date(Date.now() + clock.offsetMs) })
    clocks.set(jobs, clock)
    return jobs
  },
  elapse: (jobs, ms) => {
    const clock = clocks.get(jobs)
    if (!clock) throw new Error("[Test] Unknown job storage.")
    clock.offsetMs += ms
  },
})
