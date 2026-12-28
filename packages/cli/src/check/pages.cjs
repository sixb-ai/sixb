// Looks at a version as its reader sees it, in a headless browser: `sixb artifacts check` runs it.
//
//   node pages.cjs <job.json>
//
// The job holds where the version's frame is served, how it is laid out, the themes to send it, the
// probe that measures a page, the folder its pictures go to, and the time the check has.
//
// A deck shows at 1280×720 with each slide filling the page, and every slide is measured in each
// theme and pictured in the first. A page loads at 1280px and at a phone's 390px, is measured in
// each theme, its top 4000px, and pictured at each width. A canvas's boards load each at its own
// size, four at a time, measured as a page is and pictured as boards/<id>.png; then the whole canvas
// as it opens is pictured as overview.png. A designed document loads as one sheet at its paper's
// width, and is measured whole, but not for what only a screen has, small text and small controls;
// without paper, that sheet is pictured as document.png. It is measured the same way at a phone's
// 390px, as the app shows it there, and pictured as phone.png. With paper, it is then cut into its
// pages, each checked for what runs past its edge, and pictured as page-NN.png.
//
// It writes one line of JSON:
// { layout, slides, pages?, problems, errors, screenshots, oversized, stalls, overview?, stopped? }
// or { skipped }.
//
// A page can stop answering, with a script that never yields or a font that never loads. So every
// wait on it is bounded, and when one runs out, or the deadline passes, the check reports what it
// found so far and exits: Playwright kills the browser it launched when node exits.
"use strict"

const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const { launchBrowser, report } = require("./browser.cjs")

const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const { layout, url, entry, out, probe, themes, deadlineMs } = job

/** The most one step waits on the page: its fonts, a slide's measure, a screenshot. */
const STEP_MS = 10_000
const PROTOCOL = "sixb-frame/1"
/** A phone's screen, where pages and designed documents are checked too. */
const PHONE = { name: "phone", width: 390, height: 844 }
/** The widths a page is checked at: a laptop's, and a phone's. */
const VIEWS = [{ name: "desktop", width: 1280, height: 800 }, PHONE]
/** How much of a page the check measures and shows, from its top. */
const PAGE_HEIGHT = 4000
/** How much of a designed document the check measures as one sheet, and how many pages it shoots. */
const DOCUMENT_HEIGHT = 16_000
const MAX_PAGES = 40
/** What the probe judges of a screen, which paper does not have. */
const SCREEN_ONLY = new Set(["small_text", "small_target"])

/**
 * How large a board's page draws, in CSS pixels: its document's scroll size, or its largest
 * element's, which a page that clips its overflow still lays out, such as a fixed 1280×720 frame.
 * Run in the page.
 */
function contentSize() {
  const root = document.documentElement
  let w = Math.max(root.scrollWidth, document.body?.scrollWidth ?? 0)
  let h = Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0)
  for (const element of document.body?.querySelectorAll("*") ?? []) {
    const rect = element.getBoundingClientRect()
    w = Math.max(w, rect.width)
    h = Math.max(h, rect.height)
  }
  return { w: Math.round(w), h: Math.round(h) }
}

/** How far a page may pass its board before it is too large for it: a scrollbar, a rounding. */
const slack = (size) => Math.max(4, Math.round(size * 0.02))

/** How many of a canvas's boards the check opens at once, each in a browser context of its own. */
const LANES = 4
/** A laptop's width, and reduced motion: what animates in is measured and shown where it lands. */
const PAGE_OPTIONS = {
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
  reducedMotion: "reduce",
}
const NOUN = `the ${layout}`

/** What the check has found so far, which a check that stops early reports. */
const found = {
  layout,
  slides: 0,
  problems: [],
  errors: [],
  screenshots: [],
  // A canvas's boards whose page draws larger than the board shows.
  oversized: [],
  // A canvas's boards that stopped answering, which the check went on without.
  stalls: [],
  overview: undefined,
}
/** A canvas's boards by their place in it: its lanes finish in any order. */
let boardOrder = new Map()
const byBoard = (left, right) =>
  (boardOrder.get(left.board) ?? 0) - (boardOrder.get(right.board) ?? 0)
