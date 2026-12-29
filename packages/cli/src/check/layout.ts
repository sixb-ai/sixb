import type { LayoutProblem } from "./layout-probe"

// What the check saw of a deck, a page, a designed document or a canvas's boards, as warnings
// whoever wrote it can act on.

export interface CheckWarning {
  readonly code: string
  readonly message: string
  /** Where it is: a slide's number, a page's, a width, a board's id, or a scene's. */
  readonly part?: string
}

/** A width a page is checked at, as a laptop and a phone show it. */
type PageView = "desktop" | "phone"

/** What the browser found, as `pages.cjs` reports it. */
export interface PagesReport {
  readonly slides?: number
  readonly pages?: number
  readonly problems?: readonly CheckedProblem[]
  readonly errors?: readonly string[]
  readonly screenshots?: readonly string[]
  readonly oversized?: readonly OversizedBoard[]
  /** A canvas's boards that stopped answering, which the check went on without. */
  readonly stalls?: readonly { readonly board: string; readonly message: string }[]
  readonly overview?: string
  /** Why the check stopped before it finished; what it found until then is above. */
  readonly stopped?: string
}

export type PagesLayout = "deck" | "page" | "document" | "canvas"

/** What each layout is made of, as a warning names the ones a check did not reach. */
const PARTS = { deck: "Slides", page: "Widths", document: "Pages", canvas: "Boards" } as const

/** Everything the browser found, worst first. */
export function pagesWarnings(layout: PagesLayout, report: PagesReport): CheckWarning[] {
  return [
    ...layoutWarnings(report.problems ?? [], layout === "document" ? "document" : undefined),
    ...oversizedWarnings(report.oversized ?? []),
    ...(report.stalls ?? []).map(({ board, message }) => ({
      code: "layout_incomplete",
      part: board,
      message: `Board '${board}' stopped answering: ${message.slice(0, 200)}. The check went on without it.`,
    })),
    ...(report.errors ?? []).map((error) => ({
      code: "layout_load_error",
      message: `While the ${layout} loaded: ${error.slice(0, 200)}.`,
    })),
    ...(report.stopped === undefined
      ? []
      : [
          {
            code: "layout_incomplete",
            message: `The check stopped early: ${report.stopped.slice(0, 200)}. ${PARTS[layout]} it did not reach were not checked.`,
          },
        ]),
  ]
}

/**
 * What the pictures in the check's folder show, and what to do with them.
 */
export function pagesLook(layout: PagesLayout, report: PagesReport): string {
  const pictures = report.screenshots?.length ?? 0
  if (pictures === 0) return "No picture could be taken: the warnings say why."
  const theme = "in light mode or the mode its theme.json pins"
  const next = "fix what the warnings name, and publish it again"
  switch (layout) {
    case "deck":
      return `slide-NN.png is each slide as the reader sees it, ${theme} (${pictures} slides). Open them, ${next}.`
    case "page":
      return `desktop.png and phone.png are the top 4000px of the page as the reader sees it, ${theme}, at 1280px and at 390px. Open them, ${next}.`
    case "canvas":
      return `boards/<id>.png is each board as the reader sees it, at its own size, ${theme} (${pictures} boards). Open them, ${next}.${
        report.overview
          ? " overview.png is the canvas as it opens, fitted to a 1440×900 window: check that it reads at that zoom."
          : ""
      }`
    case "document":
      return documentLook(report)
  }
}

/** A designed document's pages as they print, or its one sheet without paper, and a phone's view. */
function documentLook({ pages, screenshots = [] }: PagesReport): string {
  const phone =
    "phone.png is its top 4000px on a phone (390px), where it shows as one sheet: check that nothing runs off the side."
  const shot = screenshots.filter((path) => /[\\/]page-\d+\.png$/.test(path)).length
  if (shot === 0) {
    return `document.png is the document as one sheet. It has no paper, so no pages: give its stylesheet an @page rule with a size to print it. ${phone} Open them, fix what the warnings name, and publish it again.`
  }

  const count = pages ?? shot
  return `page-NN.png is each page as it prints (${count} pages${count > shot ? `, the first ${shot} pictured` : ""}). ${phone} Open them, check where each page breaks and that nothing is cut off, fix what the warnings name, and publish it again.`
}

/** A board whose page draws larger than the board, in CSS pixels. */
interface OversizedBoard {
  readonly board: string
  readonly w: number
  readonly h: number
  readonly page: { readonly w: number; readonly h: number }
}

/**
 * Each board whose page is larger than the board: the canvas, its preview, and the opened board
 * all show only its top left. The board takes the page's size; the canvas's zoom makes it small.
 */
