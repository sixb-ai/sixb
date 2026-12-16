import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ArtifactTheme } from "@sixb/core/artifacts"
import { type CheckedQuery, checkLayout } from "../src/artifacts/layout-check/layout-check"
import { checkVideo } from "../src/artifacts/layout-check/video-check"
import { SANDBOX_CONTEXT_DIRECTORY } from "../src/run-sandbox"
import { LocalBashSandbox } from "./helpers"

// The layout check in a real headless Chromium, through Playwright for Node as the agent image
// ships it: at /opt/sixb/js/node_modules/playwright, or where SIXB_PLAYWRIGHT points (with
// SIXB_CHROMIUM naming a browser when Playwright has none of its own). Without either it skips.
//
//   SIXB_PLAYWRIGHT=<dir>/node_modules/playwright-core \
//   SIXB_CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
//   bun test ./packages/agent/tests/layout-check.e2e.ts
const IMAGE_PLAYWRIGHT = "/opt/sixb/js/node_modules/playwright"
const playwright =
  process.env.SIXB_PLAYWRIGHT ?? (existsSync(IMAGE_PLAYWRIGHT) ? IMAGE_PLAYWRIGHT : "")

const DECK = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checked</title>
<style>#photo::before { content: ""; position: absolute; inset: 0; background: linear-gradient(to top, rgb(0 0 0 / 0.6), transparent) }</style></head>
<body>
  <section class="slide title">
    <p class="eyebrow"><span>Q3 2026</span><span>Review</span></p>
    <h1>Q3 review</h1>
    <p>Everything on this slide reads well.</p>
    <div style="position: absolute; left: 900px; top: 120px">
      <div style="font-size: 120px; line-height: 0.7">94%</div>
      <div>Within SLA</div>
    </div>
    <p class="source">October 22, 2026</p>
  </section>
  <section class="slide">
    <h2>Small and pale</h2>
    <p style="font-size: 14px">Fine print</p>
    <p style="color: #bbbbbb">Pale words</p>
  </section>
  <section class="slide">
    <h2>Past the edge</h2>
    <div style="position: absolute; left: 1100px; top: 300px; width: 400px">Off the slide</div>
    <img src="img/missing.png" alt="" style="width: 200px; height: 100px">
    <div style="height: 40px; overflow: hidden">One<br>Two<br>Three</div>
  </section>
  <section class="slide">
    <h2>A heading</h2>
    <p style="margin-top: -60px">Over the heading</p>
    <div style="position: absolute; left: 96px; top: 600px">Into the footer</div>
  </section>
  <section class="slide chart">
    <h2>Charts</h2>
    <svg viewBox="0 0 400 100" style="width: 400px; height: 100px" role="img" aria-label="A bar">
      <rect width="300" height="60" fill="#101010"/>
      <text x="12" y="40" font-size="24" fill="#ffffff">On its bar</text>
    </svg>
    <svg viewBox="0 0 2000 200" style="width: 400px; height: 40px" role="img" aria-label="Tiny">
      <text x="0" y="120" font-size="60" fill="var(--foreground)">Tiny label</text>
    </svg>
    <sixb-embed src="artifact:art_0000000000#chart=revenue" title="Revenue" style="height: 160px"></sixb-embed>
    <img src="artifact:art_0000000000/figures/map.png" alt="" style="width: 200px; height: 80px">
  </section>
  <section class="slide image bleed" id="photo">
    <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 9'%3E%3Crect width='16' height='9' fill='%23303030'/%3E%3C/svg%3E" alt="">
    <h2 style="position: absolute; left: 96px; bottom: 88px; z-index: 1; color: #ffffff">On a photo</h2>
  </section>
</body>
</html>`

/**
 * A page that reads well at 1280px but not on a phone: a fixed-width box wider than 390px, beside
 * a wide table that scrolls in its own box, which is fine. It also has a card whose background
 * fades between themes, fine print, a control too small to hit, and a script that throws.
 */
const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Planner</title></head>
<body>
  <main>
    <h1>Fleet planner</h1>
    <p class="lede">Everything here reads well at a laptop's width.</p>
    <div id="fixed" style="width: 640px">A box as wide as a laptop's column</div>
    <div class="table-scroll"><table style="min-width: 800px"><tr><td>A wide table</td><td>scrolls in its box</td></tr></table></div>
    <div class="card" style="transition: background-color 1s">A card that fades into the theme</div>
    <p style="font-size: 10px">Fine print</p>
    <button type="button" style="min-height: 0; height: 18px; padding: 0 4px">x</button>
  </main>
  <script>
    // Drawn again in each theme, as a chart on a canvas is.
    addEventListener("sixb:theme", (event) => {
      if (event.detail.dark) document.querySelector("main").insertAdjacentHTML("beforeend", '<p style="font-size: 9px">Redrawn for dark</p>')
    })
    plan()
  </script>
</body>
</html>`

