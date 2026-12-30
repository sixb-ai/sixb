import { expect, test } from "bun:test"
import { describeCron } from "../src/pages/console/schedules/cron"
import { en, fr } from "../src/pages/console/schedules/messages"

// Some ICU versions put a narrow space before AM and PM.
const plain = (words: string | null) => words?.replace(/\s/g, " ") ?? null

for (const [expression, words] of [
  ["* * * * *", "Every minute"],
  ["*/5 * * * *", "Every 5 minutes"],
  ["0 * * * *", "Every hour"],
  ["15 * * * *", "Every hour, 15 minutes past"],
  ["30 */2 * * *", "Every 2 hours, 30 minutes past"],
  ["0 7 * * *", "Every day at 7:00 AM"],
  ["15 6,18 * * *", "Every day at 6:15 AM and 6:15 PM"],
  ["0 9 * * 1-5", "Monday to Friday at 9:00 AM"],
  ["0 9 * * 1,4", "Every Monday and Thursday at 9:00 AM"],
  ["0 0 * * 7", "Every Sunday at 12:00 AM"],
  ["0 0 1 * *", "On day 1 of the month at 12:00 AM"],
  // Runs at :00 and :45, which "every 45 minutes" would not say.
  ["*/45 * * * *", null],
  ["0 */5 * * *", null],
  ["7 3 * 2 *", null],
  ["0 9 1 * 1", null],
  ["0 9-17 * * *", null],
  ["*/5 9 * * *", null],
  ["*/5 * * * 1", null],
  ["0 9 * * MON", null],
] as const) {
  test(`"${expression}" reads ${words ?? "as it is written"}`, () => {
    expect(plain(describeCron(expression, "en", en.cron))).toBe(words)
  })
}

test("reads in French", () => {
  const inFrench = (expression: string) => plain(describeCron(expression, "fr", fr.cron))
  expect(inFrench("0 7 * * 1,4")).toBe("Chaque lundi et jeudi à 07:00")
  expect(inFrench("*/5 * * * *")).toBe("Toutes les 5 minutes")
})
