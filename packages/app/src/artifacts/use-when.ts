import { useLocale } from "@sixb/ui/lib/i18n"

/** A moment, as the reader reads it: the time alone today, the date with it before. */
export function useWhen(): (at: string | number) => string {
  const locale = useLocale()
  return (at) => {
    const date = new Date(at)
    const today = date.toDateString() === new Date().toDateString()
    return date.toLocaleString(locale, {
      ...(today ? {} : { month: "short", day: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    })
  }
}
