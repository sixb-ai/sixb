import type { Canvas, CanvasItem } from "@sixb/core/artifacts"
import { useEffect, useRef } from "react"

/** What an address says of a canvas: an item selected on it, or a board opened over it. */
export interface CanvasAddress {
  readonly part?: string
  readonly open: boolean
}

/** The item an address opens on: any with a box. An arrow or a text opens the whole canvas. */
export function addressedItem(canvas: Canvas, part: string | undefined): CanvasItem | undefined {
  const item = part ? canvas.items.find((each) => each.id === part) : undefined
  return item && item.type !== "arrow" && item.type !== "text" ? item : undefined
}

/**
 * Keeps the address and the canvas saying the same: `onShown` hears what the reader selects,
 * opens and leaves, and `onAddress` a new address, such as a link pressed beside the canvas.
 *
 * An address this canvas asked for comes back to it a render or more later, by when the reader may
 * have selected something else. It is told apart from a link by what was asked, so it never takes
 * them back.
 */
export function useCanvasAddress({
  address,
  shown,
  onShown,
  onAddress,
}: {
  readonly address: CanvasAddress
  readonly shown: CanvasAddress
  readonly onShown?: (shown: CanvasAddress) => void
  readonly onAddress: (address: CanvasAddress) => void
}) {
  const latest = useRef({ address, shown, onShown, onAddress })
  latest.current = { address, shown, onShown, onAddress }
  const addressKey = keyOf(address)
  const shownKey = keyOf(shown)
  /** The addresses asked for that have yet to come back, the first one first. */
  const asked = useRef<string[]>([])

  const lastAddress = useRef(addressKey)
  useEffect(() => {
    if (lastAddress.current === addressKey) return
    lastAddress.current = addressKey

    const at = asked.current.indexOf(addressKey)
    asked.current = asked.current.slice(at + 1)
    if (at >= 0) return
    asked.current = []
    latest.current.onAddress(latest.current.address)
  }, [addressKey])

  const lastShown = useRef(shownKey)
  useEffect(() => {
    if (lastShown.current === shownKey) return
    lastShown.current = shownKey

    const { address, shown, onShown } = latest.current
    if (!onShown || shownKey === (asked.current.at(-1) ?? keyOf(address))) return
    asked.current.push(shownKey)
    onShown(shown)
  }, [shownKey])
}

function keyOf({ part, open }: CanvasAddress): string {
  return part ? `${open ? "open" : "on"} ${part}` : ""
}
