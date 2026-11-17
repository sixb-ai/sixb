import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { offerToMoveToApplications } from "../src/shell/applications"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** An app run from its disk image, by someone who answers `answer`. */
async function runFromDiskImage(answer: () => boolean) {
  const dir = await mkdtemp(join(tmpdir(), "sixb-applications-"))
  tempDirs.push(dir)
  const asked: boolean[] = []
  return {
    asked,
    app: {
      isInApplications: () => false,
      ask: async () => {
        const answered = answer()
        asked.push(answered)
        return answered
      },
      move: () => true,
      declinedFile: join(dir, "declined"),
    },
  }
}

describe("moving to Applications", () => {
  // Guard check: return nothing from a move, and the copy on its way out opens a window.
  test("says the app moved, so this copy doesn't start", async () => {
    const { app } = await runFromDiskImage(() => true)

    expect(await offerToMoveToApplications(app)).toBe(true)
  })

  test("starts this copy when macOS doesn't move it", async () => {
    const { app } = await runFromDiskImage(() => true)

    expect(await offerToMoveToApplications({ ...app, move: () => false })).toBe(false)
  })

  // Guard check: drop the file written on a no, and the next launch asks again.
  test("asks someone who says no once", async () => {
    const { app, asked } = await runFromDiskImage(() => false)

    expect(await offerToMoveToApplications(app)).toBe(false)
    expect(await offerToMoveToApplications(app)).toBe(false)
    expect(asked).toEqual([false])
  })

  test("still opens the app when asking fails", async () => {
    const { app } = await runFromDiskImage(() => {
      throw new Error("no display")
    })
    const error = spyOn(console, "error").mockImplementation(() => {})
    try {
      expect(await offerToMoveToApplications(app)).toBe(false)
    } finally {
      error.mockRestore()
    }
  })
})