/** A deck whose script stops answering once the check asks for its second slide. */
const HANGING_DECK = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Hangs</title></head>
<body>
  <section class="slide"><h2>One</h2></section>
  <section class="slide"><h2>Two</h2></section>
  <script>
    addEventListener("message", (event) => {
      if (event.data?.method === "goto" && event.data.params?.slide === 2) {
        setTimeout(() => { for (;;) {} })
      }
    })
  </script>
</body>
</html>`

/**
 * The browsers running now that this file's checks launched: each check runs with its temporary
 * directory under `root`, where Playwright puts each browser's profile. Another Playwright on the
 * machine, such as a script taking screenshots of the app while the suite runs, is not counted:
 * matching on the profile's name alone once counted one as a browser the check left behind.
 */
async function browsers(root: string): Promise<Set<string>> {
  const ps = Bun.spawn(["ps", "-ww", "-A", "-o", "pid=,command="], {
    stdout: "pipe",
    stderr: "ignore",
  })
  const kill = setTimeout(() => ps.kill("SIGKILL"), 10_000)
  try {
    const [output] = await Promise.all([new Response(ps.stdout).text(), ps.exited])
    return new Set(
      output
        .split("\n")
        .filter((line) => line.includes(join(root, "tmp", "playwright_chromiumdev_profile")))
        .map((line) => line.trim().split(/\s+/)[0] ?? "")
    )
  } finally {
    clearTimeout(kill)
  }
}

describe.skipIf(!playwright)("the layout check in a browser", () => {
  let root: string
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sixb-layout-e2e-")))
    mkdirSync(join(root, "tmp"))
    mkdirSync(join(root, "deck/img"), { recursive: true })
    writeFileSync(join(root, "deck/index.html"), DECK)
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  /** Where the check finds Playwright, and its temporary directory: see `browsers`. */
  const env = () => ({
    SIXB_PLAYWRIGHT: playwright,
    TMPDIR: join(root, "tmp"),
    ...(process.env.SIXB_CHROMIUM ? { SIXB_CHROMIUM: process.env.SIXB_CHROMIUM } : {}),
  })

  const check = (
    deck: string,
    files: readonly string[],
    name: string,
    theme?: ArtifactTheme,
    layout: "deck" | "page" = "deck",
    queries?: Readonly<Record<string, CheckedQuery>>
  ) =>
    checkLayout({
      layout,
      handle: {
        sandbox: new LocalBashSandbox(root),
        contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
        env: env(),
      },
      directory: join(root, "deck"),
      files,
      entry: new TextEncoder().encode(deck),
      name,
      ...(theme ? { theme } : {}),
      ...(queries ? { queries } : {}),
      signal: AbortSignal.timeout(90_000),
    })

  test(
    "finds each problem on its slide, and nothing on a slide that reads well",
    async () => {
      // Reproduce the SVG case by measuring only CSS backgrounds in the probe: the label on its
      // bar reads as white on the slide. What the fifth slide shows from other artifacts is the
      // app's to draw: an empty box here, not a broken image. Reproduce the first slide's by
      // measuring text lines at their font's full height: a number set tight over its label
      // reads as drawn over it. The sixth slide's heading is on a photo, whose colors no style
      // names: reproduce by measuring under the photo, or past it to the slide that its scrim
      // lifts above it in the stack, and the white heading reads as white on white.
      const result = await check(DECK, ["index.html"], "checked")
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(result.screenshots).toHaveLength(6)
      const found = result.warnings.map((warning) => `${warning.part ?? "-"} ${warning.code}`)
      expect(found.sort()).toEqual(
        [
          "- layout_load_error",
          "2 layout_contrast",
          "2 layout_small_text",
          "3 layout_broken_image",
          "3 layout_clipped",
          "3 layout_outside",
          "4 layout_footer",
          "4 layout_overlap",
          "5 layout_small_text",
        ].sort()
      )
      expect(result.warnings.find((warning) => warning.part === "5")?.message).toContain(
        "“Tiny label” is 12px"
      )
    },
    { timeout: 120_000 }
  )

  test(
    "measures a deck in the mode and the tokens its theme.json sets",
    async () => {
      // The reader's frame applies the deck's theme.json over the app's theme. Reproduce by
      // measuring in Sixb's themes alone: the pale note passes, and the fixed ink fails in dark.
      const deck = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Themed</title></head><body>
  <section class="slide"><h2>A light deck</h2>
    <p class="note">A pale note</p>
    <p style="color: #202020">Ink that stays dark</p>
  </section></body></html>`
      const result = await check(deck, ["index.html"], "themed", {
        mode: "light",
        tokens: { "--muted-foreground": "#c8c8c8" },
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(result.warnings.map((warning) => warning.message)).toEqual([
        expect.stringContaining("p.note “A pale note” has a contrast of"),
      ])
    },
    { timeout: 120_000 }
  )

  test(
    "shows only the files the version publishes",
    async () => {
      // The reader gets the published files, so an image beside the deck that it does not
      // publish is missing for them. Reproduce by serving the deck's whole directory.
      const svg =
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 2 1'><rect width='2' height='1'/></svg>"
      writeFileSync(join(root, "deck/img/listed.svg"), svg)
      writeFileSync(join(root, "deck/img/unlisted.svg"), svg)
      const deck = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Images</title></head><body>
  <section class="slide image"><h2>Two images</h2>
    <img src="img/listed.svg" alt="" style="width: 200px; height: 100px">
    <img src="img/unlisted.svg" alt="" style="width: 200px; height: 100px">
  </section></body></html>`
      const result = await check(deck, ["index.html", "img/listed.svg"], "published")
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      const messages = result.warnings.map((warning) => warning.message).join("\n")
      expect(messages).toContain("img/unlisted.svg did not load (404)")
      expect(messages).not.toContain("img/listed.svg")
      expect(result.warnings.map((warning) => warning.code)).toContain("layout_broken_image")
    },
    { timeout: 120_000 }
  )

  test(
    "checks a page at a laptop's width and a phone's, for what a page gets wrong",
    async () => {
      // Reproduce by dropping the `scrolls` test in the probe's page rule: the table that scrolls
      // in its own box is reported as running past the screen too.
      const result = await check(PAGE, ["index.html"], "page", undefined, "page")
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(result.screenshots).toEqual([
        ".sixb/agent/checks/page/desktop.png",
        ".sixb/agent/checks/page/phone.png",
      ])
      const codes = result.warnings.map((warning) => `${warning.code}@${warning.part ?? ""}`)
      expect(codes).toContain("layout_wide@phone")
      expect(codes).not.toContain("layout_wide@desktop")
      expect(codes).toContain("layout_small_target@desktop")
      expect(codes).toContain("layout_small_text@desktop")
      // Contrast is measured on what the reader sees: a card's colors once their transition
      // ends, and nothing for the table's cells out of view in its box. Reproduce by removing
      // check.cjs's style that stops transitions, or the probe's viewport test: the card or a
      // cell reads as light text on white.
      expect(codes.filter((code) => code.startsWith("layout_contrast"))).toEqual([])
      // The page heard the theme arrive: what it draws for dark mode is measured. Reproduce by
      // removing the runtime's sixb:theme event: the dark-mode text is never drawn.
      expect(result.warnings.some((warning) => warning.message.includes("Redrawn for dark"))).toBe(
        true
      )
      const wide = result.warnings.filter((warning) => warning.code === "layout_wide")
      expect(wide).toHaveLength(1)
      expect(wide[0]?.message).toContain("div “A box as wide as a laptop's column”")
      expect(
        result.warnings.some(
          (warning) => warning.code === "layout_load_error" && warning.message.includes("plan")
        )
      ).toBe(true)
    },
    { timeout: 120_000 }
  )

  test(
    "runs a page that keeps data, its values kept in memory while it is open",
    async () => {
      // Opened alone, as the check opens it, a page has no app to keep its values. Reproduce by
      // posting every call from the runtime, alone or not: the page waits on its data forever,
      // and the fine print it draws from it never appears.
      const keeping = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Keeps</title></head>
<body>
  <main><h1>Keeps its inputs</h1></main>
  <script>
    (async () => {
      await sixb.state.set("inputs", { rate: 450 })
      const inputs = await sixb.state.get("inputs")
      const keys = await sixb.state.keys()
      document.querySelector("main").insertAdjacentHTML(
        "beforeend",
        '<p style="font-size: 9px">Kept ' + inputs.rate + " under " + keys.join() + "</p>"
      )
    })()
  </script>
</body>
</html>`
      const result = await check(keeping, ["index.html"], "keeping", undefined, "page")
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(
        result.warnings.some((warning) => warning.message.includes("Kept 450 under inputs"))
      ).toBe(true)
      expect(result.warnings.filter((warning) => warning.code === "layout_load_error")).toEqual([])
    },
    { timeout: 120_000 }
  )

  test(
    "runs a page on its queries' rows, as they answered the requester",
    async () => {
      // Opened alone, a page reads its queries beside the runtime, where the check serves what
      // they returned for the requester, and what one that failed for them refused with. The page
      // draws both in fine print, which the check reports. Reproduce by leaving the queries out of
      // check.cjs's server: neither is drawn as read, and the page reads only "No query".
      const reading = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Overdue</title></head>
<body>
  <main><h1>Overdue invoices</h1></main>
  <script>
    const note = (text) =>
      document.querySelector("main").insertAdjacentHTML("beforeend", '<p style="font-size: 9px">' + text + "</p>")
    sixb.query("overdue").then(({ objects, total }) =>
      note("Read " + total + ": " + objects.map((row) => row.primaryId).join())
    )
    sixb.query("blocked").catch((error) => note("Refused: " + error.message))
  </script>
</body>
</html>`
      const result = await check(reading, ["index.html"], "reading", undefined, "page", {
        overdue: {
          result: {
            kind: "objects",
            objects: [{ primaryId: "inv_1" }, { primaryId: "inv_2" }],
            total: 2,
            truncated: false,
          },
        },
        blocked: { error: "Principal 'usr_owner' is not allowed to view object type 'Invoice'." },
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      const messages = result.warnings.map((warning) => warning.message).join("\n")
      expect(messages).toContain("Read 2: inv_1,inv_2")
      expect(messages).toContain("Refused: Principal 'usr_owner' is not allowed to view")
    },
    { timeout: 120_000 }
  )

  test(
    "names a board smaller than its page, with both sizes",
    async () => {
      // A slide drawn as a fixed 1280×720 frame, on a board of 520×292: every view of the board
      // shows the frame's top left. Reproduce by measuring only what the board scrolls: the body
      // clips the frame, and nothing is said.
      mkdirSync(join(root, "frames"), { recursive: true })
      const frame = `<!doctype html><html><head><style>html, body { margin: 0; overflow: hidden } .frame { width: 1280px; height: 720px; background: #123 }</style></head><body><div class="frame"><h1>Q3</h1></div></body></html>`
      const fits = `<!doctype html><html><head><style>body { margin: 0 }</style></head><body><main><h1>Fits</h1></main></body></html>`
      writeFileSync(join(root, "frames", "cover.html"), frame)
      writeFileSync(join(root, "frames", "fits.html"), fits)

      const result = await checkLayout({
        layout: "canvas",
        boards: [
          {
            id: "cover",
            file: "cover.html",
            w: 520,
            h: 292,
            html: new TextEncoder().encode(frame),
          },
          { id: "fits", file: "fits.html", w: 520, h: 292, html: new TextEncoder().encode(fits) },
        ],
        handle: {
          sandbox: new LocalBashSandbox(root),
          contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
          env: env(),
        },
        directory: join(root, "frames"),
        files: ["cover.html", "fits.html"],
        name: "frames",
        signal: AbortSignal.timeout(90_000),
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)

      const small = result.warnings.filter((warning) => warning.code === "layout_board_too_small")
      expect(small.map((warning) => warning.part)).toEqual(["cover"])
      expect(small[0]?.message).toStartWith("Board 'cover' is 520×292 but its page draws 1280×720")
      expect(small[0]?.message).toContain('Set its "w" and "h" in canvas.json to 1280 and 720')
    },
    { timeout: 120_000 }
  )

  test(
    "checks many boards at once, goes on past one that hangs, and draws the canvas",
    async () => {
      // Reproduce the hang by opening every board in one page, as the check did: the frozen board
      // stops the check, and no board after it is screenshot.
      const before = await browsers(root)
      mkdirSync(join(root, "many"), { recursive: true })
      const ids = Array.from({ length: 12 }, (_, index) => `board-${index + 1}`)
      const html = (title: string) =>
        `<!doctype html><html><head></head><body><main><h1>${title}</h1><p class="lede">One of many.</p></main></body></html>`
      // Freezes once the check sends it its first theme, after it loaded.
      const hanging = `<!doctype html><html><head></head><body><main><h1>Hangs</h1></main><script>addEventListener("message", (event) => { if (event.data?.method === "theme") for (;;) {} })</script></body></html>`
      for (const id of ids) writeFileSync(join(root, "many", `${id}.html`), html(id))
      writeFileSync(join(root, "many", "hangs.html"), hanging)

      const boards = [
        ...ids.slice(0, 4).map((id) => ({ id, file: `${id}.html`, html: html(id) })),
        { id: "hangs", file: "hangs.html", html: hanging },
        ...ids.slice(4).map((id) => ({ id, file: `${id}.html`, html: html(id) })),
      ].map((board, index) => ({
        ...board,
        // A laptop's screen first, the others a phone's.
        w: index === 0 ? 1280 : 390,
        h: index === 0 ? 800 : 844,
        html: new TextEncoder().encode(board.html),
        x: index === 0 ? -1400 : (index % 5) * 480,
        y: Math.floor(index / 5) * 1000,
      }))

      const started = Date.now()
      const result = await checkLayout({
        layout: "canvas",
        boards,
        canvas: {
          items: [
            { id: "flow", type: "text", x: 0, y: -120, text: "A flow of many boards", size: "xl" },
            ...boards.map(({ id, file, w, h, x, y }) => ({
              id,
              type: "board" as const,
              file,
              x,
              y,
              w,
              h,
            })),
            { id: "first", type: "arrow", from: "board-1", to: "board-2", dashed: false },
          ],
        },
        handle: {
          sandbox: new LocalBashSandbox(root),
          contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
          env: env(),
        },
        directory: join(root, "many"),
        files: [...ids.map((id) => `${id}.html`), "hangs.html"],
        name: "many",
        signal: AbortSignal.timeout(110_000),
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)

      // Thirteen boards, one at a time, take longer than the frozen board's bound alone.
      expect(Date.now() - started).toBeLessThan(60_000)
      expect(result.screenshots).toHaveLength(12)
      expect(result.warnings.map((warning) => `${warning.part} ${warning.code}`)).toContain(
        "hangs layout_incomplete"
      )

      expect(result.overview).toBe(".sixb/agent/checks/many/overview.png")
      const overview = readFileSync(join(root, ".sixb/agent/checks/many/overview.png"))
      // A PNG's width and height, at bytes 16 to 24 of its header.
      expect([overview.readUInt32BE(16), overview.readUInt32BE(20)]).toEqual([1440, 900])

      const left = async () => [...(await browsers(root))].filter((pid) => !before.has(pid))
      for (let wait = 0; (await left()).length > 0 && wait < 30; wait++) await Bun.sleep(100)
      expect(await left()).toEqual([])
    },
    { timeout: 120_000 }
  )

  test(
    "reports what it found when the deck stops answering, and leaves no browser behind",
    async () => {
      // Reproduce by removing check.cjs's bounds and deadline: the check waits on the frozen
      // page until the command's timeout kills node, and Chromium keeps running.
      const before = await browsers(root)
      const result = await check(HANGING_DECK, ["index.html"], "hanging")
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(result.screenshots).toEqual([".sixb/agent/checks/hanging/slide-01.png"])
      expect(result.warnings.at(-1)).toMatchObject({ code: "layout_incomplete" })
      expect(result.warnings.at(-1)?.message).toContain("slide 2 in light mode did not respond")
      const left = async () => [...(await browsers(root))].filter((pid) => !before.has(pid))
      for (let wait = 0; (await left()).length > 0 && wait < 30; wait++) await Bun.sleep(100)
      expect(await left()).toEqual([])
    },
    { timeout: 120_000 }
  )
  test(
    "cuts a designed document into its pages, and finds what runs past a page's edge or a phone's",
    async () => {
      // Reproduce by checking a designed document as a page: it is measured at 1280px and on a
      // phone, its print-sized type is small text, and nothing is cut into pages.
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<style>@page { size: letter; margin: 0.75in } body { font: 10pt Helvetica, Arial, sans-serif }
.page { break-before: page } .eyebrow { font-size: 7pt; text-transform: uppercase }
article { max-width: 600px; padding: 2rem } div { position: static; padding: 12px }</style></head>
<body>
  <section><p class="eyebrow">Service proposal</p><h1>Job flow</h1><p>One path for every job.</p></section>
  <section class="page"><h2>Pricing</h2>
    <table style="width: 900px"><tr><td>Setup</td><td>Kickoff and connection</td><td>$500</td></tr></table>
  </section>
  <section class="page"><h2>Acceptance</h2><p>Sign below.</p></section>
</body></html>`
      const result = await checkLayout({
        layout: "document",
        paper: { width: 816, height: 1056, margin: { top: 72, right: 72, bottom: 72, left: 72 } },
        handle: {
          sandbox: new LocalBashSandbox(root),
          contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
          env: env(),
        },
        directory: join(root, "deck"),
        files: [],
        entry: new TextEncoder().encode(html),
        name: "designed",
        signal: AbortSignal.timeout(90_000),
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)
      expect(result.pages).toBe(3)
      expect(result.screenshots).toEqual([
        ".sixb/agent/checks/designed/phone.png",
        ".sixb/agent/checks/designed/page-01.png",
        ".sixb/agent/checks/designed/page-02.png",
        ".sixb/agent/checks/designed/page-03.png",
      ])
      // Reproduce by placing nothing past the first sheet in the runtime's paginate: every sheet
      // past the first is blank, and pages 2 and 3 are the same picture.
      const shot = (name: string) => readFileSync(join(root, ".sixb/agent/checks/designed", name))
      expect(shot("page-02.png").equals(shot("page-03.png"))).toBe(false)
      // Reproduce by dropping !important from the kit's .sixb-paper rules: the document's own
      // article rule narrows every sheet. A PNG's width and height, at bytes 16 to 24.
      const page = shot("page-01.png")
      expect([page.readUInt32BE(16), page.readUInt32BE(20)]).toEqual([816, 1056])
      const found = result.warnings.map((warning) => `${warning.part ?? "-"} ${warning.code}`)
      expect(found).toContain("page 2 layout_outside")
      expect(found.filter((each) => each.includes("small_text"))).toEqual([])
      expect(result.warnings.find((warning) => warning.part === "page 2")?.message).toContain(
        "Page 2: table"
      )
      // Reproduce by dropping the phone pass from checkDocument: the table that is too wide for a
      // phone's one sheet goes unreported.
      expect(result.warnings.find((warning) => warning.part === "phone")?.message).toContain(
        "On a phone (390px): table"
      )
    },
    { timeout: 120_000 }
  )
})

/**
 * A video of four scenes, each a phone's footage: the first stays at opacity 0, as when the tween
 * that was to bring it in never runs; the second fades in, driven by a CSS animation, which
 * HyperFrames seeks as it does a GSAP timeline, and which needs no CDN; the third plays in a card
 * that stays on screen four seconds after its clip ends; the fourth opens on a title over the
 * scene's own ground, and its footage comes in two seconds later.
 */
const VIDEO = {
  "index.html": `<!doctype html>
<html><head><meta charset="utf-8">
<style>
  body { margin: 0; background: #000 }
  video { position: absolute; left: 560px; top: 140px; width: 800px; height: 800px; background: #345 }
  @keyframes arrive { from { opacity: 0 } }
  .arrives { animation: arrive 0.5s ease-out 0.2s both }
  .card { position: absolute; left: 560px; top: 140px; width: 800px; height: 800px; background: #0d0f12 }
  .card video { left: 0; top: 0; width: 100%; height: 100% }
</style></head>
<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-fps="30" data-duration="18" data-no-timeline>
    <div id="stuck" data-composition-id="stuck" data-composition-src="scenes/stuck.html" data-start="0" data-duration="4"></div>
    <div id="fades" data-composition-id="fades" data-composition-src="scenes/fades.html" data-start="stuck" data-duration="4"></div>
    <div id="ends" data-composition-id="ends" data-composition-src="scenes/ends.html" data-start="fades" data-duration="6"></div>
    <div id="titled" data-composition-id="titled" data-composition-src="scenes/titled.html" data-start="ends" data-duration="4"></div>
  </div>
</body></html>`,
  "scenes/stuck.html": `<template><div data-composition-id="stuck" data-width="1920" data-height="1080">
  <video id="stuck-phone" src="media/phone.mp4" style="opacity: 0" data-start="0" data-duration="4" muted playsinline></video>
</div></template>`,
  "scenes/fades.html": `<template><div data-composition-id="fades" data-width="1920" data-height="1080">
  <video id="fades-phone" class="arrives" src="media/phone.mp4" data-start="0" data-duration="4" muted playsinline></video>
</div></template>`,
  "scenes/ends.html": `<template><div data-composition-id="ends" data-width="1920" data-height="1080">
  <div class="card"><video id="ends-card" src="media/phone.mp4" data-start="0" data-duration="2" muted playsinline></video></div>
</div></template>`,
  "scenes/titled.html": `<template><div data-composition-id="titled" data-width="1920" data-height="1080">
  <div style="position: absolute; inset: 0; background: #0b0b0f">
    <h1 style="color: #fff; font-size: 96px; margin: 120px">Spring launch</h1>
    <video id="titled-phone" src="media/phone.mp4" data-start="2" data-duration="2" muted playsinline></video>
  </div>
</div></template>`,
}

/** HyperFrames' CLI as a sandbox without it would have one: it finds nothing and takes no frame. */
const NO_HYPERFRAMES = `#!/bin/bash
case "$1" in
  check) echo '{"lint":{"findings":[]}}' ;;
  snapshot) echo '{"frames":[],"contactSheets":[]}' ;;
esac
`

describe.skipIf(!playwright)("a video's check in a browser", () => {
  let root: string
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sixb-video-e2e-")))
    mkdirSync(join(root, "tmp"))
    mkdirSync(join(root, "bin"))
    writeFileSync(join(root, "bin/hyperframes"), NO_HYPERFRAMES, { mode: 0o755 })
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  // Reproduce by returning undefined first in video.cjs's mediaSights: the first scene's footage
  // then stays black on every frame, and the card of the third empty, and the check passes both.
  // Seek nowhere (drop the seek in mediaSights) and the second scene's, which fades in, reads as
  // never shown too. Take no box in mediaProbe (`paints` always false) and the card goes unseen;
  // take the scene's own ground for one (drop `inset`) and its title, before its footage comes in,
  // reads as an empty box.
  test(
    "names footage never shown while it plays and a box left empty, not footage that fades in or a scene's own ground",
    async () => {
      const result = await checkVideo({
        handle: {
          sandbox: new LocalBashSandbox(root),
          contextDirectory: SANDBOX_CONTEXT_DIRECTORY,
          env: {
            SIXB_PLAYWRIGHT: playwright,
            TMPDIR: join(root, "tmp"),
            PATH: `${join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            ...(process.env.SIXB_CHROMIUM ? { SIXB_CHROMIUM: process.env.SIXB_CHROMIUM } : {}),
          },
        },
        files: [
          ...Object.entries(VIDEO).map(([path, html]) => ({
            path,
            html: new TextEncoder().encode(html),
          })),
          { path: "media/phone.mp4", missing: "a recording this test does not need" },
        ],
        outline: {
          kind: "video",
          width: 1920,
          height: 1080,
          fps: 30,
          durationMs: 18_000,
          scenes: [
            { id: "stuck", startMs: 0, durationMs: 4_000, renderKey: "" },
            { id: "fades", startMs: 4_000, durationMs: 4_000, renderKey: "" },
            { id: "ends", startMs: 8_000, durationMs: 6_000, renderKey: "" },
            { id: "titled", startMs: 14_000, durationMs: 4_000, renderKey: "" },
          ],
        },
        name: "video",
        signal: AbortSignal.timeout(90_000),
      })
      if (result.status !== "checked") throw new Error(`The check did not run: ${result.reason}`)

      const hidden = result.warnings.filter((warning) => warning.code === "video_media_hidden")
      expect(hidden.map((warning) => warning.part)).toEqual(["stuck"])
      expect(hidden[0]?.message).toStartWith(
        "From 0 s to 3.75 s, in scene 'stuck': the <video> media/phone.mp4 never shows while it plays: its opacity, or a parent's, is 0."
      )
      const empty = result.warnings.filter((warning) => warning.code === "video_media_box_empty")
      expect(empty.map((warning) => warning.part)).toEqual(["ends"])
      expect(empty[0]?.message).toStartWith(
        "From 10 s to 13.75 s, in scene 'ends': the box that frames the <video> media/phone.mp4 is on screen with nothing in it: it stopped playing at 10 s."
      )
      expect(await browsers(root)).toEqual(new Set())
    },
    { timeout: 120_000 }
  )
})
