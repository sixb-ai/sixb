import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { FRAME_ASSETS, injectFrameAssets } from "../src/artifacts/frames/assets"

// A designed document cut into pages, in a real browser, through Playwright: at the module
// SIXB_PLAYWRIGHT names, in the engine SIXB_BROWSER names (chromium, webkit or firefox; chromium
// by default), and with SIXB_CHROMIUM naming a Chrome when Playwright has none of its own.
// Without SIXB_PLAYWRIGHT it skips.
//
//   SIXB_PLAYWRIGHT=<dir>/node_modules/playwright-core \
//   SIXB_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//   bun test ./packages/core/tests/artifact-document-pages.e2e.ts
const playwright = process.env.SIXB_PLAYWRIGHT ?? ""
const engine = process.env.SIXB_BROWSER ?? "chromium"

/** Letter, with 0.75in margins: a content box 672 by 912 pixels. */
const PAPER = { width: 816, height: 1056, margin: { top: 72, right: 72, bottom: 72, left: 72 } }

const paragraph = (label: string) =>
  `<p>${label}. Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris.</p>`
const paragraphs = (count: number, label: string) =>
  Array.from({ length: count }, (_, index) => paragraph(`${label} ${index + 1}`)).join("\n")

const section = (number: number) => `
<section class="part">
  <h2 id="part-${number}">Part ${number}</h2>
  ${paragraphs(3, `Part ${number} opening`)}
  <ol>${Array.from({ length: 14 }, (_, index) => `<li>Step ${index + 1} of part ${number}, long enough to wrap onto a second line of the page.</li>`).join("")}</ol>
  <table><thead><tr><th id="item-${number}">Item</th><th>Description</th><th>Amount</th></tr></thead><tbody>
  ${Array.from({ length: 24 }, (_, index) => `<tr><td>Row ${number}.${index + 1}</td><td>${index % 3 ? "Short" : "A much longer description of this line item"}</td><td>$${(index + 1) * 125}</td></tr>`).join("")}
  </tbody></table>
  <figure><svg width="480" height="200"><rect width="480" height="200" fill="#ddd"/></svg><figcaption>Figure ${number}</figcaption></figure>
  <pre>${Array.from({ length: 12 }, (_, index) => `line ${index + 1} of part ${number}`).join("\n")}</pre>
  ${paragraphs(4, `Part ${number} closing`)}
  <p>See <a class="web" href="https://example.com/part-${number}">the part's source</a>, or go <a class="back" href="#cover">back to the cover</a>.</p>
</section>`