export function oversizedWarnings(boards: readonly OversizedBoard[]): CheckWarning[] {
  const warnings: CheckWarning[] = boards.slice(0, MAX_WARNINGS).map(({ board, w, h, page }) => ({
    code: "layout_board_too_small",
    part: board,
    message: `Board '${board}' is ${w}×${h} but its page draws ${page.w}×${page.h}, so the canvas, its preview and the opened board show only its top left. Set its "w" and "h" in canvas.json to ${Math.max(w, page.w)} and ${Math.max(h, page.h)}: the canvas's zoom draws it small, never a smaller board.`,
  }))
  const more = boards.length - warnings.length
  if (more > 0) {
    warnings.push({
      code: "layout_board_too_small",
      message: `${more} more board${more === 1 ? "" : "s"} draw a page larger than the board; give each board its page's size.`,
    })
  }
  return warnings
}

/** The most a check reports; the screenshots show the rest. */
const MAX_WARNINGS = 12
const SEVERITY: readonly LayoutProblem["code"][] = [
  "broken_image",
  "outside",
  "wide",
  "footer",
  "overlap",
  "clipped",
  "contrast",
  "small_target",
  "small_text",
]
const VIEWS: readonly PageView[] = ["desktop", "phone"]

/**
 * A problem where the check found it: on a deck's slide, on a page at one width, on a designed
 * document's page, or on a designed document as one sheet, at its paper's width, which names none
 * of them, or on a phone.
 */
type CheckedProblem = LayoutProblem & {
  readonly theme: "light" | "dark"
  readonly slide?: number
  /** A designed document's page. */
  readonly page?: number
  readonly view?: PageView
  /** The canvas's board it is on. */
  readonly board?: string
}

/**
 * The problems as warnings, worst first. A layout break is one warning per element; small text,
 * a small control, and low contrast with one cause, the same element at the same size or in the
 * same colors, is one warning naming every slide or width it is at, so a deck's eyebrow at 17px
 * is one line, not nine. Contrast says which theme it fails in when it fails in one.
 */
export function layoutWarnings(
  problems: readonly CheckedProblem[],
  /** What was checked when it is a designed document, whose problems at a width are its own. */
  checked?: "document"
): CheckWarning[] {
  const groups = new Map<
    string,
    {
      problem: CheckedProblem
      slides: Set<number>
      pages: Set<number>
      views: Set<PageView>
      boards: Set<string>
      /** Whether it is on a designed document's sheet, at its paper's width: everywhere it shows. */
      sheet: boolean
      texts: Set<string>
      themes: Set<string>
    }
  >()
  for (const problem of problems) {
    const at =
      problem.slide ?? (problem.page && `page ${problem.page}`) ?? problem.view ?? problem.board
    const cause =
      problem.code === "small_text" || problem.code === "small_target"
        ? `${problem.selector}|${problem.size}`
        : problem.code === "contrast"
          ? `${problem.selector}|${problem.colors?.join("|")}`
          : `${at}|${problem.selector}|${problem.text}|${problem.rect.x},${problem.rect.y}`
    const key = `${problem.code}|${cause}`
    const group = groups.get(key) ?? {
      problem,
      slides: new Set(),
      pages: new Set(),
      views: new Set(),
      boards: new Set(),
      sheet: false,
      texts: new Set(),
      themes: new Set(),
    }
    if (problem.slide !== undefined) group.slides.add(problem.slide)
    if (problem.page !== undefined) group.pages.add(problem.page)
    if (problem.view) group.views.add(problem.view)
    if (problem.board) group.boards.add(problem.board)
    if (at === undefined) group.sheet = true
    group.texts.add(problem.text)
    group.themes.add(problem.theme)
    groups.set(key, group)
  }
  // Boards in the order the check met them, as the canvas lists them.
  const boardOrder = [
    ...new Set(problems.flatMap((problem) => (problem.board ? [problem.board] : []))),
  ]
  const first = (group: {
    slides: Set<number>
    pages: Set<number>
    views: Set<PageView>
    boards: Set<string>
  }) =>
    group.slides.size > 0
      ? Math.min(...group.slides)
      : group.pages.size > 0
        ? Math.min(...group.pages)
        : group.boards.size > 0
          ? Math.min(...[...group.boards].map((board) => boardOrder.indexOf(board)))
          : group.views.size > 0
            ? Math.min(...[...group.views].map((view) => VIEWS.indexOf(view)))
            : 0
  const ordered = [...groups.values()].sort(
    (a, b) =>
      SEVERITY.indexOf(a.problem.code) - SEVERITY.indexOf(b.problem.code) || first(a) - first(b)
  )
  const warnings: CheckWarning[] = ordered
    .slice(0, MAX_WARNINGS)
    .map(({ problem, slides, pages, views, boards, sheet, texts, themes }) => {
      const theme =
        problem.code === "contrast" && themes.size === 1 ? ` in ${[...themes][0]} mode` : ""
      const onBoards = boardOrder.filter((board) => boards.has(board))
      // A designed document's problem names its pages, a phone, or, found on its sheet, nothing.
      const place: Place =
        slides.size > 0
          ? "slide"
          : checked !== "document" && (boards.size > 0 || views.size > 0)
            ? "page"
            : "document"
      const where =
        onBoards.length > 0
          ? boardList(onBoards)
          : slides.size > 0
            ? slideList([...slides])
            : pages.size > 0
              ? numberedList("Page", [...pages])
              : views.size > 0 && !sheet
                ? viewList([...views])
                : "In the document"
      const part =
        onBoards[0] ??
        (slides.size > 0
          ? String(Math.min(...slides))
          : pages.size > 0
            ? `page ${Math.min(...pages)}`
            : views.size > 0 && !sheet
              ? (VIEWS.find((view) => views.has(view)) ?? "desktop")
              : undefined)
      return {
        code: `layout_${problem.code}`,
        ...(part ? { part } : {}),
        message: `${where}: ${describeProblem(problem, [...texts], place)}${theme}.`,
      }
    })
  const more = ordered.length - warnings.length
  if (more > 0) {
    warnings.push({
      code: "layout_more",
      message: `${more} more layout problem${more === 1 ? "" : "s"}; the screenshots show them.`,
    })
  }
  return warnings
}

