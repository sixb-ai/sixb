import type {
  DocumentData,
  DocumentQueryResult,
  DocumentReads,
  DocumentTree,
} from "./document-data"

/**
 * The runtime the frame injects before anything else in an entry's `<head>`. It is served as this
 * function's own source, `(${frameRuntime})(${documentData})`, so it imports nothing but types and
 * names nothing outside itself: the protocol string and the keys repeat what `protocol.ts`
 * declares, and a test holds the two together. Its tag names the layout, `data-sixb-layout`.
 *
 * In every layout it applies the theme the app sends, then fires `sixb:theme` on the window for
 * what draws its own colors; answers the app's requests; and tells the app about the links the
 * reader follows, to other artifacts or to web pages, for the app to open them, the words of the
 * buttons they press, and where its `<sixb-embed>` boxes are, for the app to draw them over the
 * frame. A deck it also lays out: every `section.slide` is a 1280×720 slide, shown one at a time
 * scaled to fit, or all at once in a grid. The URL's fragment can open it at a slide, and with
 * `sixb-fill` show that slide alone filling the frame, as a thumbnail or an embed does; it tells
 * the app about keys and picks in the overview. A page scrolls as it is: it reports the embeds
 * near its view as it scrolls, and its height as it changes.
 *
 * A designed document scrolls as a page does, as one sheet of its paper (`data-sixb-paper`). With
 * `sixb-pages` it is cut into pages instead, once its fonts and images have loaded: its nodes move
 * onto sheets as tall as the paper's content box, in order, and only what straddles a sheet's end
 * is split, continuing on the next. Each part of the document is on one sheet, so links,
 * selection, find and focus work on every page as on any web page. An image that loads after the
 * cut has it cut again. It reports how many pages it made. `sixb-section=<slug>` opens it at the
 * heading publishing named so.
 *
 * Its fields and repeated elements show live data, as `documentData`, which the runtime is given,
 * walks them: once it has read the object that holds the document and the queries they name, as
 * the reader, from the document as published, before it is cut into pages; and again, cut anew,
 * whenever one of those changes. Opened on its own, it reads them as `sixb.query` does. Served for
 * editing, it shows what is written in them, which takes no typing.
 *
 * It gives every layout `window.sixb.state`, where a page keeps JSON values for its reader: each
 * call is a message the app answers, and the app keeps the values. Opened on its own, with no app
 * around it, as the layout check opens a page, the values live in memory until it closes.
 *
 * And `window.sixb.query(name)`, which reads one of the version's queries as the reader: the app
 * runs it and answers with the query route's JSON. Opened on its own, it reads
 * `__sixb/queries/<name>.json` beside the runtime instead, where the layout check serves what the
 * query returned for the Agent's requester.
 *
 * When the objects a query reads change, the app reads it again and tells the frame, which fires
 * `sixb:query` on the window with `detail.name`, for the page to call `sixb.query(name)` again.
 * Opened on its own, nothing tells it: the rows the check served are all there is.
 *
 * A canvas's board served for editing has each static element marked with its address
 * (`data-sixb-at`), its kind (`data-sixb-edit`) and a text's words hashed (`data-sixb-text`), as
 * `annotateBoard` writes them. While the app has editing on, a click picks an element instead of
 * following it, the frame reports what the reader points at and picks, and a text element takes
 * the reader's typing, each change posted as its words. What a script built, or a text whose words
 * a script rewrote, is reported as scripted and takes nothing. What others change arrives as
 * patches, element by element; the one the reader is typing in takes its own once they leave it,
 * so their caret stays. What editing reports goes through the port the app hands over with its
 * first `edit` request, taken before the page's scripts run: they cannot post on it. Once it holds
 * that port, the frame also sends the reader's pinches, ⌘-wheel turns and ⌘ +, − and 0 through
 * it, for the app to zoom the opened board instead of the browser zooming everything.
 *
 * A board running on the canvas is handed its port with `canvas` instead: the reader uses its page
 * in place, and the frame sends through the port what moves the canvas, their wheel turns unless
 * the page scrolls them, a finger's drag, Space held to drag, and the zooming above, and the words
 * of what they press, for the canvas to follow the arrow they label.
 *
 * A designed document served for editing may be handed its editor with `editor`: the script the
 * app sends runs once, leaving a start function the runtime takes at once, and is handed the port
 * that came with the request and the body, which it edits in place. From then on a click on a link
 * places the caret rather than following it.
 */