/** A proposal of a cover and three parts, each starting a page; in a grid box when `grid`. */
const proposal = (grid = false) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Proposal</title>
<style>
  @page { size: letter; margin: 0.75in }
  body { font: 15px/1.5 Georgia, serif }
  .part { break-before: page }
  .doc { display: grid }
  table { width: 100%; border-collapse: collapse }
  td, th { border: 1px solid #999; padding: 4px }
  figure { margin: 16px 0 }
  pre { background: #f4f4f4; padding: 8px }
</style></head>
<body>${grid ? '<div class="doc">' : ""}
  <h1 id="cover">Proposal</h1>
  ${paragraphs(6, "Introduction")}
  ${[1, 2, 3].map(section).join("")}
${grid ? "</div>" : ""}</body></html>`

/**
 * A heading that would end a page: the block before it leaves room for the heading and not one
 * line after it.
 */
const HEADING_AT_THE_END = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<style>body { font: 16px/24px Georgia, serif } h2 { margin: 0; font-size: 20px; line-height: 30px } p { margin: 0 }</style>
</head><body>
  <div style="height: 860px"></div>
  <h2 id="kept">Kept with its text</h2>
  ${paragraphs(2, "Following")}
</body></html>`

/** What is taller than a page: an image, a word wider than a line, and a table row. */
const TOO_TALL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>body { font: 16px/24px Georgia, serif }</style></head><body>
  <p>Before the image.</p>
  <img alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/%3E" style="display: block; width: 600px; height: 1400px">
  <p>${"x".repeat(400)}</p>
  <table><thead><tr><th>Head</th></tr></thead><tbody><tr><td style="height: 1500px">Tall row</td></tr><tr><td>After</td></tr></tbody></table>
  <p id="end">The end.</p>
</body></html>`

/**
 * Layouts a page cuts differently from a column of blocks: a cover set taller than a page, columns
 * side by side, Japanese text, and a list numbered down.
 */
const LAYOUTS = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<style>
  body { font: 16px/24px Georgia, serif }
  p { margin: 0 0 12px }
  .cover { display: flex; flex-direction: column; justify-content: space-between; min-height: 1400px }
  .part { break-before: page }
  .columns { display: grid; grid-template-columns: 1fr 1fr; gap: 16px }
</style></head><body>
  <section class="cover"><h1 id="title">Cover</h1><p id="subtitle">Subtitle</p><p id="foot">Foot</p></section>
  <section class="part">
    <div style="height: 600px"></div>
    <div class="columns"><div id="main">${paragraphs(3, "Main")}</div><aside id="side">Beside it</aside></div>
  </section>
  <section class="part">
    <div style="height: 780px"></div>
    <p id="unspaced">${"日本語の文章です。".repeat(60)}</p>
  </section>
  <ol class="part" reversed>${Array.from({ length: 60 }, (_, index) => `<li>Item ${60 - index}</li>`).join("")}</ol>
</body></html>`

/**
 * Paragraphs of set lines at a page's end: one of two lines with room for one, and one of six
 * with room for five.
 */
const LINES = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  body { font: 16px/24px Georgia, serif }
  p { margin: 0; white-space: pre-line }
  .part { break-before: page }
</style></head><body>
  <div style="height: 872px"></div>
  <p id="two">First of two\nSecond of two</p>
  <section class="part">
    <div style="height: 792px"></div>
    <p id="six">${Array.from({ length: 6 }, (_, index) => `Line ${index + 1} of six`).join("\n")}</p>
  </section>
</body></html>`

/** A system font the page can be sent late, or nothing on a system with none of these. */
const LATE_FONT = [
  "/System/Library/Fonts/Supplemental/Courier New.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
].find((path) => existsSync(path))

/**
 * Text whose font the page asks for only once it is cut into pages, wider than its fallback: the
 * font arrives after the cut, as one can whose stylesheet applies late.
 */
const LATE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
  @font-face { font-family: Late; src: url(late.ttf); size-adjust: 140% }
  body { font: 16px/24px Georgia, serif }
  .sixb-paper-content p { font-family: Late, Georgia, serif }
</style></head>
<body>${paragraphs(24, "Late")}</body></html>`

/** A list of what a query returns, long enough to run onto several pages. */
const LIVE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>body { font: 16px/24px Georgia, serif }</style></head><body>
  <h1>Phases</h1>
  <ol><li data-sixb-each="query:phases"><span data-sixb-field="title">Phase</span></li></ol>
</body></html>`

/** What a query returns: one row for each title. */
const rows = (count: number) => ({
  kind: "objects",
  objects: Array.from({ length: count }, (_, index) => ({
    primaryId: `p${index}`,
    properties: { title: `Phase ${index + 1}` },
  })),
  total: count,
})

type Browser = {
  newPage(options?: object): Promise<Page>
  close(): Promise<void>
}
type Page = {
  goto(url: string): Promise<unknown>
  waitForSelector(selector: string, options?: object): Promise<unknown>
  evaluate<T, A = undefined>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>
  waitForFunction<A>(fn: (arg: A) => boolean, arg?: A, options?: object): Promise<unknown>
  addInitScript(fn: () => void): Promise<void>
  mouse: {
    click(x: number, y: number): Promise<void>
    move(x: number, y: number): Promise<void>
    wheel(x: number, y: number): Promise<void>
  }
  keyboard: { press(key: string): Promise<void> }
  close(): Promise<void>
}

let browser: Browser
let server: ReturnType<typeof Bun.serve>
const documents = new Map<string, string>()
/** What each query answers, served beside the runtime as a page opened alone reads it. */
const queries = new Map<string, unknown>()

beforeAll(async () => {
  if (!playwright) return
  const module = (await import(playwright)) as Record<
    string,
    { launch(options: object): Promise<Browser> }
  >
  const type = module[engine]
  if (!type) throw new Error(`[Sixb] No browser engine "${engine}" in ${playwright}`)
  browser = await type.launch(
    engine === "chromium" && process.env.SIXB_CHROMIUM
      ? { executablePath: process.env.SIXB_CHROMIUM }
      : {}
  )
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname.slice(1)
      const html = documents.get(path)
      if (html) {
        const page = injectFrameAssets(html, "document", "document.html", PAPER)
        return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } })
      }
      if (path === "late.ttf" && LATE_FONT) {
        // Long enough that the cut is made before it arrives.
        return Bun.sleep(300).then(() => new Response(Bun.file(LATE_FONT)))
      }
      const query = /^__sixb\/queries\/([a-z0-9-]+)\.json$/.exec(path)?.[1]
      if (query)
        return Response.json(queries.get(query) ?? null, { status: queries.has(query) ? 200 : 404 })
      const asset = FRAME_ASSETS[path]
      if (!asset) return new Response("Not found", { status: 404 })
      return new Response(asset.body, { headers: { "content-type": asset.type } })
    },
  })
})

afterAll(async () => {
  await browser?.close()
  server?.stop(true)
})

/** Opens `html` as its pages, the links it asks the app to open collected in `window.links`. */
async function open(name: string, html: string, hash = "sixb-pages", width = 1000): Promise<Page> {
  documents.set(name, html)
  const page = await browser.newPage({ viewport: { width, height: 1200 } })
  await page.addInitScript(() => {
    const links: string[] = []
    Object.assign(window, { links })
    window.addEventListener("message", (event) => {
      if (event.data?.event === "link") links.push(event.data.params.url)
    })
  })
  await page.goto(`${server.url}${name}#${hash}`)
  // Bounded below the test's own timeout, so a cut that never ends fails by name.
  if (hash.includes("sixb-pages"))
    await page.waitForSelector("html[data-sixb-pages]", { timeout: 10_000 })
  return page
}

/** The text of the document as one sheet, before anything is cut. */
async function wordsUncut(name: string, html: string): Promise<string> {
  const page = await open(`${name}-sheet`, html, "")
  const words = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ""))
  await page.close()
  return words
}

