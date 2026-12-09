import { useEffect, useState } from "react"

// The titles pages ask for, by the order they first rendered in. A parent renders before its
// children and whatever opens later renders after both, so the latest one names the tab: a page
// over its layout, a panel over its page, even when they mount together.
const titles = new Map<number, string>()
let rendered = 0

/**
 * Names the browser tab after what the page shows, followed by the app's name: "Q-881 · Northline".
 * `null`, such as while the name loads, leaves the tab to the title beneath, or the app's name.
 */
export function usePageTitle(title: string | null | undefined): void {
  const [order] = useState(() => rendered++)
  const text = title?.trim()

  useEffect(() => {
    if (!text) return

    titles.set(order, text)
    showTitle()
    return () => {
      titles.delete(order)
      showTitle()
    }
  }, [order, text])
}

/** The app's name, from `metadata.title` in `app/layout.tsx`, which the build writes into the page. */
export function appName(): string {
  if (typeof document === "undefined") return ""
  return document.querySelector<HTMLMetaElement>('meta[name="application-name"]')?.content ?? ""
}

function showTitle(): void {
  const name = appName()
  const page = titles.get(Math.max(...titles.keys()))
  document.title = page && page !== name ? [page, name].filter(Boolean).join(" · ") : name
}