const findings = () => ({
  ...found,
  errors: [...new Set(found.errors)].slice(0, 10),
  problems: [...found.problems].sort(byBoard),
  screenshots: [...found.screenshots].sort((left, right) =>
    byBoard({ board: shotBoard(left) }, { board: shotBoard(right) })
  ),
})
const shotBoard = (file) => path.basename(file, ".png")

class Stalled extends Error {}

/** `promise`, or a {@link Stalled} naming `what` once it has taken `ms`. */
function within(what, promise, ms = STEP_MS) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Stalled(`${what} did not respond within ${ms / 1000} seconds`)),
        ms
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

/** A stall: a bound of the check's, or one of Playwright's, ran out. */
function isStall(error) {
  return error instanceof Stalled || error?.name === "TimeoutError"
}

/**
 * A page the check opens, with what it reports of loading listened for, and the ways to drive it,
 * each bounded and named after the step `stepOf` says it is at.
 */
function openTab(page, stepOf) {
  const { errors } = found
  const failed = (message) => errors.push(message)
  page.on("pageerror", (error) => errors.push(error.message))
  // A file that fails names itself; Chromium's console line for it does not.
  const local = (address) => address.replace(url, "")
  // The command serves the version's queries, and says itself which failed.
  const isQuery = (address) => local(address).startsWith("__sixb/queries/")
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      errors.push(message.text())
    }
  })
  page.on("requestfailed", (request) => failed(`${local(request.url())} did not load`))
  page.on("response", (response) => {
    if (response.status() >= 400 && !isQuery(response.url())) {
      failed(`${local(response.url())} did not load (${response.status()})`)
    }
  })

  // A font or a library from a CDN may be out of reach; the entry is measured as it loaded.
  const load = async (path) => {
    await page
      .goto(`${url}${path}`, { waitUntil: "load", timeout: 15_000 })
      .catch((error) => failed(`${NOUN} did not finish loading: ${error.message}`))
    // Each theme is measured as it settles, not on its way there.
    await within(
      stepOf(),
      page.addStyleTag({
        content:
          "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; }",
      })
    ).catch(() => {})
    await within(
      `${NOUN}'s fonts`,
      page.evaluate(() => document.fonts?.ready)
    ).catch(() => {})
  }
  const settle = () =>
    within(
      stepOf(),
      page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
      )
    )
  const send = (method, params) =>
    within(
      stepOf(),
      page.evaluate(
        ({ protocol, method, params }) =>
          window.postMessage({ protocol, id: 0, method, params }, "*"),
        { protocol: PROTOCOL, method, params }
      )
    )
  return { page, load, settle, send }
}

/**
 * A canvas's boards, each at its own size in each theme, a few at once. Each lane is a browser
 * context of its own, so a board that stops answering costs only its lane, which goes on in a new
 * one. A board's first theme is screenshot as boards/<id>.png. Then the whole canvas as it opens.
 * Returns whether a board stalled.
 */
