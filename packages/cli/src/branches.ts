import { hostname } from "node:os"

/** The machine's name, as production shows it to whoever finds the branch taken. */
export function machineName(): string {
  const name = hostname()
    .replace(/\.local$/, "")
    .trim()
  return (name || "this computer").slice(0, 200)
}

/** How long ago `at` was, in the words a person uses: `just now`, `12 min ago`, `2 h ago`. */
export function age(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes} min ago`

  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} days ago`
}
