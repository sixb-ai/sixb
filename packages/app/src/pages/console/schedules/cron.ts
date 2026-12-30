import type { ScheduleMessages } from "./messages"

const NUMBER = /^\d+$/
const EVERY = /^\*\/(\d+)$/

/**
 * A cron expression in words, such as "Every day at 7:00 AM", or null for one that says something
 * less usual: the expression then speaks for itself. Its times are on the clock of its time zone.
 */
export function describeCron(
  expression: string,
  locale: string,
  messages: ScheduleMessages["cron"]
): string | null {
  const [minute = "", hour = "", dayOfMonth = "", month = "", dayOfWeek = ""] = expression
    .trim()
    .split(/\s+/)
  if (month !== "*") return null
  const everyDay = dayOfMonth === "*" && dayOfWeek === "*"

  if (hour === "*") {
    if (!everyDay) return null
    if (minute === "*") return messages.everyMinutes(1)
    const step = stepOf(minute, 60)
    if (step) return messages.everyMinutes(step)
    return NUMBER.test(minute) ? messages.everyHours(1, Number(minute)) : null
  }

  if (!NUMBER.test(minute)) return null
  const hourStep = stepOf(hour, 24)
  if (hourStep) return everyDay ? messages.everyHours(hourStep, Number(minute)) : null

  const hours = hour.split(",")
  if (!hours.every((each) => NUMBER.test(each))) return null
  const list = new Intl.ListFormat(locale, { type: "conjunction" })
  const times = list.format(hours.map((each) => clock(Number(each), Number(minute), locale)))

  if (everyDay) return messages.everyDay(times)
  if (dayOfMonth === "*") {
    if (dayOfWeek === "1-5") return messages.weekdays(times)
    const days = dayOfWeek.split(",")
    return days.every((day) => /^[0-7]$/.test(day))
      ? messages.onDays(list.format(days.map((day) => weekday(Number(day), locale))), times)
      : null
  }
  return dayOfWeek === "*" && NUMBER.test(dayOfMonth)
    ? messages.monthly(Number(dayOfMonth), times)
    : null
}

/** The step of "every n", when it goes round evenly: a 45-minute step runs at :00 and :45. */
function stepOf(field: string, of: number): number | undefined {
  const step = Number(EVERY.exec(field)?.[1])
  return step > 0 && of % step === 0 ? step : undefined
}

function clock(hour: number, minute: number, locale: string): string {
  return new Date(Date.UTC(2026, 0, 1, hour, minute)).toLocaleTimeString(locale, {
    timeStyle: "short",
    timeZone: "UTC",
  })
}

/** Sunday is 0, and 7 too. */
function weekday(day: number, locale: string): string {
  // January 4, 2026 is a Sunday.
  return new Date(Date.UTC(2026, 0, 4 + day)).toLocaleDateString(locale, {
    weekday: "long",
    timeZone: "UTC",
  })
}
