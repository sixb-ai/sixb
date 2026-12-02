// While something is dragged over the editor, a line where it would land: between two blocks, or
// as a caret in text. As ProseMirror's drop cursor (MIT) draws it.

import type { Editor, EditorPlugin, PluginView } from "./editor"
import type { EditorState } from "./state"
import { dropPoint } from "./transform"
import type { EditorView } from "./view"

interface Box {
  left: number
  right: number
  top: number
  bottom: number
}

/** Draws the line in `className`'s element, `width` pixels thick, in the text's color. */
export function dropCursorPlugin(options: { className: string; width?: number }): EditorPlugin {
  return { view: (editor) => new DropCursor(editor.view, options.className, options.width ?? 1) }
}

class DropCursor implements PluginView {
  private cursorPos: number | null = null
  private element: HTMLElement | null = null
  private timeout: ReturnType<typeof setTimeout> | undefined
  private lastDragEvent: DragEvent | null = null
  private readonly listeners: readonly [string, (event: Event) => void][]

  constructor(
    private readonly view: EditorView,
    private readonly className: string,
    private readonly width: number
  ) {
    this.listeners = [
      ["dragover", (event) => this.dragOver(event as DragEvent)],
      ["dragend", () => this.scheduleRemoval(20)],
      ["drop", () => this.scheduleRemoval(20)],
      ["dragleave", (event) => this.dragLeave(event as DragEvent)],
    ]
    for (const [name, listener] of this.listeners) view.dom.addEventListener(name, listener)
  }

  update(_editor: Editor, previous: EditorState): void {
    if (this.cursorPos === null || previous.doc === this.view.state.doc) return

    // The document changed under the drag: where the drop lands may have moved with it.
    const target = this.lastDragEvent ? this.target(this.lastDragEvent) : this.cursorPos
    if (target === this.cursorPos) this.draw()
    else this.setCursor(target)
  }

  destroy(): void {
    clearTimeout(this.timeout)
    this.setCursor(null)
    for (const [name, listener] of this.listeners) this.view.dom.removeEventListener(name, listener)
  }

  private dragOver(event: DragEvent): void {
    if (!this.view.editable) return
    this.lastDragEvent = event
    const target = this.target(event)
    if (target === null) return
    this.setCursor(target)
    this.scheduleRemoval(5000)
  }

  private dragLeave(event: DragEvent): void {
    if (this.view.dom.contains(event.relatedTarget as globalThis.Node | null)) return
    this.setCursor(null)
  }

  /** Where a drop at the pointer would go: the nearest place the dragged content fits. */
  private target(event: DragEvent): number | null {
    const found = this.view.posAtCoords({ left: event.clientX, top: event.clientY })
    if (!found) return null
    const slice = this.view.dragging?.slice
    return (slice && dropPoint(this.view.state.doc, found.pos, slice)) ?? found.pos
  }

  private scheduleRemoval(delay: number): void {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => this.setCursor(null), delay)
  }

  private setCursor(pos: number | null): void {
    if (pos === this.cursorPos) return
    this.cursorPos = pos
    if (pos !== null) {
      this.draw()
      return
    }
    this.lastDragEvent = null
    this.element?.remove()
    this.element = null
  }

  private draw(): void {
    const pos = this.cursorPos
    const parent = this.view.dom.offsetParent as HTMLElement | null
    if (pos === null || !parent) return

    const $pos = this.view.state.doc.resolve(pos)
    const isBlock = !$pos.parent.inlineContent
    const box = (isBlock && this.blockBox(pos)) || this.inlineBox(pos)

    if (!this.element) {
      this.element = parent.appendChild(document.createElement("div"))
      this.element.className = this.className
      this.element.style.cssText = "position: absolute; z-index: 50; pointer-events: none;"
    }
    this.element.classList.toggle("is-block", isBlock)

    // A static body places it against the page itself, not against the body's box.
    const page = parent === document.body && getComputedStyle(parent).position === "static"
    const frame = parent.getBoundingClientRect()
    const left = page ? -window.scrollX : frame.left - parent.scrollLeft
    const top = page ? -window.scrollY : frame.top - parent.scrollTop
    this.element.style.left = `${box.left - left}px`
    this.element.style.top = `${box.top - top}px`
    this.element.style.width = `${box.right - box.left}px`
    this.element.style.height = `${box.bottom - box.top}px`
  }

  /** A horizontal line across the block before or after `pos`, halfway between when both exist. */
  private blockBox(pos: number): Box | null {
    const $pos = this.view.state.doc.resolve(pos)
    const before = $pos.nodeBefore
    const after = $pos.nodeAfter
    if (!before && !after) return null

    const node = this.view.nodeDOM(pos - (before ? before.nodeSize : 0)) as HTMLElement | null
    if (!node?.getBoundingClientRect) return null
    const rect = node.getBoundingClientRect()

    let y = before ? rect.bottom : rect.top
    const next = before && after ? (this.view.nodeDOM(pos) as HTMLElement | null) : null
    if (next?.getBoundingClientRect) y = (y + next.getBoundingClientRect().top) / 2

    const half = this.width / 2
    return { left: rect.left, right: rect.right, top: y - half, bottom: y + half }
  }

  /** A vertical caret at `pos`, in text. */
  private inlineBox(pos: number): Box {
    const coords = this.view.coordsAtPos(pos)
    const half = this.width / 2
    return {
      left: coords.left - half,
      right: coords.left + half,
      top: coords.top,
      bottom: coords.bottom,
    }
  }
}
