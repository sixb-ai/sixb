import { expect, test } from "bun:test"
import { ProgressWrites } from "../src/progress-writes"

// Removal proof: start every write in `ProgressWrites.start`, and both expectations on `written`
// fail.
test("writes the latest count, one write at a time", async () => {
  const written: number[] = []
  let read = 0
  let endWrite = () => {}
  const writes = new ProgressWrites(() => {
    written.push(read)
    return new Promise((resolve) => (endWrite = resolve))
  })

  for (read = 1; read <= 3; read++) writes.start()
  expect(written).toEqual([1])

  read = 4
  const finished = writes.finish()
  endWrite()
  await Bun.sleep(0)
  expect(written).toEqual([1, 4])

  endWrite()
  await finished
})

test("stops the read once a write failed", async () => {
  const writes = new ProgressWrites(() => Promise.reject(new Error("the run is another's")))

  writes.start()
  await Bun.sleep(0)

  expect(() => writes.start()).toThrow("the run is another's")
  expect(await writes.finish().catch((error) => error)).toBeInstanceOf(Error)
})