async function checkCanvas(browser) {
  const { boards } = job
  boardOrder = new Map(boards.map((board, index) => [board.id, index]))
  fs.mkdirSync(path.join(out, "boards"), { recursive: true })

  const names = Object.keys(themes)
  const waiting = [...boards]
  let stalled = false

  const open = async () => {
    const context = await within("the browser", browser.newContext(PAGE_OPTIONS))
    let step = NOUN
    const tab = openTab(await within("the browser", context.newPage()), () => step)
    return { ...tab, context, at: (next) => (step = next) }
  }

  const checkBoard = async (tab, board) => {
    tab.at(`board '${board.id}'`)
    await tab.page.setViewportSize({ width: board.w, height: Math.min(board.h, PAGE_HEIGHT) })
    await tab.load(board.file.split("/").map(encodeURIComponent).join("/"))

    for (const [index, name] of names.entries()) {
      const step = tab.at(`board '${board.id}' in ${name} mode`)
      await tab.send("theme", themes[name])
      await tab.settle()
      for (const problem of await within(step, tab.page.evaluate(`(${probe})("page")`))) {
        found.problems.push({ ...problem, board: board.id, theme: name })
      }
      if (index > 0) continue
      const page = await within(step, tab.page.evaluate(contentSize))
      if (page.w > board.w + slack(board.w) || page.h > board.h + slack(board.h)) {
        found.oversized.push({ board: board.id, w: board.w, h: board.h, page })
      }
      const file = path.join(out, "boards", `${board.id}.png`)
      await tab.page.screenshot({ path: file, timeout: STEP_MS })
      found.screenshots.push(file)
    }
  }

  const lane = async () => {
    let tab = await open()
    for (let board = waiting.shift(); board; board = waiting.shift()) {
      try {
        await checkBoard(tab, board)
      } catch (error) {
        if (!isStall(error)) throw error
        stalled = true
        found.stalls.push({
          board: board.id,
          message:
            error instanceof Stalled
              ? error.message
              : `board '${board.id}' did not respond in time`,
        })
        // Its page may be frozen and keep its context from closing: exiting kills both.
        void within("the browser", tab.context.close(), 5_000).catch(() => {})
        tab = await open()
      }
    }
    await within("the browser", tab.context.close(), 5_000).catch(() => {})
  }

  await Promise.all(Array.from({ length: Math.min(LANES, boards.length) }, lane))
  await overview(browser)
  return stalled
}

/**
 * The whole canvas as the app opens it, with each board its picture, screenshot as overview.png.
 * One that fails leaves the check as it is.
 */
async function overview(browser) {
  if (!job.overview) return

  const { html, width, height } = job.overview
  const source = path.join(out, "overview.html")
  fs.writeFileSync(source, html)
  let context
  try {
    const options = { viewport: { width, height }, deviceScaleFactor: 1 }
    context = await within("the overview", browser.newContext(options))
    const page = await within("the overview", context.newPage())
    await page.goto(pathToFileURL(source).href, { waitUntil: "load", timeout: 15_000 })
    const file = path.join(out, "overview.png")
    await page.screenshot({ path: file, timeout: STEP_MS })
    found.overview = file
  } catch {
    // Without it, there is still each board's picture.
  } finally {
    fs.rmSync(source, { force: true })
    if (context) await within("the browser", context.close(), 5_000).catch(() => {})
  }
}

async function main() {
  const browser = await launchBrowser()
  if (!browser) return { skipped: "no_browser" }

  let step = NOUN
  let stalled = false
  try {
    if (layout === "canvas") {
      stalled = await checkCanvas(browser)
      return findings()
    }
    const { page, load, settle, send } = openTab(await browser.newPage(PAGE_OPTIONS), () => step)
    const { problems, screenshots } = found
    if (layout === "document") {
      await checkDocument({ page, load, settle, send }, (next) => (step = next))
      return findings()
    }
    if (layout === "page") {
      for (const view of VIEWS) {
        step = `the page at ${view.width}px`
        await page.setViewportSize({ width: view.width, height: view.height })
        await load(entry)
        for (const [index, name] of Object.keys(themes).entries()) {
          step = `the page at ${view.width}px in ${name} mode`
          await send("theme", themes[name])
          await settle()
          // The page in one view, up to its cut: the probe judges only what the viewport shows.
          const height = await within(
            step,
            page.evaluate(() => document.documentElement.scrollHeight)
          )
          await page.setViewportSize({
            width: view.width,
            height: Math.max(view.height, Math.min(PAGE_HEIGHT, height)),
          })
          await settle()
          for (const problem of await within(step, page.evaluate(`(${probe})("page")`))) {
            problems.push({ ...problem, view: view.name, theme: name })
          }
          if (index === 0) {
            const file = path.join(out, `${view.name}.png`)
            await page.screenshot({ path: file, timeout: STEP_MS })
            screenshots.push(file)
          }
          await page.setViewportSize({ width: view.width, height: view.height })
        }
      }
      return findings()
    }
    await load(`${entry}#sixb-fill`)
    found.slides = await within(
      step,
      page.evaluate(() => document.querySelectorAll("section.slide").length)
    )
    for (const [index, name] of Object.keys(themes).entries()) {
      step = `the deck in ${name} mode`
      await send("theme", themes[name])
      for (let slide = 1; slide <= found.slides; slide++) {
        step = `slide ${slide} in ${name} mode`
        await send("goto", { slide })
        await page.waitForFunction(
          (slide) =>
            document.querySelectorAll("section.slide")[slide - 1]?.hasAttribute("data-current"),
          slide,
          { timeout: 5_000 }
        )
        await settle()
        for (const problem of await within(step, page.evaluate(`(${probe})(${slide})`))) {
          problems.push({ ...problem, slide, theme: name })
        }
        for (const problem of await photoContrast(page, slide, step)) {
          problems.push({ ...problem, slide, theme: name })
        }
        if (index === 0) {
          const file = path.join(out, `slide-${String(slide).padStart(2, "0")}.png`)
          await page.screenshot({ path: file, timeout: STEP_MS })
          screenshots.push(file)
        }
      }
    }
    return findings()
  } catch (error) {
    // Playwright's own timeouts, for a slide that never shows or a screenshot never taken, are
    // stalls too.
    if (!isStall(error)) throw error
    stalled = true
    return {
      ...findings(),
      stopped: error instanceof Stalled ? error.message : `${step} did not respond in time`,
    }
  } finally {
    // A page that stalled may not let its browser close; exiting kills it.
    if (!stalled) await within("the browser", browser.close(), 5_000).catch(() => {})
  }
}