export function frameRuntime(data?: () => DocumentData): void {
  const PROTOCOL = "sixb-frame/1"
  /** Where the editor's script leaves its start, as the app's frame editor names it. */
  const EDITOR_GLOBAL = "__sixbFrameEditor"
  const WIDTH = 1280
  const HEIGHT = 720
  const KEYS = [
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "PageUp",
    "PageDown",
    "Home",
    "End",
    " ",
    "Escape",
  ]
  /** What a page may keep, as `ARTIFACT_STATE_LIMITS` says: refused here before it is sent. */
  const MAX_KEY_LENGTH = 128
  const MAX_VALUE_BYTES = 65536
  /** A query's name, as `isArtifactQueryName` says: refused here before it is sent. */
  const QUERY_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
  /** The longest words a press reports, an arrow's label's, as `ARTIFACT_LIMITS` says. */
  const MAX_LABEL_LENGTH = 120
  /** What `annotateBoard` marks a board's elements with. */
  const AT = "data-sixb-at"
  const KIND = "data-sixb-edit"
  const WORDS = "data-sixb-text"
  const MAX_EDIT_LABEL = 80
  /** A comment's bubble, its tip where the pin goes, as the canvas draws it. */
  const COMMENT_CURSOR =
    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'%3E%3Cpath d='M3 21V11a8 8 0 1 1 8 8H3z' fill='%23111' stroke='white' stroke-width='1.5' stroke-linejoin='round'/%3E%3C/svg%3E\") 3 21, crosshair"
  /**
   * How picking shows: editing, a dashed line around what the pointer is over and a solid one
   * around what is picked, under a bubble pointer when commenting. One blue whatever the
   * page or the theme, as a design tool's selection is, so it shows on light and dark alike.
   */
  const EDITING_CSS = [
    "[data-sixb-editing] [data-sixb-hover] { outline: 1px dashed #0a84ff; outline-offset: 2px; }",
    "[data-sixb-editing] [data-sixb-picked] { outline: 2px solid #0a84ff; outline-offset: 2px; }",
    "[data-sixb-editing] [contenteditable] { cursor: text; }",
    `[data-sixb-commenting], [data-sixb-commenting] * { cursor: ${COMMENT_CURSOR} !important; }`,
    "[data-sixb-commenting] [data-sixb-hover] { outline: 2px dashed #0a84ff; outline-offset: 3px; }",
    "[data-sixb-commenting] [data-sixb-picked] { outline: 2px solid #0a84ff; outline-offset: 3px; }",
  ].join(" ")
  /**
   * A board running on the canvas: the page takes no touch gesture of its own, which the canvas
   * takes instead, and its scrolling never carries on to the app around it.
   */
  const CANVAS_CSS =
    "html { overscroll-behavior: none; } html, html * { touch-action: none !important; }"
  const root = document.documentElement
  // Only set while the runtime itself runs, so kept for what reads it later.
  const script = document.currentScript as HTMLScriptElement | null
  const layout = script?.getAttribute("data-sixb-layout") ?? "deck"
  const deck = layout === "deck"
  const designed = layout === "document"
  const start = new URLSearchParams(window.location.hash.slice(1))
  if (deck) {
    root.classList.add("sixb-deck")
    root.dataset.mode = start.has("sixb-fill") ? "fill" : "slide"
  }
  /** A designed document's paper, `[width, height, top, right, bottom, left]` in pixels. */
  const paper = (script?.getAttribute("data-sixb-paper") ?? "")
    .split(" ")
    .map(Number)
    .filter((value) => Number.isFinite(value) && value >= 0)
  const hasPaper = paper.length === 6 && (paper[0] ?? 0) > 0 && (paper[1] ?? 0) > 0
  const paged = designed && hasPaper && start.has("sixb-pages")
  if (designed) {
    root.classList.add("sixb-document")
    if (hasPaper) {
      const [width, height, top, right, bottom, left] = paper
      root.style.setProperty("--sixb-paper-width", `${width}px`)
      root.style.setProperty("--sixb-paper-height", `${height}px`)
      root.style.setProperty("--sixb-paper-margin-top", `${top}px`)
      root.style.setProperty("--sixb-paper-margin-right", `${right}px`)
      root.style.setProperty("--sixb-paper-margin-bottom", `${bottom}px`)
      root.style.setProperty("--sixb-paper-margin-left", `${left}px`)
    }
    if (paged) root.classList.add("sixb-pages")
  }
  let current = Number(start.get("sixb-slide")) || 1

  const slides = (): HTMLElement[] =>
    Array.from(document.querySelectorAll<HTMLElement>("section.slide"))
  const post = (message: Record<string, unknown>) =>
    window.parent.postMessage({ protocol: PROTOCOL, ...message }, "*")

  /** A link's address resolved against the page, when it is a web page's: `http:` or `https:`. */
  const webAddress = (href: string): string | null => {
    try {
      const url = new URL(href, document.baseURI)
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null
    } catch {
      return null
    }
  }

  /** The scale that fits a slide in the window, and the one that fits a column of the grid. */
  const fit = () => {
    const columns = window.innerWidth < 720 ? 2 : window.innerWidth < 1100 ? 3 : 4
    const gap = 16
    // A slide keeps a margin around it, so its edge reads against the stage; filled or presented,
    // it has none.
    const margin =
      root.dataset.mode === "fill" || root.dataset.mode === "present"
        ? 0
        : Math.min(32, window.innerWidth * 0.04)
    root.style.setProperty(
      "--sixb-scale",
      String(
        Math.min(
          (window.innerWidth - margin * 2) / WIDTH,
          (window.innerHeight - margin * 2) / HEIGHT
        )
      )
    )
    root.style.setProperty("--sixb-columns", String(columns))
    root.style.setProperty(
      "--sixb-overview-scale",
      String((window.innerWidth - gap * (columns + 1)) / columns / WIDTH)
    )
  }

  /**
   * The embeds to draw over the frame, once an animation frame, when they move: the shown slide's
   * in a deck; in a page, those within a screen of its view, so a long page mounts what is near.
   */
  let reported = ""
  let reporting = false

  /** Each element's own id, for the app to keep what it draws there as others come and go. */
  const ids = new WeakMap<Element, number>()
  let lastId = 0
  const idOf = (element: Element): number => {
    const known = ids.get(element)
    if (known !== undefined) return known

    lastId += 1
    ids.set(element, lastId)
    return lastId
  }

  const reportEmbeds = () => {
    if (reporting || root.dataset.mode === "fill") return
    reporting = true
    requestAnimationFrame(() => {
      reporting = false
      const scale = deck ? Number(root.style.getPropertyValue("--sixb-scale")) || 1 : 1
      const scope = deck
        ? root.dataset.mode === "overview"
          ? undefined
          : slides()[current - 1]
        : document
      const near = (rect: DOMRect) =>
        deck || (rect.bottom > -window.innerHeight && rect.top < window.innerHeight * 2)
      const embeds = Array.from(scope?.querySelectorAll("sixb-embed[src]") ?? []).flatMap(
        (element) => {
          const id = idOf(element)
          const rect = element.getBoundingClientRect()
          return near(rect)
            ? [
                {
                  id,
                  address: (element.getAttribute("src") ?? "").trim(),
                  rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
                  scale,
                },
              ]
            : []
        }
      )
      const next = JSON.stringify(embeds)
      if (next === reported) return
      reported = next
      post({ event: "embeds", params: { embeds } })
    })
  }

  // ── A designed document's pages ─────────────────────────────────────

  /** Break values that start a new page. */
  const PAGE_BREAKS = ["page", "left", "right", "recto", "verso"]
  /** What is never split, even when it is taller than a page: it is cut off at the page's edge. */
  const ATOMIC = new Set(["img", "svg", "picture", "video", "canvas", "math", "sixb-embed", "tr"])
  /** What a table repeats, or holds besides its rows: never all a page shows of it. */
  const TABLE_PARTS = new Set(["thead", "colgroup", "caption"])
  /** Scripts written without spaces between words. */
  const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
  /** What a page breaks before or after but not inside, unless it is taller than a page. */
  const WHOLE = new Set([
    ...ATOMIC,
    ...TABLE_PARTS,
    "figure",
    "pre",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
  ])

  /** The pages, scaled down to fit a frame narrower than the paper, never up. */
  const fitPages = () => {
    const width = paper[0] ?? 0
    const room = window.innerWidth - 32
    root.style.setProperty("--sixb-zoom", String(width > room ? Math.max(0.2, room / width) : 1))
  }

  /**
   * Gives every sheet the background the document gives its body, as its one sheet has: its text's
   * color was chosen for it. The body's own is the stage while it is cut into pages, so it is read
   * with that rule lifted, which no frame is drawn in between. A body with none leaves them white.
   */
  const paintPaper = () => {
    if (!document.body) return
    root.setAttribute("data-sixb-unstaged", "")
    const { background, backgroundColor, backgroundImage } = getComputedStyle(document.body)
    root.removeAttribute("data-sixb-unstaged")

    const bare = backgroundImage === "none" && backgroundColor === "rgba(0, 0, 0, 0)"
    if (bare) root.style.removeProperty("--sixb-paper-background")
    else root.style.setProperty("--sixb-paper-background", background)
  }

  /** The body as it was before it was last cut into pages, which cutting again starts from. */
  let uncut: Node | null = null
  /** How many cuts were asked for: only the latest is made. */
  let cuts = 0

  /**
   * Cuts the pages again from `from`, the body as it is to be shown, once its images and fonts have
   * settled. Until then nothing shows, never one long column, and the reader keeps their place. A
   * cut asked for while one waits replaces it.
   */
  const cutAgain = async (from: Node) => {
    const cut = ++cuts
    const { scrollX, scrollY } = window
    uncut = from
    root.removeAttribute("data-sixb-pages")
    document.body.replaceChildren(...Array.from(from.cloneNode(true).childNodes))
    await settled()
    if (cut !== cuts) return
    paginate()
    window.scrollTo(scrollX, scrollY)
    reportSize()
    reportEmbeds()
  }

  let recutting = false
  /** Cuts the pages again once an image or a font that came late has loaded: once a frame. */
  const recut = () => {
    if (recutting) return
    recutting = true
    requestAnimationFrame(() => {
      recutting = false
      if (uncut) void cutAgain(uncut)
    })
  }

  /**
   * Cuts the body into pages, each a sheet of the paper holding its own part of the document. Its
   * nodes move onto the sheets in order, and only what straddles a page's end is split: a text at
   * the last word that fits, an element into itself, which keeps what fits, and a shallow copy of it
   * that continues on the next page. Nothing is shown twice, so links, selection, find and focus
   * work as they do on any page.
   */
  const paginate = () => {
    const body = document.body
    uncut = body.cloneNode(true)
    // Measured as the paper is, not as it is scaled to fit.
    root.style.removeProperty("--sixb-zoom")
    const [width = 0, height = 0, top = 0, right = 0, bottom = 0, left = 0] = paper
    const contentWidth = Math.max(1, width - left - right)
    const contentHeight = Math.max(1, height - top - bottom)

    // Every style is read before any node moves, the body laid out as wide as a page's content.
    const flow = document.createElement("div")
    flow.className = "sixb-flow"
    flow.style.width = `${contentWidth}px`
    flow.append(...Array.from(body.childNodes))
    body.replaceChildren(flow)
    const breaksBefore = new Set<Node>()
    const breaksAfter = new Set<Node>()
    const whole = new Set<Node>()
    const keepWithNext = new Set<Node>()
    const tall = new Set<Node>()
    const hidden = new Set<Node>()
    const read = Array.from(flow.querySelectorAll("*"), (element) => ({
      element,
      style: getComputedStyle(element),
      rect: element.getBoundingClientRect(),
    }))
    const rects = new Map(read.map(({ element, rect }) => [element, rect]))
    for (const { element, style, rect } of read) {
      if (PAGE_BREAKS.includes(style.breakBefore)) breaksBefore.add(element)
      if (PAGE_BREAKS.includes(style.breakAfter)) breaksAfter.add(element)
      if (WHOLE.has(element.localName) || style.breakInside.startsWith("avoid")) whole.add(element)
      if (/^h[1-6]$/.test(element.localName) || style.breakAfter.startsWith("avoid")) {
        keepWithNext.add(element)
      }
      if (rect.height > contentHeight) tall.add(element)
      if (style.display === "none") hidden.add(element)
    }
    // Columns side by side, a grid or flex row of one line, are not cut child by child: what
    // follows the first column sits beside it, not after it.
    for (const { element, style } of read) {
      if (!/flex|grid/.test(style.display)) continue
      const children = Array.from(element.children).flatMap((child) => {
        const rect = rects.get(child)
        return rect && rect.height > 0 ? [rect] : []
      })
      const [lead, ...beside] = children
      if (lead && beside.length > 0 && beside.every((rect) => rect.top < lead.bottom)) {
        whole.add(element)
      }
    }
    pinColumns(flow)
    // A list numbered down from its length says so, so a page that continues it can count on.
    for (const list of Array.from(flow.querySelectorAll("ol[reversed]:not([start])"))) {
      if (list instanceof HTMLOListElement) list.start = list.querySelectorAll(":scope > li").length
    }

    const pages = document.createElement("div")
    pages.className = "sixb-pages"
    body.replaceChildren(pages)

    /** The content box of the sheet being filled. */
    let content = document.createElement("div")
    /** The first thing on it that shows, once there is one. */
    let first: Node | null = null
    /** Whether it starts where the page before ran out, rather than at a forced break. */
    let continued = false
    /** Whether what was placed last breaks the page after it. */
    let breakNext = false
    /** Whether the page being filled ended at a forced break, rather than running out. */
    let forced = false

    const newPage = (startsContinued: boolean) => {
      const sheet = document.createElement("article")
      sheet.className = "sixb-paper"
      content = document.createElement("div")
      content.className = "sixb-paper-content"
      sheet.append(content)
      pages.append(sheet)
      first = null
      continued = startsContinued
      breakNext = false
    }

    const fits = () => content.scrollHeight <= content.clientHeight
    /** Whether `node` shows nothing of its own: white space, what is hidden, a table's header. */
    const blank = (node: Node) =>
      node instanceof Text
        ? !node.data.trim()
        : !(node instanceof Element) || hidden.has(node) || TABLE_PARTS.has(node.localName)
    const shown = (node: Node) => {
      if (!first && !blank(node)) first = node
    }

    /**
     * Whether a line cannot break between the characters `before` and `after`: inside a word, but
     * not beside Chinese or Japanese, which break between any two characters.
     */
    const joined = (before: string, after: string) =>
      /\S/.test(before) && /\S/.test(after) && !UNSPACED.test(before) && !UNSPACED.test(after)

    /** The block `node` is a line of: its nearest ancestor that is not laid out inline. */
    const blockOf = (node: Node): Element | null => {
      let at = node.parentElement
      while (at && at !== content && getComputedStyle(at).display.startsWith("inline")) {
        at = at.parentElement
      }
      return at === content ? null : at
    }

    /** How many lines of its own text `block` shows: its text's boxes, a line where they stack. */
    const lines = (block: Element) => {
      const rects: DOMRect[] = []
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (blockOf(node) !== block) continue
        const range = document.createRange()
        range.selectNodeContents(node)
        rects.push(...Array.from(range.getClientRects()).filter((rect) => rect.height > 0))
      }
      let count = 0
      let bottom = Number.NEGATIVE_INFINITY
      for (const rect of rects.sort((a, b) => a.top - b.top)) {
        if (rect.top >= bottom - 1) count += 1
        bottom = rect.top >= bottom - 1 ? rect.bottom : Math.max(bottom, rect.bottom)
      }
      return count
    }

    /** The fewest lines a block leaves at a page's foot, or takes to the next: CSS's, or two. */
    const least = (block: Element, side: "orphans" | "widows") =>
      Number.parseInt(getComputedStyle(block)[side], 10) || 2

    /** The longest start of `words`, up to `most` characters, that `holds` once `text` shows it. */
    const longest = (text: Text, words: string, most: number, holds: () => boolean) => {
      let low = 0
      let high = most
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        text.data = words.slice(0, middle)
        if (holds()) low = middle
        else high = middle - 1
      }
      return low
    }

    /** `end`, moved back to where a line may break. */
    const atBreak = (words: string, end: number) => {
      let at = end
      while (at > 0 && joined(words[at - 1] ?? "", words[at] ?? " ")) at -= 1
      return at
    }

    /**
     * The words of `text` that fit stay; the rest goes on the next page. It breaks between words,
     * or within one only when it is wider than the page, and takes at least the block's widows of
     * lines along. At the top of a page what fits stays however little it is, so every page holds
     * something.
     */
    const splitText = (text: Text): Text | null => {
      const words = text.data
      const block = blockOf(text)
      const total = block ? lines(block) : 0
      const low = longest(text, words, words.length, fits)
      let end = atBreak(words, low)
      if (end === 0 && !first) end = low || words.length
      if (block && end > 0 && end < words.length) {
        text.data = words.slice(0, end)
        const most = total - least(block, "widows")
        if (lines(block) > most && most > 0) {
          end =
            atBreak(
              words,
              longest(text, words, end, () => lines(block) <= most)
            ) || end
        }
      }
      // Never between the halves of a character outside the Basic Multilingual Plane.
      if (end > 0 && end < words.length && /[\uDC00-\uDFFF]/.test(words[end] ?? "")) end -= 1
      text.data = words.slice(0, end)
      if (end > 0) shown(text)
      if (end >= words.length) return null
      forced = false
      if (end === 0) {
        text.remove()
        text.data = words
        return text
      }
      return document.createTextNode(words.slice(end))
    }

    /** What continues `element` on the next page: a shallow copy, its numbering carried on. */
    const continuation = (element: Element): Element => {
      const next = element.cloneNode(false) as Element
      next.removeAttribute("id")
      next.removeAttribute("name")
      next.setAttribute("data-sixb-continued", "")
      element.setAttribute("data-sixb-split", "")
      if (breaksAfter.has(element)) breaksAfter.add(next)
      // What runs on is as tall: it is cut child by child, not laid out whole to find out.
      if (tall.has(element)) tall.add(next)
      if (element instanceof HTMLOListElement && next instanceof HTMLOListElement) {
        const placed = element.querySelectorAll(":scope > li:not([data-sixb-split])").length
        next.start = element.reversed ? element.start - placed : element.start + placed
      }
      // A table repeats its columns and its header on each page it runs onto, without their ids.
      if (element instanceof HTMLTableElement) {
        for (const part of [element.querySelector(":scope > colgroup"), element.tHead]) {
          if (!part) continue
          const copy = part.cloneNode(true) as Element
          for (const named of [copy, ...Array.from(copy.querySelectorAll("[id], [name]"))]) {
            named.removeAttribute("id")
            named.removeAttribute("name")
          }
          next.append(copy)
        }
      }
      return next
    }

    /**
     * Places `node` at the end of `parent`, on the page being filled, split when it straddles the
     * page's end. Returns what goes on the next page, or null when it all fits.
     */
    const place = (node: Node, parent: Node): Node | null => {
      const onEmptyPage = !first
      // At the top of a page that continues the one before, it has no margin above it, as in print.
      if (onEmptyPage && continued && node instanceof Element) {
        for (let at: Element | null = node; at; at = at.firstElementChild) {
          at.setAttribute("data-sixb-page-top", "")
        }
      }
      // What is taller than a page cannot fit whole, so it is not laid out whole to find out.
      const tooTall =
        node instanceof Element &&
        tall.has(node) &&
        !!node.firstChild &&
        !ATOMIC.has(node.localName)
      if (!tooTall) {
        parent.appendChild(node)
        if (fits()) {
          shown(node)
          if (breaksAfter.has(node)) breakNext = true
          return null
        }
        if (node instanceof Text) return splitText(node)
      }
      if (!(node instanceof Element)) return null

      // What may not be split goes on the next page whole; at the top of one, taller than it, it
      // stays and is cut off, or is split after all when it holds what can be.
      const element = node
      const atomic = ATOMIC.has(element.localName) || !element.firstChild
      if (!onEmptyPage && (whole.has(element) || atomic)) {
        element.remove()
        forced = false
        return element
      }
      if (atomic) {
        shown(element)
        return null
      }

      // Taller than a page, a height it sets cannot hold on one: what it holds decides it.
      if (tall.has(element) && element instanceof HTMLElement) {
        element.style.setProperty("height", "auto", "important")
        element.style.setProperty("min-height", "0", "important")
      }
      const children = Array.from(element.childNodes)
      element.replaceChildren()
      parent.appendChild(element)
      const rest = fill(children, element)
      if (rest.length === 0) {
        shown(element)
        if (breaksAfter.has(element)) breakNext = true
        return null
      }
      // Nothing of it stayed but its table's header, or fewer lines than its orphans: it goes on
      // the next page whole.
      const shows = lines(element)
      const kept =
        Array.from(element.childNodes).some((child) => !blank(child)) &&
        (shows === 0 || shows >= least(element, "orphans"))
      if (!kept && !onEmptyPage) {
        element.remove()
        element.append(...rest)
        return element
      }
      const next = continuation(element)
      next.append(...rest)
      return next
    }

    /**
     * Places `nodes` in order at the end of `parent`. Returns those that go on the next page: from
     * the first a forced break starts, or the first that does not all fit, with the headings
     * before it that would otherwise end the page.
     */
    const fill = (nodes: Node[], parent: Node): Node[] => {
      for (const [index, node] of nodes.entries()) {
        if (first && !blank(node) && (breakNext || breaksBefore.has(node))) {
          forced = true
          return nodes.slice(index)
        }
        const rest = place(node, parent)
        if (!rest) continue

        // A heading never ends a page: it goes on with what follows it, unless it is all the page
        // holds.
        let from = index
        if (rest === node) {
          for (let before = index - 1; before >= 0; before -= 1) {
            const previous = nodes[before]
            if (!previous || blank(previous)) continue
            if (!keepWithNext.has(previous) || previous === first || previous.contains(first)) break
            from = before
          }
          for (const moved of nodes.slice(from, index)) moved.parentNode?.removeChild(moved)
        }
        return [...nodes.slice(from, index), rest, ...nodes.slice(index + 1)]
      }
      return []
    }

    newPage(false)
    let rest = fill(Array.from(flow.childNodes), content)
    while (rest.length > 0) {
      newPage(!forced)
      rest = fill(rest, content)
    }

    const sheets = Array.from(pages.children)
    for (const [index, sheet] of sheets.entries()) {
      sheet.setAttribute("data-page", String(index + 1))
      sheet.setAttribute("aria-label", `Page ${index + 1} of ${sheets.length}`)
    }
    fitPages()
    paintPaper()
    root.setAttribute("data-sixb-pages", String(sheets.length))
    // An image still loading when the pages were cut changes what fits on its page once it has,
    // while it is still on one. So does a font the pages asked for only as they were laid out.
    for (const image of Array.from(document.images)) {
      if (image.complete) continue
      image.addEventListener("load", () => image.isConnected && recut(), { once: true })
    }
    if (document.fonts?.status === "loading") void document.fonts.ready.then(recut)
  }

  /**
   * Fixes each table's column widths as the whole table lays them out, so a table cut across pages
   * keeps them on each. A table that sets its own columns keeps them.
   */
  const pinColumns = (flow: Element) => {
    const tables = Array.from(flow.querySelectorAll("table")).flatMap((table) => {
      if (table.querySelector(":scope > colgroup, :scope > col")) return []
      const columns = Math.max(0, ...Array.from(table.rows, (row) => row.cells.length))
      const row = Array.from(table.rows).find(
        (each) =>
          each.cells.length === columns &&
          Array.from(each.cells).every((cell) => cell.colSpan === 1)
      )
      if (!row) return []
      const widths = Array.from(row.cells, (cell) => cell.getBoundingClientRect().width)
      return [{ table, widths, width: table.getBoundingClientRect().width }]
    })
    for (const { table, widths, width } of tables) {
      const group = document.createElement("colgroup")
      for (const each of widths) {
        const column = document.createElement("col")
        column.style.width = `${each}px`
        group.append(column)
      }
      table.prepend(group)
      table.style.tableLayout = "fixed"
      table.style.width = `${width}px`
    }
  }

  /**
   * As one sheet, a forced page break shows as a gap between sheets, so its sections still read
   * apart: a divider before what starts a page, or after what ends one. None at the top, and none
   * inside a flex or grid box, where an element of its own would move what is laid out there.
   */
  const markBreaks = () => {
    const body = document.body
    if (!body) return
    const divider = () => {
      const element = document.createElement("div")
      element.className = "sixb-page-break"
      element.setAttribute("aria-hidden", "true")
      return element
    }
    const placed = (element: Element) =>
      element.previousElementSibling?.classList.contains("sixb-page-break") ||
      element.previousElementSibling === null
    for (const element of Array.from(body.querySelectorAll<HTMLElement>("*"))) {
      const parent = element.parentElement
      if (!parent || /flex|grid/.test(getComputedStyle(parent).display)) continue
      const style = getComputedStyle(element)
      if (PAGE_BREAKS.includes(style.breakBefore) && !placed(element) && element.offsetTop > 0) {
        element.before(divider())
      }
      const next = element.nextElementSibling
      if (PAGE_BREAKS.includes(style.breakAfter) && next && !placed(next)) element.after(divider())
    }
  }

  /** Waits for what moves text, its fonts and images, a while at most. */
  const settled = (): Promise<void> => {
    const images = Array.from(document.images, (image) => {
      // Cut into pages, an image below the view is laid out on its page all the same: it waits
      // for no scrolling to load.
      if (paged) image.loading = "eager"
      return image.complete ? Promise.resolve() : image.decode().catch(() => {})
    })
    // Fonts are asked for only once the stylesheets that name them apply: after the page loads.
    const page =
      document.readyState === "complete"
        ? Promise.resolve()
        : new Promise((resolve) => window.addEventListener("load", resolve, { once: true }))
    const fonts = page.then(() => document.fonts?.ready)
    const loaded = Promise.all([fonts, ...images]).then(() => {})
    return Promise.race([loaded, new Promise<void>((resolve) => setTimeout(resolve, 5000))])
  }

  /** Scrolls to the section the start names. */
  const openSection = () => {
    const section = start.get("sixb-section")
    if (!section) return
    document
      .querySelector(`[data-sixb-section="${CSS.escape(section)}"]`)
      ?.scrollIntoView({ block: "start" })
  }

  /**
   * A page's height as laid out, for a document that shows it to size its frame: its body's, not
   * the document's, which is never less than the frame and so would never let the frame shrink.
   */
  let height = -1
  const reportSize = () => {
    const body = document.body
    if (deck || !body) return
    const style = getComputedStyle(body)
    const next = Math.ceil(
      Math.max(body.scrollHeight, body.getBoundingClientRect().height) +
        (Number.parseFloat(style.marginTop) || 0) +
        (Number.parseFloat(style.marginBottom) || 0)
    )
    if (next === height) return
    height = next
    post({ event: "size", params: { height } })
  }

  const show = (slide: number) => {
    const all = slides()
    current = Math.min(Math.max(1, Math.round(slide) || 1), Math.max(1, all.length))
    all.forEach((element, index) => {
      element.toggleAttribute("data-current", index + 1 === current)
    })
    if (root.dataset.mode === "overview") {
      all[current - 1]?.scrollIntoView({ block: "nearest" })
    }
    reportEmbeds()
  }

  // ── Editing a board ─────────────────────────────────────────────────

  // What editing reports goes to the app through the port its first `edit` request hands over, as
  // a board running on the canvas is handed one with `canvas`, never through the window, where the
  // page's own scripts post too. The port, and the way to post on it, are taken before any of the
  // page's scripts run, which cannot reach either.
  const portPost = typeof MessagePort === "function" ? MessagePort.prototype.postMessage : undefined
  const apply = Reflect.apply
  let appPort: MessagePort | null = null
  const postPort = (message: Record<string, unknown>) => {
    if (appPort && portPost) apply(portPost, appPort, [{ protocol: PROTOCOL, ...message }])
  }

  let editing = false
  /** Whether a text the reader picks takes their typing: not while they pick what to comment on. */
  let typable = true
  let pointed: Element | null = null
  let picked: Element | null = null
  let typing: HTMLElement | null = null
  /** What others changed in the element the reader is typing in, for when they leave it. */
  let held: Record<string, unknown> | null = null
  /** The words the reader's typing starts from: as they began, then as last posted. */
  let typedFrom = ""

  /** FNV-1a over the words' UTF-16 code units, as `boardTextHash` hashes them. */
  const wordsHash = (text: string): string => {
    let hash = 0x811c9dc5
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(16)
  }

  /** A text's words as they read: a line break between two words parts them. */
  const spokenWords = (element: Element): string => {
    const copy = element.cloneNode(true)
    if (!(copy instanceof Element)) return element.textContent ?? ""
    for (const lineBreak of Array.from(copy.querySelectorAll("br"))) lineBreak.replaceWith(" ")
    for (const code of Array.from(copy.querySelectorAll("script, style, template"))) code.remove()
    return copy.textContent ?? ""
  }

  /**
   * What is drawn as picked or pointed at: the element, or, picking what to comment on, what a
   * script built too, which a comment can be about though it cannot be edited.
   */
  const commentable = (element: Element | null, node: EventTarget | null): Element | null =>
    element ??
    (!typable && node instanceof Element && node !== root && node !== document.body ? node : null)

  /** The element the reader means by `node`, as the app is told of it. */
  const editTarget = (node: EventTarget | null) => {
    const start = node instanceof Element ? node : null
    const element = start?.closest(`[${AT}]`) ?? null
    const box = (start ?? element)?.getBoundingClientRect()
    const rect = {
      x: box?.left ?? 0,
      y: box?.top ?? 0,
      width: box?.width ?? 0,
      height: box?.height ?? 0,
    }
    const kind = element?.getAttribute(KIND) ?? ""
    // The page itself is no part of it to quote.
    const shown =
      start && start !== root && start !== document.body
        ? spokenWords(start).replace(/\s+/g, " ").trim()
        : ""
    const scripted = {
      address: null,
      kind: "scripted",
      within: element?.getAttribute(AT) ?? null,
      ...(shown ? { label: shown.slice(0, MAX_EDIT_LABEL) } : {}),
      rect,
    }
    if (!element) return { element: null, target: scripted }

    // What is inside a text, or drawn whole, is part of it; anything else inside a box that has
    // no address of its own is a script's.
    if (element !== start && kind !== "text" && kind !== "whole") {
      return { element: null, target: scripted }
    }
    const words = element.textContent ?? ""
    if (kind === "text" && wordsHash(words) !== element.getAttribute(WORDS)) {
      return { element: null, target: { ...scripted, within: element.getAttribute(AT) } }
    }

    const own = element.getBoundingClientRect()
    const label = (kind === "image" ? (element.getAttribute("alt") ?? "") : spokenWords(element))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_EDIT_LABEL)
    return {
      element,
      target: {
        address: element.getAttribute(AT),
        kind,
        label,
        rect: { x: own.left, y: own.top, width: own.width, height: own.height },
      },
    }
  }

  const mark = (attribute: string, previous: Element | null, next: Element | null) => {
    previous?.removeAttribute(attribute)
    next?.setAttribute(attribute, "")
    return next
  }

  /**
   * Collapses the whitespace in a text element's words as CSS showed it, in place: a browser lays
   * out what takes typing as `pre-wrap`, where the line breaks and indents of its source would
   * show. Each run is replaced on its own, from the end, so the caret the click placed stays where
   * it was. What the reader types is merged into the source, which keeps its own whitespace.
   */
  const collapseSpaces = (element: Element) => {
    // 4 is NodeFilter.SHOW_TEXT: text nodes alone.
    const walker = document.createTreeWalker(element, 4)
    const nodes: Text[] = []
    while (walker.nextNode()) nodes.push(walker.currentNode as Text)
    // At the start of the block, whitespace shows as nothing, as after a space.
    let after = true
    const runs: { node: Text; start: number; length: number; with: string }[] = []
    for (const node of nodes) {
      for (const run of node.data.matchAll(/[ \t\n\r\f]+|[^ \t\n\r\f]+/g)) {
        const index = run.index ?? 0
        if (!/^[ \t\n\r\f]/.test(run[0])) {
          after = false
          continue
        }
        const shown = after ? "" : " "
        if (run[0] !== shown) runs.push({ node, start: index, length: run[0].length, with: shown })
        after = true
      }
    }
    // At its end, whitespace shows as nothing either.
    const last = runs.at(-1)
    if (last && last.with === " " && last.start + last.length === last.node.data.length) {
      const trailing = nodes.slice(nodes.indexOf(last.node) + 1).every((node) => node.data === "")
      if (trailing) last.with = ""
    }
    for (const run of runs.reverse()) run.node.replaceData(run.start, run.length, run.with)
  }

  const stopTyping = () => {
    const element = typing
    if (!element) return
    typing = null
    element.removeAttribute("contenteditable")
    const patch = held
    held = null
    if (patch) applyPatch(element, patch)
  }

  /** Makes an element what a patch says it holds now: its attributes, then what is inside it. */
  const applyPatch = (element: Element, patch: Record<string, unknown>) => {
    const attributes = patch.attributes
    if (attributes && typeof attributes === "object") {
      const next = attributes as Record<string, unknown>
      for (const name of element.getAttributeNames()) {
        if (!(name in next) && !name.startsWith("data-sixb-")) element.removeAttribute(name)
      }
      for (const [name, value] of Object.entries(next)) {
        if (typeof value === "string" && /^[a-z_:][a-z0-9_.:-]*$/i.test(name)) {
          element.setAttribute(name, value)
        }
      }
    }
    if (typeof patch.html === "string") element.innerHTML = patch.html
  }

  const startEditing = (on: boolean, typingAllowed: boolean) => {
    editing = on
    typable = typingAllowed
    if (!typable) stopTyping()
    root.toggleAttribute("data-sixb-editing", on)
    // Picking what to comment on: the pointer is a comment's bubble, and what it would comment on
    // is outlined.
    root.toggleAttribute("data-sixb-commenting", on && !typable)
    if (on && !document.getElementById("sixb-editing")) {
      const style = document.createElement("style")
      style.id = "sixb-editing"
      style.textContent = EDITING_CSS
      document.head.append(style)
    }
    if (!on) {
      stopTyping()
      pointed = mark("data-sixb-hover", pointed, null)
      picked = mark("data-sixb-picked", picked, null)
    }
  }

  // Before anything of the page's own: editing, a click picks, and nothing follows it.
  window.addEventListener(
    "click",
    (event) => {
      // Only the reader's own clicks: the page's scripts can click too.
      if (!editing || !event.isTrusted) return
      if (typing?.contains(event.target as Node | null)) return
      event.preventDefault()
      event.stopPropagation()
      stopTyping()

      const { element, target } = editTarget(event.target)
      picked = mark("data-sixb-picked", picked, commentable(element, event.target))
      // Where the reader clicked, for a comment's pin.
      const at = { x: event.clientX, y: event.clientY }
      postPort({ event: "edit.select", params: { target, at } })
      if (typable && element instanceof HTMLElement && target.kind === "text") {
        typing = element
        // Unless the page keeps its whitespace, as `pre`, `pre-wrap` and `break-spaces` do. Its
        // words are still the source's, only spaced as they show: it still takes typing.
        if (!/^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(element).whiteSpace)) {
          collapseSpaces(element)
          element.setAttribute(WORDS, wordsHash(element.textContent ?? ""))
        }
        typedFrom = element.textContent ?? ""
        element.setAttribute("contenteditable", "plaintext-only")
        element.focus()
      }
    },
    true
  )
  document.addEventListener("mouseover", (event) => {
    if (!editing || !event.isTrusted) return
    const { element, target } = editTarget(event.target)
    const shown = commentable(element, event.target)
    if (shown === pointed && shown !== null) return
    pointed = mark("data-sixb-hover", pointed, shown)
    postPort({ event: "edit.hover", params: { target } })
  })
  // The pointer gone from the page, nothing is under it: it left for nothing of the page.
  document.addEventListener("mouseout", (event) => {
    if (!editing || !event.isTrusted || event.relatedTarget !== null || pointed === null) return
    pointed = mark("data-sixb-hover", pointed, null)
    postPort({ event: "edit.hover", params: { target: null } })
  })
  document.addEventListener("input", (event) => {
    if (!editing || !event.isTrusted || !typing || !typing.contains(event.target as Node | null)) {
      return
    }
    const text = typing.textContent ?? ""
    // Its words are the reader's now: still theirs to type in.
    typing.setAttribute(WORDS, wordsHash(text))
    postPort({
      event: "edit.text",
      params: { address: typing.getAttribute(AT), base: typedFrom, text },
    })
    typedFrom = text
  })
  window.addEventListener(
    "keydown",
    (event) => {
      if (!typing || !event.isTrusted) return
      // A text element's words are one block: a new line would be new markup.
      if (event.key === "Enter") event.preventDefault()
      if (event.key === "Escape") typing.blur()
      event.stopPropagation()
    },
    true
  )
  document.addEventListener("focusout", (event) => {
    if (typing && event.target === typing) stopTyping()
  })

  // ── The reader's gestures over a canvas's board ─────────────────────

  // A canvas's board is zoomed by the app around it, never by the browser: once the app has handed
  // the port over, a pinch, the wheel with ⌘ or Ctrl, and ⌘ or Ctrl with +, − or 0 go to the app
  // through it, the reader's own alone. Without a port, as a document's or a deck's frame is, they
  // stay the browser's.
  //
  // A board running on the canvas, handed its port with `canvas`, is a page the reader uses in
  // place among the others: its clicks, keys and text stay its own, and what moves the canvas goes
  // to the app. The wheel pans the canvas unless the page scrolls under the pointer; a finger
  // dragging pans it, while a tap stays the page's; Space held outside a field lets the reader
  // drag the canvas.
  const mac = /Mac|iPhone|iPad/.test(window.navigator?.platform ?? "")
  const zoom = (params: Record<string, unknown>) => postPort({ event: "zoom", params })
  const pan = (x: number, y: number, by: "wheel" | "touch") =>
    postPort({ event: "pan", params: { x, y, by } })
  const forwards = (event: Event) => appPort !== null && event.isTrusted
  let onCanvas = false
  /** The canvas is panning by the wheel, as the app last said. */
  let canvasMoving = false

  /** How long a wheel's turns are one gesture apart: React Flow's own pause before a pan ends. */
  const WHEEL_GESTURE_MS = 150
  /** Less overflow than this is a page's margins, not content to scroll. */
  const MIN_OVERFLOW = 16
  let wheeledAt = Number.NEGATIVE_INFINITY
  let wheelScrolls = false

  /** Whether what is under `target`, or the page, scrolls further by `x`, `y`. */
  const scrollsUnder = (target: EventTarget | null, x: number, y: number): boolean => {
    const vertical = Math.abs(y) >= Math.abs(x)
    const delta = vertical ? y : x
    if (delta === 0) return false

    const overflowOf = (element: Element) =>
      getComputedStyle(element)[vertical ? "overflowY" : "overflowX"]
    const scrolls = (size: number, shown: number, at: number) =>
      size - shown >= MIN_OVERFLOW && (delta > 0 ? at + shown < size - 1 : at > 0)

    for (
      let element = target instanceof Element ? target : null;
      element && element !== root && element !== document.body;
      element = element.parentElement
    ) {
      if (!/auto|scroll/.test(overflowOf(element))) continue
      const scrolled = vertical
        ? scrolls(element.scrollHeight, element.clientHeight, element.scrollTop)
        : scrolls(element.scrollWidth, element.clientWidth, element.scrollLeft)
      if (scrolled) return true
    }

    const page = document.scrollingElement
    if (
      !page ||
      [root, document.body].some((each) => each && /hidden|clip/.test(overflowOf(each)))
    ) {
      return false
    }
    return vertical
      ? scrolls(page.scrollHeight, window.innerHeight, window.scrollY)
      : scrolls(page.scrollWidth, window.innerWidth, window.scrollX)
  }

  window.addEventListener(
    "wheel",
    (event) => {
      if (!forwards(event)) return

      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        // As the canvas zooms by the wheel: a trackpad's pinch is the wheel with Ctrl, in small steps.
        const unit = event.deltaMode === 1 ? 0.05 : event.deltaMode ? 1 : 0.002
        const factor = 2 ** (-event.deltaY * unit * (event.ctrlKey && mac ? 10 : 1))
        zoom({ factor, at: { x: event.clientX, y: event.clientY } })
        return
      }
      if (!onCanvas) return

      // Lines, as Firefox turns, count as React Flow counts them; Shift turns the wheel sideways
      // where the system doesn't already.
      const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? window.innerHeight : 1
      const x = (!mac && event.shiftKey ? event.deltaY : event.deltaX) * unit
      const y = !mac && event.shiftKey ? 0 : event.deltaY * unit

      // A gesture goes one way from its first turn, as a browser keeps scrolling what it started
      // on. The page scrolls it when something under the pointer scrolls that way and the canvas
      // was not panning: a canvas panned under a still pointer keeps panning as a page comes under
      // it, and a page scrolled to its end lets the next gesture pan.
      if (event.timeStamp - wheeledAt > WHEEL_GESTURE_MS) {
        wheelScrolls = !canvasMoving && scrollsUnder(event.target, x, y)
      }
      wheeledAt = event.timeStamp
      if (wheelScrolls) return

      event.preventDefault()
      pan(x, y, "wheel")
    },
    { passive: false }
  )

  // Two fingers pinch on a touch screen, measured on the screen: the frame grows as the zoom
  // follows them, so in its own pixels they would seem to close. Safari also tells of a pinch as a
  // gesture of its own, which is only stopped here; on a Mac's trackpad, where no finger touches
  // the page, the gesture is it.
  //
  // On the canvas, one finger dragging past a few pixels pans it, and two pan it by their middle as
  // they pinch: the page takes no touch gesture of its own (`touch-action`), and a tap, which
  // moves less, stays a click on the page.
  const TOUCH_SLOP = 6
  let spread = 0
  /** Where the fingers are on screen, one or two's middle, and whether they drag the canvas yet. */
  let touched: { x: number; y: number; dragging: boolean } | null = null
  const spreadOf = (touches: TouchList) => {
    const [one, two] = [touches[0], touches[1]]
    return one && two ? Math.hypot(one.screenX - two.screenX, one.screenY - two.screenY) : 0
  }
  const middleOf = (touches: TouchList) => {
    const fingers = [touches[0], touches[1]].filter((touch) => touch !== undefined)
    const sum = (axis: "screenX" | "screenY") =>
      fingers.reduce((total, touch) => total + touch[axis], 0) / Math.max(1, fingers.length)
    return { x: sum("screenX"), y: sum("screenY") }
  }
  window.addEventListener(
    "touchstart",
    (event) => {
      const ours = forwards(event)
      spread = ours && event.touches.length === 2 ? spreadOf(event.touches) : 0
      touched =
        ours && onCanvas ? { ...middleOf(event.touches), dragging: event.touches.length > 1 } : null
    },
    { passive: true }
  )
  window.addEventListener(
    "touchmove",
    (event) => {
      if (!forwards(event)) return

      if (touched && event.touches.length <= 2) {
        // As far as a page would scroll: the other way the fingers move.
        const middle = middleOf(event.touches)
        const x = touched.x - middle.x
        const y = touched.y - middle.y
        if (!touched.dragging && Math.hypot(x, y) < TOUCH_SLOP) return

        event.preventDefault()
        touched = { ...middle, dragging: true }
        if (x !== 0 || y !== 0) pan(x, y, "touch")
      }
      if (event.touches.length !== 2 || spread === 0) return
      event.preventDefault()

      const [one, two] = [event.touches[0], event.touches[1]]
      const next = spreadOf(event.touches)
      if (!one || !two || next === 0) return
      zoom({
        factor: next / spread,
        at: { x: (one.clientX + two.clientX) / 2, y: (one.clientY + two.clientY) / 2 },
      })
      spread = next
    },
    { passive: false }
  )
  const untouch = (event: TouchEvent) => {
    if (event.touches.length < 2) spread = 0
    // A finger lifted: the others drag on from where they are, with no jump.
    if (touched)
      touched = event.touches.length > 0 ? { ...middleOf(event.touches), dragging: true } : null
  }
  window.addEventListener("touchend", untouch)
  window.addEventListener("touchcancel", untouch)

  let gestured = 1
  const onGesture = (event: Event) => {
    if (!forwards(event)) return
    event.preventDefault()

    const gesture = event as Event & { scale?: number; clientX?: number; clientY?: number }
    const scale = gesture.scale ?? 1
    if (event.type === "gesturestart" || spread > 0 || scale <= 0) {
      gestured = scale > 0 ? scale : 1
      return
    }
    zoom({ factor: scale / gestured, at: { x: gesture.clientX ?? 0, y: gesture.clientY ?? 0 } })
    gestured = scale
  }
  window.addEventListener("gesturestart", onGesture, { passive: false })
  window.addEventListener("gesturechange", onGesture, { passive: false })

  // Before the page's own keys, and while the reader types in a text.
  window.addEventListener(
    "keydown",
    (event) => {
      if (!forwards(event) || !(event.metaKey || event.ctrlKey) || event.altKey) return
      const step =
        event.key === "=" || event.key === "+"
          ? "in"
          : event.key === "-"
            ? "out"
            : event.key === "0"
              ? "actual"
              : null
      if (!step) return

      event.preventDefault()
      zoom({ step })
    },
    true
  )

  // Space, held on the canvas, lets the reader drag it, as anywhere else on it, unless what has the
  // focus takes Space itself: a field types it, a checkbox or a switch toggles. A button or a link
  // the reader clicked keeps Enter: Space let go over it would press it again after the drag.
  const SPACE_TAKERS = [
    "input:not([type=button], [type=submit], [type=reset], [type=image])",
    "textarea",
    "select",
    ...[
      "checkbox",
      "radio",
      "switch",
      "option",
      "menuitemcheckbox",
      "menuitemradio",
      "textbox",
      "searchbox",
      "combobox",
      "slider",
      "spinbutton",
    ].map((role) => `[role=${role}]`),
  ].join(", ")
  let spaceHeld = false
  const holdSpace = (down: boolean) => {
    if (spaceHeld === down) return
    spaceHeld = down
    postPort({ event: "space", params: { down } })
  }
  const onSpace = (event: KeyboardEvent) => {
    if (!onCanvas || !forwards(event) || event.key !== " ") return
    if (event.metaKey || event.ctrlKey || event.altKey) return

    const down = event.type === "keydown"
    const focused = document.activeElement
    if (down && focused instanceof HTMLElement) {
      if (focused.isContentEditable || focused.matches(SPACE_TAKERS)) return
    }
    if (!down && !spaceHeld) return

    event.preventDefault()
    event.stopPropagation()
    holdSpace(down)
  }
  window.addEventListener("keydown", onSpace, true)
  window.addEventListener("keyup", onSpace, true)
  window.addEventListener("blur", () => holdSpace(false))

  /** The port the app handed over with `editor`, for the editor alone. */
  let editorPort: MessagePort | null = null
  let editorOn = false
  const startEditor = (code: string) => {
    if (editorOn) throw new Error("The editor is already running.")
    if (!designed || !new URLSearchParams(window.location.search).has("sixb-edit")) {
      throw new Error("Only a designed document served for editing takes an editor.")
    }
    if (!editorPort || !document.body) throw new Error("The editor needs its port and a body.")
    const script = document.createElement("script")
    script.textContent = code
    document.head.append(script)
    script.remove()
    const scope = window as unknown as Record<string, unknown>
    const start = scope[EDITOR_GLOBAL]
    delete scope[EDITOR_GLOBAL]
    if (typeof start !== "function") throw new Error("The editor did not start.")
    editorOn = true
    start({ port: editorPort, body: document.body })
  }

  const handle = (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "editor":
        startEditor(String(params.code ?? ""))
        return
      case "theme": {
        // In the theme's layer, not inline: the deck's own CSS, unlayered, still wins.
        const tokens = (params.tokens ?? {}) as Record<string, string>
        const declarations = Object.entries(tokens)
          .filter(
            ([name, value]) =>
              /^--[a-z0-9-]+$/.test(name) && typeof value === "string" && !/[;{}<]/.test(value)
          )
          .map(([name, value]) => `${name}: ${value};`)
        // The stage is the app's, in the app's colors, whatever a deck makes of its own tokens.
        for (const [stage, token] of [
          ["--sixb-stage", "--muted"],
          ["--sixb-stage-border", "--border"],
          ["--sixb-stage-foreground", "--foreground"],
        ]) {
          const value = declarations.find((declaration) => declaration.startsWith(`${token}:`))
          if (value) declarations.push(`${stage}${value.slice(token.length)}`)
        }
        let style = document.getElementById("sixb-theme")
        if (!style) {
          style = document.createElement("style")
          style.id = "sixb-theme"
          document.head.append(style)
        }
        style.textContent = `@layer sixb-theme { :root { ${declarations.join(" ")} color-scheme: ${params.dark === true ? "dark" : "light"}; } }`
        root.classList.toggle("dark", params.dark === true)
        // A body's background may be one of the tokens that just changed.
        if (paged) paintPaper()
        // What draws on a canvas, as a chart library does, reads its colors once: it redraws on
        // this, which comes after the page has loaded.
        window.dispatchEvent(
          new CustomEvent("sixb:theme", { detail: { dark: params.dark === true } })
        )
        return
      }
      case "goto":
        if (!deck) throw new Error("Only a deck has slides.")
        show(Number(params.slide))
        return
      case "reload":
        // After the answer is posted, so the app hears it before the page goes.
        setTimeout(() => window.location.reload())
        return
      case "query.changed": {
        // The page reads the new rows itself: what it drew from the old ones is its own.
        const name = String(params.name)
        if (!QUERY_NAME.test(name)) throw new Error(`Unknown query '${name}'.`)

        window.dispatchEvent(new CustomEvent("sixb:query", { detail: { name } }))
        return
      }
      case "edit":
        startEditing(params.on === true, params.typing !== false)
        return
      case "canvas":
        onCanvas = true
        canvasMoving = params.moving === true
        if (!document.getElementById("sixb-canvas")) {
          const style = document.createElement("style")
          style.id = "sixb-canvas"
          style.textContent = CANVAS_CSS
          document.head.append(style)
        }
        return
      case "edit.patch": {
        const patches = Array.isArray(params.patches) ? params.patches : []
        for (const patch of patches as Record<string, unknown>[]) {
          const address = typeof patch?.address === "string" ? patch.address : null
          const element = address
            ? document.querySelector(`[${AT}="${CSS.escape(address)}"]`)
            : null
          if (!element) continue
          if (element === typing) held = { ...(held ?? {}), ...patch }
          else applyPatch(element, patch)
        }
        return
      }
      case "scroll":
        if (deck) throw new Error("Only a page scrolls.")
        window.scrollBy({ left: Number(params.x) || 0, top: Number(params.y) || 0 })
        return
      case "mode":
        if (!deck) throw new Error("Only a deck has modes.")
        if (root.dataset.mode === "fill") return
        root.dataset.mode =
          params.mode === "overview" || params.mode === "present" ? params.mode : "slide"
        fit()
        show(current)
        return
      default:
        throw new Error(`Unknown method '${method}'.`)
    }
  }

  /**
   * `sixb.state` and `sixb.query`, promise-based: each call posted numbered, and settled by the
   * app's result with that number.
   */
  const calls = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  let called = 0
  const alone = window.parent === window
  const memory = new Map<string, string>()
  const call = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (alone) {
      const key = String(params.key)
      const kept = memory.get(key)
      switch (method) {
        case "state.get":
          return Promise.resolve(kept === undefined ? undefined : JSON.parse(kept))
        case "state.set":
          memory.set(key, JSON.stringify(params.value))
          return Promise.resolve(undefined)
        case "state.delete":
          return Promise.resolve(memory.delete(key))
        default:
          return Promise.resolve([...memory.keys()].sort())
      }
    }
    called += 1
    const id = called
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject })
      post({ call: id, method, params })
    })
  }
  // Not `.` or `..`: the app puts the key in a URL's path, where those name another route.
  const checkKey = (key: unknown): string => {
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key.length > MAX_KEY_LENGTH ||
      key === "." ||
      key === ".."
    ) {
      throw new TypeError(`sixb.state: a key is text of 1 to ${MAX_KEY_LENGTH} characters.`)
    }
    return key
  }
  const state = {
    get: (key: string) => Promise.resolve().then(() => call("state.get", { key: checkKey(key) })),
    set: (key: string, value: unknown) =>
      Promise.resolve().then(() => {
        const json = JSON.stringify(value)
        if (json === undefined) {
          throw new TypeError(
            "sixb.state: a value is JSON: text, a number, true or false, null, a list, or an object."
          )
        }
        if (new TextEncoder().encode(json).byteLength > MAX_VALUE_BYTES) {
          throw new RangeError(
            `sixb.state: a value is at most ${MAX_VALUE_BYTES / 1024} KB as JSON.`
          )
        }
        // As JSON keeps it, so the page reads back what it would after a reload.
        return call("state.set", { key: checkKey(key), value: JSON.parse(json) }).then(() => {})
      }),
    delete: (key: string) =>
      Promise.resolve().then(() => call("state.delete", { key: checkKey(key) })),
    keys: () => call("state.keys", {}),
  }

  /**
   * A query's result as the check serves it beside the runtime, `__sixb/queries/<name>.json`:
   * resolved from the runtime's own address, so a canvas's board in its folder finds it too.
   */
  const readQueryFile = async (name: string): Promise<unknown> => {
    const base = script?.src || new URL("__sixb/runtime.js", window.location.href).href
    const response = await fetch(new URL(`queries/${name}.json`, base))
    if (response.ok) return response.json()

    if (response.status === 404) {
      throw new Error(`[Sixb] No query '${name}' in this page's version.`)
    }
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null
    throw new Error(
      typeof body?.error === "string" ? body.error : `[Sixb] Query '${name}' could not be read.`
    )
  }
  const query = (name: string): Promise<unknown> =>
    Promise.resolve().then(() => {
      if (typeof name !== "string" || !QUERY_NAME.test(name)) {
        throw new TypeError(
          "sixb.query: a query's name is that of its file, queries/<name>.json: lowercase letters, digits and hyphens."
        )
      }
      return alone ? readQueryFile(name) : call("query.run", { name })
    })

  Object.defineProperty(window, "sixb", {
    value: Object.freeze({ state: Object.freeze(state), query }),
    enumerable: true,
  })

  // First of all the page's listeners, and the only one to hear the app's requests: a request
  // stops here, so the page's scripts never see the port an `edit` request hands over.
  window.addEventListener(
    "message",
    (event) => {
      if (event.source !== window.parent) return
      const data = event.data as Record<string, unknown> | null
      // The app's answer to a call.
      if (data && data.protocol === PROTOCOL && typeof data.result === "number") {
        const pending = calls.get(data.result)
        calls.delete(data.result)
        if (typeof data.error === "string") pending?.reject(new Error(data.error))
        else pending?.resolve(data.value)
        return
      }
      // Requests only: at the top level, as in the layout check, the frame's own answers come back
      // to it, and answering an answer would trade error messages with itself for good.
      if (!data || data.protocol !== PROTOCOL || typeof data.id !== "number") return
      if (typeof data.method !== "string") return
      event.stopImmediatePropagation()
      const port = event.ports?.[0]
      if ((data.method === "edit" || data.method === "canvas") && port) appPort = port
      if (data.method === "editor" && port) editorPort = port
      try {
        handle(String(data.method), (data.params ?? {}) as Record<string, unknown>)
        post({ id: data.id })
      } catch (error) {
        post({ id: data.id, error: error instanceof Error ? error.message : String(error) })
      }
    },
    true
  )

  // A deck's keys move it wherever focus is; a page's keys are its own.
  window.addEventListener("keydown", (event) => {
    if (!deck || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target?.closest("input, textarea, select, [contenteditable]")) return
    if (!KEYS.includes(event.key)) return
    event.preventDefault()
    post({ event: "key", params: { key: event.key } })
  })

  document.addEventListener("click", (event) => {
    // The editor's own: a click there places the caret.
    if (editorOn) return
    const target = event.target as HTMLElement | null

    // A button, or a link within the page, by its words: on a canvas, an opened board follows the
    // arrow they label.
    const pressed = target?.closest<HTMLElement>('button, [role="button"], a[href^="#"]')
    const words = (pressed?.innerText ?? pressed?.textContent ?? "").replace(/\s+/g, " ").trim()
    if (words && words.length <= MAX_LABEL_LENGTH) {
      post({ event: "press", params: { text: words } })
      // On the canvas, the reader's own press also goes through the port, where no script posts.
      if (onCanvas && event.isTrusted) postPort({ event: "press", params: { text: words } })
    }

    const link = target?.closest<HTMLAnchorElement>("a[href]")
    if (link) {
      const href = link.getAttribute("href") ?? ""
      // A link within the page moves through it, and one the page's own script handled is its.
      if (href.startsWith("#") || event.defaultPrevented) return

      // Anything else would leave the frame, which can open no window and navigates nowhere but
      // the frames' origin: the app opens it, an artifact where the reader is and a web page in a
      // new tab.
      event.preventDefault()
      if (/^artifact:/i.test(href.trim())) {
        post({ event: "open", params: { address: href.trim() } })
        return
      }

      const url = webAddress(href)
      if (url) post({ event: "link", params: { url } })
      return
    }
    if (!deck || root.dataset.mode !== "overview") return
    const slide = target?.closest<HTMLElement>("section.slide")
    if (!slide) return
    post({ event: "select", params: { slide: slides().indexOf(slide) + 1 } })
  })

  window.addEventListener("resize", () => {
    if (deck) fit()
    if (paged) fitPages()
    reportEmbeds()
  })
  /** A designed document's live data, but not while it is served for editing. */
  const live =
    designed && data && !new URLSearchParams(window.location.search).has("sixb-edit")
      ? data()
      : null
  const tree: DocumentTree<Element> = {
    children: (node) => Array.from(node.children),
    attribute: (node, name) => node.getAttribute(name),
    setAttribute: (node, name, value) => node.setAttribute(name, value),
    removeAttribute: (node, name) => node.removeAttribute(name),
    setText: (node, text) => {
      node.textContent = text
    },
    clone: (node) => node.cloneNode(true) as Element,
    replace: (node, nodes) => node.replaceWith(...nodes),
  }
  /** The body as published, which each read of the data is shown in, and what it reads. */
  let published: Node | null = null
  let reads: DocumentReads | null = null
  /** Which read of the data is the latest: an earlier one that answers later shows nothing. */
  let showing = 0

  /** Reads the data the fields show and shows it, from the body as published. */
  const showData = async (): Promise<boolean> => {
    const body = document.body
    if (!live || !body) return false
    reads ??= live.reads(live.marks(body, tree))
    if (!reads.holder && reads.queries.length === 0) return false
    published ??= body.cloneNode(true)
    const read = ++showing

    // What the reader may not read keeps its written text.
    const answer = (name: string) =>
      query(name).then(
        (result) => result as DocumentQueryResult,
        () => undefined
      )
    const [holder, ...results] = await Promise.all([
      reads.holder ? answer("holder") : undefined,
      ...reads.queries.map(answer),
    ])
    if (read !== showing) return false
    const queries: Record<string, DocumentQueryResult> = {}
    reads.queries.forEach((name, index) => {
      const result = results[index]
      if (result) queries[name] = result
    })
    const row = holder?.objects?.[0]
    body.replaceChildren(...Array.from(published.cloneNode(true).childNodes))
    live.fill(body, tree, {
      sources: { ...(row ? { holder: row } : {}), queries },
      lang: root.lang,
    })
    return true
  }
  if (live) {
    window.addEventListener("sixb:query", (event) => {
      const name = (event as CustomEvent<{ name?: unknown }>).detail?.name
      const shows = name === "holder" ? reads?.holder : reads?.queries.includes(String(name))
      if (!shows) return
      void showData().then(async (shown) => {
        if (!shown) return
        if (paged) {
          // Not yet cut, it is cut once it first settles; cut, it is cut anew once this has.
          if (uncut) await cutAgain(document.body.cloneNode(true))
          return
        }
        markBreaks()
        reportSize()
        reportEmbeds()
      })
    })
  }

  const ready = () => {
    if (paged) {
      void showData()
        .then(settled)
        .then(() => {
          paginate()
          openSection()
          reportSize()
          reportEmbeds()
        })
    } else if (designed) {
      void showData().then(() => {
        markBreaks()
        void settled().then(openSection)
      })
    }
    if (!deck) {
      post({ event: "ready", params: {} })
      window.addEventListener("scroll", reportEmbeds, { passive: true })
      // What changes the page's height moves its embeds too: content, fonts, and images.
      const resized = new ResizeObserver(() => {
        reportSize()
        reportEmbeds()
      })
      resized.observe(document.documentElement)
      if (document.body) resized.observe(document.body)
      window.addEventListener("load", () => {
        reportSize()
        reportEmbeds()
      })
      reportSize()
      reportEmbeds()
      return
    }
    slides().forEach((element, index) => {
      element.dataset.number = String(index + 1)
    })
    fit()
    show(current)
    post({ event: "ready", params: { slides: slides().length } })
    // Fonts and images that arrive later move what is laid out after them.
    const resized = new ResizeObserver(reportEmbeds)
    for (const element of Array.from(document.querySelectorAll("section.slide > *, sixb-embed"))) {
      resized.observe(element)
    }
    window.addEventListener("load", reportEmbeds)
    void document.fonts?.ready.then(reportEmbeds)
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready)
  else ready()
}
