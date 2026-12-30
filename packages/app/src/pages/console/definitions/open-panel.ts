import { useCallback, useEffect, useRef } from "react"
import { type LinkProps, useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { isKeyTaken } from "../../../shell/console-panel"

/** The row whose panel is open, in the address. */
const OPEN_PARAM = "open"

/** Marks an address its page went to, so closing the panel is a step back. */
interface PageState {
  readonly fromRow?: boolean
}

const ROW_SELECTOR = "a[data-row]"
export const OPEN_ROW_SELECTOR = `${ROW_SELECTOR}[aria-current]`

export interface OpenPanel {
  readonly openId: string | undefined
  readonly close: () => void
  /** What makes a link a row that opens its panel. */
  readonly rowProps: (id: string) => Pick<LinkProps, "to" | "replace" | "state" | "aria-current">
}

/** Which row of a page has its panel open, and the ways to open, change and close it. */
export function useOpenPanel(): OpenPanel {
  const navigate = useNavigate()
  const location = useLocation()
  const [params] = useSearchParams()
  const openId = params.get(OPEN_PARAM) ?? undefined
  const state = location.state as PageState | null

  const close = useCallback(() => {
    if (state?.fromRow) {
      navigate(-1)
      return
    }
    const next = new URLSearchParams(location.search)
    next.delete(OPEN_PARAM)
    navigate({ search: next.toString() }, { replace: true })
  }, [navigate, location.search, state])

  const rowProps = useCallback(
    (id: string) => {
      const next = new URLSearchParams(params)
      next.set(OPEN_PARAM, id)
      return {
        to: { search: next.toString() },
        // The way back from a panel is the page, however many rows were looked at.
        replace: openId !== undefined,
        state: openId === undefined ? ({ fromRow: true } satisfies PageState) : state,
        "aria-current": id === openId || undefined,
        "data-row": "",
      }
    },
    [params, openId, state]
  )

  return { openId, close, rowProps }
}

/**
 * With a panel open, up and down open the row before and after it. Closing it gives the focus back
 * to the row.
 */
export function useRowKeys(open: boolean) {
  // Where the reader is: a page can list what is open twice.
  const lastRow = useRef<HTMLElement>(undefined)

  useEffect(() => {
    const onClick = ({ target }: MouseEvent) => {
      const row = target instanceof Element ? target.closest<HTMLElement>(ROW_SELECTOR) : null
      if (row) lastRow.current = row
    }
    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [])

  const wasOpen = useRef(false)
  useEffect(() => {
    // Not from something else the reader has gone to since.
    if (wasOpen.current && !open && document.activeElement === document.body) {
      lastRow.current?.focus({ preventScroll: true })
    }
    wasOpen.current = open
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
      const target = event.target instanceof Element ? event.target : null
      // In a panel the arrows are for what is focused there, until something is.
      const elsewhere = target?.closest("aside *, [role=tab]") != null
      if (step === 0 || isKeyTaken(event) || elsewhere) return

      const rows = Array.from(document.querySelectorAll<HTMLElement>(ROW_SELECTOR))
      const isOpen = (row: HTMLElement) => row.hasAttribute("aria-current")
      const last = rows.findIndex((row) => row === lastRow.current && isOpen(row))
      let at = last === -1 ? rows.findIndex(isOpen) : last
      if (at === -1) return
      while (rows[at] && isOpen(rows[at])) at += step
      const next = rows[at]
      event.preventDefault()
      next?.focus()
      next?.click()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open])
}
