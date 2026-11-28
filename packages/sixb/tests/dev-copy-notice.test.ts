import { describe, expect, test } from "bun:test"
import { copyNotice } from "../src/commands/dev-runner"

describe("what sixb dev says of a branch's copy", () => {
  // Red check: in dev-runner.ts, say "its values aren't in the copy" of every type it couldn't
  // check: a projected type's values are in it, as edits.
  test("says what it couldn't check as the copy holds it, then what it migrated", () => {
    const lines = copyNotice({
      skipped: [],
      refusedByDeploy: [],
      unchecked: [
        {
          objectTypeId: "device",
          lines: [
            "device: 'name' changed from string to integer: not checked, the copy can't tell its projection's values from edits.",
          ],
        },
      ],
      migrated: [{ objectTypeId: "job", migrationIds: ["job-gate-code"] }],
    })

    expect(lines).toEqual([
      "Not checked on device: the copy doesn't hold its values as production does.",
      "  device: 'name' changed from string to integer: not checked, the copy can't tell its projection's values from edits.",
      "Migrated on the copy: job, by 'job-gate-code'.",
    ])
  })
})
