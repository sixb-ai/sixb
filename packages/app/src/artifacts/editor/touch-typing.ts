import { useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import type { Editor } from "./core/editor"
import { Selection } from "./core/state"

/** A touch this soon after the page last scrolled is what stopped it. */
const SCROLLING_MS = 120

/** What a tap acts on rather than types into: a picture, an embedded artifact, a control. */
const NOT_WORDS = ".sixb-editor-figure-frame, button, input, label"

/** Whether the reader points with a finger, whose every tap on an editor raises a keyboard. */
function underAFinger(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches
}

/**
 * Typing into a document on a touch screen. An element that can be typed into takes the focus,
 * and raises the keyboard, for any touch that lands on it, the one that stops a scroll among them.
 * So there the document can be typed into only from a tap on its words, which puts the caret where
 * it landed, until the keyboard is put away. With a mouse it always can.
 *
 * Returns whether it can be typed into now, and what a click on it calls.
 */
export function useTouchTyping(
  editor: Editor | null,
  scroller: HTMLElement | null,
  editable: boolean
): { readonly typing: boolean; readonly tap: (event: MouseEvent) => void } {
  const [tapped, setTapped] = useState(false)
  const finger = underAFinger()
  // What the touch that a click ends was for, as it began: the click comes too late to tell.
  const spent = useRef(false)

  useEffect(() => {
    if (!scroller || !finger) return
    let scrolledAt = Number.NEGATIVE_INFINITY
    const onScroll = () => {
      scrolledAt = performance.now()
    }
    const onTouchStart = () => {
      // It stops the page, or lets go of the words selected.
      const selection = document.getSelection()
      spent.current =
        performance.now() - scrolledAt < SCROLLING_MS || (!!selection && !selection.isCollapsed)
    }
    scroller.addEventListener("scroll", onScroll, { passive: true })
    scroller.addEventListener("touchstart", onTouchStart, { passive: true })
    return () => {
      scroller.removeEventListener("scroll", onScroll)
      scroller.removeEventListener("touchstart", onTouchStart)
    }
  }, [scroller, finger])

  // The keyboard put away leaves the focus nowhere; a menu or a field of the editor's takes it.
  useEffect(() => {
    if (!tapped) return
    let timer = 0
    const onFocusOut = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const focused = document.activeElement
        if (!focused || focused === document.body) setTapped(false)
      })
    }
    document.addEventListener("focusout", onFocusOut)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("focusout", onFocusOut)
    }
  }, [tapped])

  const tap = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null
    if (!editor || !editable || !finger || spent.current) return
    if (!target || !editor.view.dom.contains(target) || target.closest(NOT_WORDS)) return

    const at = editor.view.posAtCoords({ left: event.clientX, top: event.clientY })
    const figure = target.closest("figcaption")?.closest(".sixb-editor-figure")
    // Now, not as React gets to it: iOS raises the keyboard only for a focus given during the tap.
    flushSync(() => setTapped(true))
    editor.setEditable(true)
    if (figure) {
      figure.querySelector("textarea")?.focus()
      return
    }
    if (at) {
      const { tr, doc } = editor.state
      editor.dispatch(tr.setSelection(Selection.near(doc.resolve(at.pos))))
    }
    editor.focus()
  }

  return { typing: editable && (!finger || tapped), tap }
}