/**
 * A designed document: as one sheet at its paper's width and at a phone's, measured whole up to its
 * cut, then, with paper, as its pages, each checked for what runs past its edge and screenshot. In
 * the first theme: the paper is white in any.
 */
async function checkDocument({ page, load, settle, send }, at) {
  const { problems, screenshots } = found
  const theme = Object.keys(themes)[0]
  at(NOUN)
  await page.setViewportSize({ width: 1280, height: 900 })
  await load(entry)
  const paper = await within(
    NOUN,
    page.evaluate(() =>
      (document.querySelector("script[data-sixb-paper]")?.getAttribute("data-sixb-paper") ?? "")
        .split(" ")
        .map(Number)
    )
  )
  const sheet = paper[0] > 0 ? paper[0] : 0
  // The sheet and the stage around it, wider than a phone's layout.
  const width = Math.max(Math.ceil(sheet || 816) + 64, 760)
  await page.setViewportSize({ width, height: 900 })
  await send("theme", themes[theme])
  await settle()
  const height = await within(
    NOUN,
    page.evaluate(() => document.documentElement.scrollHeight)
  )
  await page.setViewportSize({ width, height: Math.max(900, Math.min(DOCUMENT_HEIGHT, height)) })
  await settle()
  for (const problem of await within(NOUN, page.evaluate(`(${probe})("page")`))) {
    if (!SCREEN_ONLY.has(problem.code)) problems.push({ ...problem, theme })
  }
  if (!sheet) {
    const file = path.join(out, "document.png")
    await page.screenshot({ path: file, timeout: STEP_MS })
    screenshots.push(file)
  }

  // On a phone the app shows it as one sheet at the screen's width, where a fixed grid column
  // or a wide table runs off the side.
  at(`${NOUN} on a phone`)
  await page.setViewportSize({ width: PHONE.width, height: PHONE.height })
  await settle()
  const tall = await within(
    NOUN,
    page.evaluate(() => document.documentElement.scrollHeight)
  )
  await page.setViewportSize({
    width: PHONE.width,
    height: Math.max(PHONE.height, Math.min(PAGE_HEIGHT, tall)),
  })
  await settle()
  for (const problem of await within(NOUN, page.evaluate(`(${probe})("page")`))) {
    if (!SCREEN_ONLY.has(problem.code)) problems.push({ ...problem, view: "phone", theme })
  }
  const phone = path.join(out, "phone.png")
  await page.screenshot({ path: phone, timeout: STEP_MS })
  screenshots.push(phone)
  if (!sheet) return

  at(`${NOUN}'s pages`)
  await page.setViewportSize({ width, height: 1200 })
  await load(`${entry}?pages#sixb-pages`)
  await send("theme", themes[theme])
  await page.waitForSelector("html[data-sixb-pages]", { timeout: STEP_MS })
  await settle()
  found.pages = await within(
    `${NOUN}'s pages`,
    page.evaluate(() => Number(document.documentElement.dataset.sixbPages) || 0)
  )
  for (const problem of await within(`${NOUN}'s pages`, page.evaluate(pastPageEdges))) {
    problems.push({ ...problem, theme })
  }
  const sheets = await page.$$(".sixb-paper")
  for (const [index, each] of sheets.slice(0, MAX_PAGES).entries()) {
    const file = path.join(out, `page-${String(index + 1).padStart(2, "0")}.png`)
    await each.screenshot({ path: file, timeout: STEP_MS })
    screenshots.push(file)
  }
}