/** Where `selector` is, on the first sheet that shows it. */
function pointAt(page: Page, selector: string, index = 0) {
  return page.evaluate(
    ({ selector, index }) => {
      const element = document.querySelectorAll(selector)[index] as HTMLElement
      element.scrollIntoView({ block: "center" })
      const rect = element.getBoundingClientRect()
      const sheet = element.closest(".sixb-paper")?.getAttribute("data-page")
      return { x: rect.left + 4, y: rect.top + rect.height / 2, page: Number(sheet) }
    },
    { selector, index }
  )
}

setDefaultTimeout(20_000)

describe.skipIf(!playwright)(`a designed document's pages in ${engine}`, () => {
  test("holds every part of the document once, each page within its paper", async () => {
    // Reproduce by returning null from place() whatever fits: everything piles onto one page and
    // runs past its edge.
    for (const grid of [false, true]) {
      const html = proposal(grid)
      const page = await open(`proposal-${grid}.html`, html)
      const pages = await page.evaluate(() => {
        const contents = Array.from(document.querySelectorAll(".sixb-paper-content"))
        const ids = Array.from(document.querySelectorAll("[id]"), (element) => element.id)
        // A table's header repeats on each page it runs onto: its words counted once.
        for (const header of Array.from(
          document.querySelectorAll("table[data-sixb-continued] > thead")
        )) {
          header.remove()
        }
        return {
          count: Number(document.documentElement.dataset.sixbPages),
          sheets: contents.length,
          overflowing: contents.filter((content) => content.scrollHeight > content.clientHeight)
            .length,
          duplicateIds: ids.length - new Set(ids).size,
          words: (document.querySelector(".sixb-pages") as HTMLElement).innerText.replace(
            /\s+/g,
            ""
          ),
        }
      })
      expect(pages.sheets).toBe(pages.count)
      // The cover, then each part on pages of its own, its forced break kept inside the grid too.
      expect(pages.count).toBeGreaterThanOrEqual(7)
      expect(pages.overflowing).toBe(0)
      // Reproduce by repeating a table's header with its ids: each part's header id is doubled.
      expect(pages.duplicateIds).toBe(0)
      expect(pages.words).toBe(await wordsUncut(`proposal-${grid}`, html))
      for (const number of [1, 2, 3]) {
        const first = await page.evaluate(
          (number) =>
            document
              .querySelector(`#part-${number}`)
              ?.closest(".sixb-paper-content")
              ?.firstElementChild?.textContent?.trim()
              .startsWith(`Part ${number}`),
          number
        )
        expect(first).toBe(true)
      }
      await page.close()
    }
  })

  test("sets its pages on one stage, whatever background the document gives itself", async () => {
    // Reproduce by dropping the stage's background from `html.sixb-pages`: the document's white
    // shows on both sides of the pages. Or by styling the pages' holder as `.sixb-pages` alone,
    // which the root has too: the stage shrinks to the paper, and the pages are scaled twice.
    const html = `<!doctype html><html><head><style>html, body { background: #fff; } html { max-width: 700px; padding: 10px; }</style></head><body>${paragraph("Only")}</body></html>`
    for (const width of [1600, 780]) {
      const page = await open(`stage-${width}.html`, html, "sixb-pages", width)
      const stage = await page.evaluate(() => {
        const paper = document.querySelector(".sixb-paper")?.getBoundingClientRect()
        const probe = document.body.appendChild(document.createElement("i"))
        probe.style.background = "var(--sixb-stage)"
        return {
          color: getComputedStyle(probe).backgroundColor,
          root: getComputedStyle(document.documentElement).backgroundColor,
          body: getComputedStyle(document.body).backgroundColor,
          bodyWidth: document.body.getBoundingClientRect().width,
          paper: [Math.round(paper?.left ?? 0), Math.round(paper?.width ?? 0)],
        }
      })
      expect(stage.color).not.toBe("rgb(255, 255, 255)")
      expect(stage.root).toBe(stage.color)
      expect(stage.body).toBe(stage.color)
      expect(stage.bodyWidth).toBe(width)
      // At full size with room for it, else scaled once to fit between the stage's 16px sides.
      expect(stage.paper).toEqual(width === 1600 ? [392, 816] : [16, 748])
      await page.close()
    }
  })

  test("keeps a document's own div and overflow rules off its pages' stage", async () => {
    // Reproduce by dropping `background: none` from the pages' holder, which is as wide as the
    // stage: the document's color fills it. Or by dropping `overflow: visible` from the root and
    // the body: the pages past the first cannot be scrolled to.
    const html = `<!doctype html><html><head><style>html, body { height: 100%; overflow: hidden; } div { background: #fafad2; }</style></head><body>${paragraphs(40, "Rules")}</body></html>`
    const page = await open("own-rules.html", html)
    const painted = await page.evaluate(() =>
      [".sixb-paper-content", "body > .sixb-pages"].map((selector) => {
        const element = document.querySelector(selector)
        return element && getComputedStyle(element).backgroundColor
      })
    )
    expect(painted).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"])

    await page.mouse.move(500, 600)
    await page.mouse.wheel(0, 400)
    await page.waitForFunction(() => window.scrollY > 0, undefined, { timeout: 5_000 })
    await page.close()
  })

  test("gives every page the background the document gives its body", async () => {
    // Reproduce by dropping paintPaper(): every page is white, under text chosen for a dark one.
    // The last case fails when only its call as the theme changes is dropped, and the animated one
    // when the stage's rules leave the body its transition: the pages are read halfway to it.
    const painted = async (name: string, css: string) => {
      const html = `<!doctype html><html><head><style>${css}</style></head><body>${paragraphs(20, name)}</body></html>`
      const page = await open(`paper-${name}.html`, html)
      const read = () =>
        page.evaluate(() => {
          const stage = getComputedStyle(document.body).backgroundColor
          const sheets = Array.from(document.querySelectorAll(".sixb-paper"), (sheet) => {
            const { backgroundColor, backgroundImage } = getComputedStyle(sheet)
            return backgroundImage === "none" ? backgroundColor : backgroundImage.split("(")[0]
          })
          return { stage, count: sheets.length, papers: Array.from(new Set(sheets)) }
        })
      return { page, read }
    }

    const dark = "rgb(11, 16, 32)"
    for (const [name, css, paper] of [
      ["none", "", "rgb(255, 255, 255)"],
      ["transparent", "body { background: transparent; }", "rgb(255, 255, 255)"],
      ["dark", "body { background: #0b1020; color: #e8ecff; }", dark],
      ["root", "html { background: #0b1020; }", "rgb(255, 255, 255)"],
      ["gradient", "body { background: linear-gradient(#000, #036); }", "linear-gradient"],
      ["animated", "* { transition: all 1s; } body { background: #0b1020; }", dark],
    ] as const) {
      const { page, read } = await painted(name, css)
      const shown = await read()
      expect(shown.count).toBeGreaterThan(1)
      expect([name, shown.stage, shown.papers]).toEqual([name, "rgb(244, 244, 244)", [paper]])
      await page.close()
    }

    const { page, read } = await painted("token", "body { background: var(--card); }")
    expect((await read()).papers).toEqual(["rgb(255, 255, 255)"])
    await page.evaluate(() => {
      const params = { dark: true, tokens: { "--card": "#0b1020" } }
      window.postMessage({ protocol: "sixb-frame/1", id: 1, method: "theme", params }, "*")
    })
    await page.waitForFunction(
      (dark) =>
        getComputedStyle(document.querySelector(".sixb-paper") as Element).backgroundColor === dark,
      dark,
      { timeout: 5_000 }
    )
    await page.close()
  })

  test("follows a web link and a link within the document on a later page", async () => {
    // Reproduce by marking every sheet past the first inert: the click lands on the sheet, and no
    // link is followed.
    const page = await open("links.html", proposal())
    const web = await pointAt(page, "a.web", 2)
    expect(web.page).toBeGreaterThan(1)
    await page.mouse.click(web.x, web.y)
    // The app is asked to open it by a message, which arrives after the click.
    await page.waitForFunction(
      () => (window as unknown as { links: string[] }).links.length > 0,
      undefined,
      { timeout: 5_000 }
    )
    expect(await page.evaluate(() => (window as unknown as { links: string[] }).links)).toEqual([
      "https://example.com/part-3",
    ])

    const back = await pointAt(page, "a.back", 2)
    await page.mouse.click(back.x, back.y)
    const cover = await page.evaluate(
      () => document.querySelector("#cover")?.getBoundingClientRect().top ?? -1
    )
    expect(cover).toBeGreaterThanOrEqual(0)
    expect(cover).toBeLessThan(200)
    await page.close()
  })

  test("selects text on any page, and across pages once", async () => {
    // Reproduce by marking every sheet past the first inert: nothing past the first page selects.
    const page = await open("select.html", proposal())
    const selected = await page.evaluate(() => {
      const heading = document.querySelector("#part-3") as HTMLElement
      const range = document.createRange()
      range.selectNodeContents(heading)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(range)
      return getSelection()?.toString()
    })
    expect(selected).toBe("Part 3")

    await page.keyboard.press("ControlOrMeta+a")
    const all = await page.evaluate(() => getSelection()?.toString() ?? "")
    for (const heading of ["Proposal", "Part 1", "Part 2", "Part 3"]) {
      expect(all.split("\n").filter((line) => line.trim() === heading)).toHaveLength(1)
    }
    await page.close()
  })

  test("carries a table's header and columns, and a list's numbering, onto the next page", async () => {
    // Reproduce by dropping the colgroup and thead from continuation(): the table goes on with no
    // header and columns of other widths.
    const page = await open("tables.html", proposal())
    const cut = await page.evaluate(() => {
      const widths = (table: HTMLTableElement) =>
        Array.from(table.tBodies[0]?.rows[0]?.cells ?? [], (cell) =>
          Math.round(cell.getBoundingClientRect().width)
        )
      const tables = Array.from(
        document.querySelectorAll<HTMLTableElement>("table[data-sixb-continued]")
      ).map((table) => {
        const before = table.closest(".sixb-paper")?.previousElementSibling
        const original = Array.from(before?.querySelectorAll<HTMLTableElement>("table") ?? []).at(
          -1
        )
        return {
          header: table.tHead?.textContent?.replace(/\s+/g, ""),
          same: original ? widths(original).join() === widths(table).join() : false,
        }
      })
      const lists = Array.from(
        document.querySelectorAll<HTMLOListElement>("ol[data-sixb-continued]")
      ).map((list) => {
        const items = Array.from(list.children)
        const step = items
          .find((item) => !item.hasAttribute("data-sixb-continued"))
          ?.textContent?.match(/Step (\d+)/)?.[1]
        const shown =
          list.start + items.findIndex((item) => !item.hasAttribute("data-sixb-continued"))
        return { step: Number(step), shown }
      })
      return { tables, lists }
    })
    expect(cut.tables.length).toBeGreaterThan(0)
    for (const table of cut.tables)
      expect(table).toEqual({ header: "ItemDescriptionAmount", same: true })
    for (const list of cut.lists) expect(list.shown).toBe(list.step)
    await page.close()
  })

  test("keeps a heading with what follows it", async () => {
    // Reproduce by leaving out the headings fill() moves on: the heading ends the first page.
    const page = await open("heading.html", HEADING_AT_THE_END)
    const placed = await page.evaluate(() => {
      const sheet = (element: Element | null) =>
        element?.closest(".sixb-paper")?.getAttribute("data-page")
      return {
        heading: sheet(document.querySelector("#kept")),
        text: sheet(document.querySelector("p")),
      }
    })
    expect(placed).toEqual({ heading: "2", text: "2" })
    await page.close()
  })

  test("cuts its pages again when the data it shows changes", async () => {
    // Reproduce by having paginate() start from the body it cut last rather than the one the new
    // data was shown in: the 80 rows read first stay.
    queries.set("phases", rows(80))
    const page = await open("live.html", LIVE)
    await page.waitForFunction(
      () => document.querySelectorAll("li:not([data-sixb-continued])").length === 80,
      undefined,
      { timeout: 10_000 }
    )
    const before = await page.evaluate(() => Number(document.documentElement.dataset.sixbPages))
    expect(before).toBeGreaterThan(1)

    queries.set("phases", rows(140))
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent("sixb:query", { detail: { name: "phases" } }))
    )
    await page.waitForFunction(
      () => document.querySelectorAll("li:not([data-sixb-continued])").length === 140,
      undefined,
      { timeout: 10_000 }
    )
    const after = await page.evaluate(() => {
      const contents = Array.from(document.querySelectorAll(".sixb-paper-content"))
      const titles = Array.from(document.querySelectorAll("li"), (item) =>
        item.textContent?.trim()
      ).filter(Boolean)
      return {
        pages: Number(document.documentElement.dataset.sixbPages),
        sheets: contents.length,
        overflowing: contents.filter((content) => content.scrollHeight > content.clientHeight)
          .length,
        titles: new Set(titles).size,
      }
    })
    expect(after.pages).toBeGreaterThan(before)
    expect(after.sheets).toBe(after.pages)
    expect(after.overflowing).toBe(0)
    expect(after.titles).toBe(140)
    await page.close()
  })

  test("cuts a tall cover, side-by-side columns, unspaced text and a list numbered down", async () => {
    const page = await open("layouts.html", LAYOUTS)
    const placed = await page.evaluate(() => {
      const sheet = (selector: string) =>
        Number(document.querySelector(selector)?.closest(".sixb-paper")?.getAttribute("data-page"))
      const numbers: number[] = []
      for (const list of Array.from(document.querySelectorAll<HTMLOListElement>("ol[reversed]"))) {
        let number = list.start
        for (const item of Array.from(list.children)) {
          if (!item.hasAttribute("data-sixb-continued")) numbers.push(number)
          number -= 1
        }
      }
      const contents = Array.from(document.querySelectorAll(".sixb-paper-content"))
      return {
        cover: [sheet("#title"), sheet("#subtitle"), sheet("#foot")],
        columns: [sheet("#main"), sheet("#side")],
        part: sheet(".part"),
        unspaced: [sheet("#unspaced"), sheet("p[data-sixb-continued]")],
        numbers,
        overflowing: contents.filter((content) => content.scrollHeight > content.clientHeight)
          .length,
      }
    })
    // Reproduce by keeping a tall element's own min-height when it is cut: each of the cover's
    // three parts goes on a page of its own.
    expect(placed.cover).toEqual([1, 1, 1])
    // Reproduce by not keeping a one-line grid whole: the first column starts on the part's page
    // and the one beside it on the next.
    expect(placed.columns).toEqual([placed.part + 1, placed.part + 1])
    // Reproduce by breaking text only at spaces: the paragraph moves whole to the next page.
    expect(placed.unspaced).toEqual([placed.part + 2, placed.part + 3])
    // Reproduce by counting a reversed list's continuation up rather than down.
    expect(placed.numbers).toEqual(Array.from({ length: 60 }, (_, index) => 60 - index))
    expect(placed.overflowing).toBe(0)
    await page.close()
  })

  test("leaves no paragraph a single line on either side of a page's end", async () => {
    // Reproduce by not honouring orphans and widows: "Second of two" goes on a page of its own,
    // and so does "Line 6 of six".
    const page = await open("lines.html", LINES)
    const placed = await page.evaluate(() => {
      const sheet = (element: Element | null) =>
        Number(element?.closest(".sixb-paper")?.getAttribute("data-page"))
      const lines = (element: Element | null) =>
        (element?.textContent ?? "").split("\n").filter((line) => line.trim()).length
      const two = document.querySelector("#two")
      const six = document.querySelector("#six")
      const rest = document.querySelector("p[data-sixb-continued]")
      return {
        two: [sheet(two), lines(two)],
        six: [sheet(six), lines(six)],
        rest: [sheet(rest), lines(rest)],
      }
    })
    expect(placed.two).toEqual([2, 2])
    expect(placed.six).toEqual([3, 4])
    expect(placed.rest).toEqual([4, 2])
    await page.close()
  })

  test.skipIf(!LATE_FONT)("cuts its pages again when a font arrives late", async () => {
    // Reproduce by not cutting again once document.fonts is ready: the pages keep the fallback's
    // cut, and the wider font runs past their edges.
    const page = await open("late.html", LATE)
    await page.waitForFunction(() => document.fonts.check("16px Late"), undefined, {
      timeout: 10_000,
    })
    await page.waitForFunction(
      () => {
        const contents = Array.from(document.querySelectorAll(".sixb-paper-content"))
        return (
          document.documentElement.hasAttribute("data-sixb-pages") &&
          contents.length > 0 &&
          contents.every((content) => content.scrollHeight <= content.clientHeight)
        )
      },
      undefined,
      { timeout: 10_000 }
    )
    await page.close()
  })

  test("places what is taller than a page alone on one, and goes on after it", async () => {
    // Reproduce by moving a whole element on even at the top of a page: it never finds one it
    // fits, the cut never ends, and the pages never show.
    const page = await open("tall.html", TOO_TALL)
    const placed = await page.evaluate(() => {
      const sheet = (selector: string) =>
        Number(document.querySelector(selector)?.closest(".sixb-paper")?.getAttribute("data-page"))
      const cells = Array.from(document.querySelectorAll("td"), (cell) => cell.textContent)
      return {
        pages: Number(document.documentElement.dataset.sixbPages),
        image: sheet("img"),
        end: sheet("#end"),
        cells,
      }
    })
    expect(placed.image).toBe(2)
    expect(placed.cells).toEqual(["Tall row", "After"])
    expect(placed.end).toBe(placed.pages)
    await page.close()
  })
})