/** `Board 'region'`, `Boards 'welcome' and 'region'`. */
function boardList(boards: readonly string[]): string {
  const named = boards.map((board) => `'${board}'`)
  if (named.length === 1) return `Board ${named[0]}`
  return `Boards ${named.slice(0, -1).join(", ")} and ${named.at(-1)}`
}

/** `Slide 3`, `Slides 1–4 and 7`. */
function slideList(slides: number[]): string {
  return numberedList("Slide", slides)
}

/** `Page 3`, `Pages 1–4 and 7`: what `noun` names, by number. */
function numberedList(noun: string, numbers: number[]): string {
  const sorted = [...numbers].sort((a, b) => a - b)
  const runs: string[] = []
  for (let index = 0; index < sorted.length; ) {
    let end = index
    while (end + 1 < sorted.length && sorted[end + 1] === (sorted[end] ?? 0) + 1) end++
    runs.push(end > index ? `${sorted[index]}–${sorted[end]}` : String(sorted[index]))
    index = end + 1
  }
  const label = runs.length > 1 ? `${runs.slice(0, -1).join(", ")} and ${runs.at(-1)}` : runs[0]
  return `${sorted.length === 1 ? noun : `${noun}s`} ${label}`
}

/** `On a phone (390px)`, `At 1280px and on a phone`. */
function viewList(views: PageView[]): string {
  if (views.length > 1) return "At 1280px and on a phone (390px)"
  return views[0] === "phone" ? "On a phone (390px)" : "At 1280px"
}

/** Where a problem is: on a slide, on a web page, or in a designed document. */
type Place = "slide" | "page" | "document"

function describeProblem(problem: CheckedProblem, texts: readonly string[], place: Place): string {
  const { x, y, width, height } = problem.rect
  const where = `at ${x},${y} (${width}×${height})`
  const quoted = texts
    .slice(0, 2)
    .map((text) => `“${text}”`)
    .join(", ")
  const what = `${problem.selector} ${quoted}${texts.length > 2 ? ` and ${texts.length - 2} more` : ""}`
  switch (problem.code) {
    case "outside":
      return place === "document"
        ? `${what} runs past the page's edge ${where}, which cuts it off; let it wrap or shrink, or give it a page of its own`
        : `${what} runs past the slide's edge ${where}, which cuts it off`
    case "footer":
      return `${what} runs into the footer ${where}; keep content above the source line`
    case "wide":
      if (place === "document" && problem.view === "phone") {
        return `${what} runs past the screen's right edge ${where}, so the document scrolls sideways; let it wrap, or stack it in an @media screen and (max-width: 600px) rule`
      }
      if (place === "document") {
        return `${what} runs past the sheet's right edge ${where}, past where it can print; let it wrap or shrink`
      }
      return `${what} runs past the screen's right edge ${where}, so the whole page scrolls sideways; let it wrap or shrink, or put it in a box that scrolls (.table-scroll)`
    case "overlap":
      return `${what} is drawn over “${problem.other}” ${where}`
    case "clipped":
      return `${what} is cut off by its own box ${where}`
    case "small_text":
      return place !== "slide"
        ? `${what} ${texts.length === 1 ? "is" : "are"} ${problem.size}px; nothing on a page may be under 12px`
        : `${what} ${texts.length === 1 ? "is" : "are"} ${problem.size}px; nothing on a slide may be under 18px`
    case "small_target":
      return `${what} ${texts.length === 1 ? "is" : "are"} ${problem.size}px across; make each control at least 24px each way`
    case "contrast":
      return `${what} ${texts.length === 1 ? "has" : "have"} a contrast of ${problem.ratio}:1 (${problem.colors?.join(" on ")}), under WCAG AA`
    case "broken_image":
      return `the image ${quoted} did not load ${where}`
  }
}