/**
 * What runs past a page's content box, which cuts it off: on each page, each element on it that
 * reaches past its right or bottom edge, such as a table too wide or an image too tall for the page.
 * Only the outermost of what nests: what it holds runs past with it, and the box that runs past is
 * the one to fit.
 */
function pastPageEdges() {
  const problems = []
  for (const [index, content] of document.querySelectorAll(".sixb-paper-content").entries()) {
    const box = content.getBoundingClientRect()
    const past = []
    for (const element of content.querySelectorAll("*")) {
      if (past.some((outer) => outer.element.contains(element))) continue
      for (const rect of element.getClientRects()) {
        if (rect.width < 1 || rect.height < 1) continue
        if (rect.right > box.right + 1 || rect.bottom > box.bottom + 1) {
          past.push({ element, rect })
          break
        }
      }
    }
    for (const { element, rect } of past.slice(0, 5)) {
      const classes = Array.from(element.classList)
      problems.push({
        code: "outside",
        page: index + 1,
        rect: {
          x: Math.round(rect.left - box.left),
          y: Math.round(rect.top - box.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        text:
          (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60) ||
          element.tagName.toLowerCase(),
        selector: `${element.tagName.toLowerCase()}${classes.length > 0 ? `.${classes.join(".")}` : ""}`,
      })
    }
  }
  return problems.slice(0, 30)
}

/**
 * Text over a photo, which the probe cannot judge from styles: each text whose center sits over
 * an image is hidden, the slide is shot without it, and the pixels under its box are read. The
 * text fails when the darker or lighter tenth of them, whichever is worse, is under WCAG AA
 * against its color.
 */
async function photoContrast(page, slide, step) {
  try {
    return await readPhotoContrast(page, slide, step)
  } catch (error) {
    // A stall stops the check as the probe's would; any other failure only skips this slide.
    if (error instanceof Stalled || error?.name === "TimeoutError") throw error
    return []
  }
}

async function readPhotoContrast(page, slide, step) {
  const candidates = await within(
    step,
    page.evaluate((slide) => {
      const root = document.querySelectorAll("section.slide")[slide - 1]
      if (!root) return []
      const found = []
      for (const element of root.querySelectorAll("*")) {
        const own = Array.from(element.childNodes).some(
          (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== ""
        )
        if (!own || element.closest("svg")) continue
        const rect = element.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) continue
        const style = getComputedStyle(element)
        if (style.visibility === "hidden" || Number(style.opacity) === 0) continue
        const stack = document.elementsFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2
        )
        const under = stack.slice(Math.max(0, stack.indexOf(element)))
        let photo = false
        for (const node of under) {
          if (/^(img|picture|video|canvas)$/i.test(node.tagName)) {
            photo = true
            break
          }
          if (node === element) continue
          // A solid box between the text and the photo, such as a panel, is the probe's to judge.
          const color = getComputedStyle(node).backgroundColor
          const alpha = color.startsWith("rgba")
            ? Number(color.split(",")[3]?.replace(")", ""))
            : color === "transparent"
              ? 0
              : 1
          if (alpha >= 0.99 && !node.contains(root.querySelector("img, picture, video, canvas")))
            break
        }
        if (!photo) continue
        const size = Number.parseFloat(style.fontSize)
        const bold = Number.parseInt(style.fontWeight, 10) >= 700
        element.setAttribute("data-sixb-photo-text", String(found.length))
        found.push({
          index: found.length,
          rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
          color: style.color,
          large: size >= 24 || (bold && size >= 18.66),
          text: (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
          selector: [
            element.tagName.toLowerCase(),
            ...Array.from(element.classList).slice(0, 2),
          ].join("."),
        })
      }
      return found
    }, slide)
  )
  if (!Array.isArray(candidates) || candidates.length === 0) return []
  const hide = await page.addStyleTag({
    content:
      "[data-sixb-photo-text] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; }",
  })
  let shot
  try {
    shot = await within(step, page.screenshot({ type: "png", timeout: STEP_MS }))
  } finally {
    await hide.evaluate((node) => node.remove()).catch(() => {})
    await page
      .evaluate(() => {
        for (const node of document.querySelectorAll("[data-sixb-photo-text]"))
          node.removeAttribute("data-sixb-photo-text")
      })
      .catch(() => {})
  }
  return within(
    step,
    page.evaluate(
      async ({ data, candidates, slide }) => {
        const image = new Image()
        image.src = `data:image/png;base64,${data}`
        await image.decode()
        const canvas = document.createElement("canvas")
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        const context = canvas.getContext("2d", { willReadFrequently: true })
        context.drawImage(image, 0, 0)
        const parse = (color) => {
          context.clearRect(0, 0, 1, 1)
          context.fillStyle = color
          context.fillRect(0, 0, 1, 1)
          return Array.from(context.getImageData(0, 0, 1, 1).data)
        }
        const channel = (value) => {
          const c = value / 255
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        }
        const luminance = ([r, g, b]) =>
          0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
        const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        const hex = (rgb) =>
          `#${rgb
            .slice(0, 3)
            .map((v) => Math.round(v).toString(16).padStart(2, "0"))
            .join("")}`
        const box = document.querySelectorAll("section.slide")[slide - 1].getBoundingClientRect()
        const problems = []
        for (const candidate of candidates) {
          const { x, y, width, height } = candidate.rect
          const left = Math.max(0, Math.floor(x))
          const top = Math.max(0, Math.floor(y))
          const right = Math.min(canvas.width, Math.ceil(x + width))
          const bottom = Math.min(canvas.height, Math.ceil(y + height))
          if (right <= left || bottom <= top) continue
          const pixels = context.getImageData(left, top, right - left, bottom - top).data
          const step = Math.max(1, Math.floor(Math.sqrt(((right - left) * (bottom - top)) / 4000)))
          const samples = []
          for (let row = 0; row < bottom - top; row += step) {
            for (let column = 0; column < right - left; column += step) {
              const at = (row * (right - left) + column) * 4
              samples.push([pixels[at], pixels[at + 1], pixels[at + 2]])
            }
          }
          if (samples.length === 0) continue
          const [r, g, b, a] = parse(candidate.color)
          const text = luminance([r, g, b])
          // The tenth of the area that reads worst stands for the text's background.
          const scored = samples
            .map((sample) => ({ sample, contrast: ratio(text, luminance(sample)) }))
            .sort((p, q) => p.contrast - q.contrast)
          const worst = scored[Math.floor(scored.length * 0.1)]
          const needed = candidate.large ? 3 : 4.5
          if (a / 255 >= 0.5 && worst.contrast < needed) {
            problems.push({
              code: "contrast",
              rect: {
                x: Math.round(x - box.left),
                y: Math.round(y - box.top),
                width: Math.round(width),
                height: Math.round(height),
              },
              text: candidate.text,
              selector: candidate.selector,
              ratio: Math.round(worst.contrast * 100) / 100,
              colors: [hex([r, g, b]), `${hex(worst.sample)} in the photo`],
            })
          }
        }
        return problems
      },
      { data: shot.toString("base64"), candidates, slide }
    )
  )
}

setTimeout(
  () =>
    report({
      ...findings(),
      stopped: `the check took longer than ${Math.round(deadlineMs / 1000)} seconds`,
    }),
  deadlineMs
).unref()

main().then(report, (error) => report({ failed: String(error?.stack ?? error).slice(0, 1000) }))
