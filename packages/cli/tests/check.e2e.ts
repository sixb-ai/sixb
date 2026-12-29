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
import { can, defineObjectType, prop } from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { type ArtifactInstance, folderOf, startArtifactInstance } from "./artifact-instance"

// `sixb artifacts publish` and `check` in a real headless Chromium, through Playwright for Node as
// the agent image ships it, or where SIXB_PLAYWRIGHT points (with SIXB_CHROMIUM naming a browser
// when Playwright has none of its own). Without either it skips.
//
//   SIXB_PLAYWRIGHT=<dir>/node_modules/playwright bun test ./packages/cli/tests/check.e2e.ts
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
    const second = document.querySelectorAll("section.slide")[1]
    new MutationObserver(() => { while (second.hasAttribute("data-current")) {} })
      .observe(second, { attributes: true })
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

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { primary: true, required: true })],
})

interface Warning {
  readonly code: string
  readonly message: string
  readonly part?: string
}

describe.skipIf(!playwright)("sixb artifacts check in a browser", () => {
  let root: string
  let instance: ArtifactInstance
  const kept = {
    TMPDIR: process.env.TMPDIR,
    PATH: process.env.PATH,
    SIXB_PLAYWRIGHT: process.env.SIXB_PLAYWRIGHT,
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "sixb-check-e2e-")))
    mkdirSync(join(root, "tmp"))
    mkdirSync(join(root, "bin"))
    writeFileSync(join(root, "bin/hyperframes"), NO_HYPERFRAMES, { mode: 0o755 })
    // The browsers this file launches keep their profiles here: see `browsers`.
    process.env.TMPDIR = join(root, "tmp")
    process.env.PATH = `${join(root, "bin")}:${kept.PATH}`
    process.env.SIXB_PLAYWRIGHT = playwright
    instance = await startArtifactInstance({
      ontology: [Invoice],
      grants: [can.view(Invoice)],
    })
  })
  afterAll(async () => {
    for (const [name, value] of Object.entries(kept)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await instance.stop()
    rmSync(root, { recursive: true, force: true })
  })

  /** Publishes the files as a new artifact, and returns what the check that follows said. */
  async function publish(kind: string, name: string, files: Readonly<Record<string, string>>) {
    const folder = await folderOf(root, name, files)
    const printed = await instance.run("publish", folder, "--kind", kind, "--title", name)
    if (printed.check?.status !== "checked") {
      throw new Error(`The check did not run: ${JSON.stringify(printed)}`)
    }
    return {
      printed,
      look: printed.check.look as string,
      warnings: printed.warnings as readonly Warning[],
      picture: (file: string) => readFileSync(join(printed.check.pictures, file)),
    }
  }

  test(
    "finds each problem on its slide, and nothing on a slide that reads well",
    async () => {
      // Reproduce the SVG case by measuring only CSS backgrounds in the probe: the label on its
      // bar reads as white on the slide. Reproduce the first slide's by measuring text lines at
      // their font's full height: a number set tight over its label reads as drawn over it. The
      // sixth slide's heading is on a photo, whose colors no style names: reproduce by measuring
      // under the photo, or past it to the slide that its scrim lifts above it in the stack, and
      // the white heading reads as white on white.
      const { warnings, look } = await publish("slides", "deck", { "index.html": DECK })
      expect(look).toContain("(6 slides)")
      const found = warnings.map((warning) => `${warning.part ?? "-"} ${warning.code}`)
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
      expect(warnings.find((warning) => warning.part === "5")?.message).toContain(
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
      const { warnings } = await publish("slides", "themed", {
        "index.html": deck,
        "theme.json": JSON.stringify({
          mode: "light",
          tokens: { "--muted-foreground": "#c8c8c8" },
        }),
      })
      expect(warnings.map((warning) => warning.message)).toEqual([
        expect.stringContaining("p.note “A pale note” has a contrast of"),
      ])
    },
    { timeout: 120_000 }
  )

  test(
    "checks a page at a laptop's width and a phone's, for what a page gets wrong",
    async () => {
      // Reproduce by dropping the `scrolls` test in the probe's page rule: the table that scrolls
      // in its own box is reported as running past the screen too.
      const { warnings, picture } = await publish("page", "planner", { "index.html": PAGE })
      for (const view of ["desktop.png", "phone.png"]) {
        expect(picture(view).byteLength).toBeGreaterThan(0)
      }
      const codes = warnings.map((warning) => `${warning.code}@${warning.part ?? ""}`)
      expect(codes).toContain("layout_wide@phone")
      expect(codes).not.toContain("layout_wide@desktop")
      expect(codes).toContain("layout_small_target@desktop")
      expect(codes).toContain("layout_small_text@desktop")
      // Contrast is measured on what the reader sees: a card's colors once their transition
      // ends, and nothing for the table's cells out of view in its box. Reproduce by removing
      // pages.cjs's style that stops transitions, or the probe's viewport test: the card or a
      // cell reads as light text on white.
      expect(codes.filter((code) => code.startsWith("layout_contrast"))).toEqual([])
      // The page heard the theme arrive: what it draws for dark mode is measured. Reproduce by
      // removing the runtime's sixb:theme event: the dark-mode text is never drawn.
      expect(warnings.some((warning) => warning.message.includes("Redrawn for dark"))).toBe(true)
      const wide = warnings.filter((warning) => warning.code === "layout_wide")
      expect(wide).toHaveLength(1)
      expect(wide[0]?.message).toContain("div “A box as wide as a laptop's column”")
      expect(
        warnings.some(
          (warning) => warning.code === "layout_load_error" && warning.message.includes("plan")
        )
      ).toBe(true)
    },
    { timeout: 120_000 }
  )

  test(
    "runs a page with its data: its queries' rows as the publisher reads them, and what it keeps",
    async () => {
      // Opened alone, a page reads its queries beside the runtime, where the command answers them,
      // and keeps its values in memory. It draws both in fine print, which the check reports.
      // Reproduce by leaving the queries out of serveFrame, or by posting the runtime's state calls
      // to an app that is not there: neither line is drawn.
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
    );
    (async () => {
      await sixb.state.set("inputs", { rate: 450 })
      const inputs = await sixb.state.get("inputs")
      note("Kept " + inputs.rate + " under " + (await sixb.state.keys()).join())
    })()
  </script>
</body>
</html>`
      await createTestSixb(instance.host).objects.upsert("Invoice", { id: "inv_1" })
      const { warnings } = await publish("page", "reading", {
        "index.html": reading,
        "queries/overdue.json": JSON.stringify({ kind: "start", objectTypeId: "Invoice" }),
      })
      const messages = warnings.map((warning) => warning.message).join("\n")
      expect(messages).toContain("Read 1: inv_1")
      expect(messages).toContain("Kept 450 under inputs")
      expect(warnings.filter((warning) => warning.code === "layout_load_error")).toEqual([])
    },
    { timeout: 120_000 }
  )

  test(
    "names a board smaller than its page, with both sizes",
    async () => {
      // A slide drawn as a fixed 1280×720 frame, on a board of 520×292: every view of the board
      // shows the frame's top left. Reproduce by measuring only what the board scrolls: the body
      // clips the frame, and nothing is said.
      const { warnings } = await publish("canvas", "frames", {
        "cover.html": `<!doctype html><html><head><style>html, body { margin: 0; overflow: hidden } .frame { width: 1280px; height: 720px; background: #123 }</style></head><body><div class="frame"><h1>Q3</h1></div></body></html>`,
        "fits.html": `<!doctype html><html><head><style>body { margin: 0 }</style></head><body><main><h1>Fits</h1></main></body></html>`,
        "canvas.json": canvasOf([
          { id: "cover", file: "cover.html", x: 0, y: 0, w: 520, h: 292 },
          { id: "fits", file: "fits.html", x: 600, y: 0, w: 520, h: 292 },
        ]),
      })

      const small = warnings.filter((warning) => warning.code === "layout_board_too_small")
      expect(small.map((warning) => warning.part)).toEqual(["cover"])
      expect(small[0]?.message).toStartWith("Board 'cover' is 520×292 but its page draws 1280×720")
      expect(small[0]?.message).toContain('Set its "w" and "h" in canvas.json to 1280 and 720')
    },
    { timeout: 120_000 }
  )

  test(
    "checks many boards at once, goes on past one that hangs, and draws the canvas",
    async () => {
      // Reproduce the hang by opening every board in one page: the frozen board stops the check,
      // and no board after it is pictured.
      const before = await browsers(root)
      const ids = Array.from({ length: 12 }, (_, index) => `board-${index + 1}`)
      const files: Record<string, string> = {
        // Freezes once the check sends it its first theme, after it loaded.
        "hangs.html": `<!doctype html><html><head></head><body><main><h1>Hangs</h1></main><script>addEventListener("sixb:theme", () => { for (;;) {} })</script></body></html>`,
      }
      for (const id of ids) {
        files[`${id}.html`] =
          `<!doctype html><html><head></head><body><main><h1>${id}</h1><p class="lede">One of many.</p></main></body></html>`
      }
      files["canvas.json"] = canvasOf(
        [...ids.slice(0, 4), "hangs", ...ids.slice(4)].map((id, index) => ({
          id,
          file: `${id}.html`,
          x: (index % 5) * 480,
          y: Math.floor(index / 5) * 1000,
          w: 390,
          h: 844,
        })),
        [
          { id: "flow", type: "text", x: 0, y: -120, text: "A flow of many boards", size: "xl" },
          { id: "first", type: "arrow", from: "board-1", to: "board-2" },
        ]
      )

      const started = Date.now()
      const { warnings, picture } = await publish("canvas", "many", files)

      // Thirteen boards, one at a time, take longer than the frozen board's bound alone.
      expect(Date.now() - started).toBeLessThan(60_000)
      for (const id of ids) expect(picture(`boards/${id}.png`).byteLength).toBeGreaterThan(0)
      expect(warnings.map((warning) => `${warning.part} ${warning.code}`)).toContain(
        "hangs layout_incomplete"
      )
      expect(pngSize(picture("overview.png"))).toEqual([1440, 900])
      await browsersGone(root, before)
    },
    { timeout: 120_000 }
  )

  test(
    "reports what it found when the deck stops answering, and leaves no browser behind",
    async () => {
      // Reproduce by removing pages.cjs's bounds and deadline: the check waits on the frozen page
      // until the command kills node, and Chromium keeps running.
      const before = await browsers(root)
      const { warnings, picture } = await publish("slides", "hanging", {
        "index.html": HANGING_DECK,
      })
      expect(picture("slide-01.png").byteLength).toBeGreaterThan(0)
      expect(warnings.at(-1)).toMatchObject({ code: "layout_incomplete" })
      expect(warnings.at(-1)?.message).toContain("slide 2 in light mode did not respond")
      await browsersGone(root, before)
    },
    { timeout: 120_000 }
  )

  test(
    "cuts a designed document into its pages, and finds what runs past a page's edge or a phone's",
    async () => {
      // Reproduce by checking a designed document as a page: it is measured at 1280px and on a
      // phone, its print-sized type is small text, and nothing is cut into pages.
      const { warnings, picture } = await publish("document", "designed", {
        "document.html": `<!doctype html><html lang="en"><head><meta charset="utf-8">
<style>@page { size: letter; margin: 0.75in } body { font: 10pt Helvetica, Arial, sans-serif }
.page { break-before: page } .eyebrow { font-size: 7pt; text-transform: uppercase }
article { max-width: 600px; padding: 2rem } div { position: static; padding: 12px }</style></head>
<body>
  <section><p class="eyebrow">Service proposal</p><h1>Job flow</h1><p>One path for every job.</p></section>
  <section class="page"><h2>Pricing</h2>
    <table style="width: 900px"><tr><td>Setup</td><td>Kickoff and connection</td><td>$500</td></tr></table>
  </section>
  <section class="page"><h2>Acceptance</h2><p>Sign below.</p></section>
</body></html>`,
      })
      expect(picture("phone.png").byteLength).toBeGreaterThan(0)
      // Reproduce by placing nothing past the first sheet in the runtime's paginate: every sheet
      // past the first is blank, and pages 2 and 3 are the same picture.
      expect(picture("page-02.png").equals(picture("page-03.png"))).toBe(false)
      // Reproduce by dropping !important from the kit's .sixb-paper rules: the document's own
      // article rule narrows every sheet.
      expect(pngSize(picture("page-01.png"))).toEqual([816, 1056])

      const found = warnings.map((warning) => `${warning.part ?? "-"} ${warning.code}`)
      expect(found).toContain("page 2 layout_outside")
      expect(found.filter((each) => each.includes("small_text"))).toEqual([])
      expect(warnings.find((warning) => warning.part === "page 2")?.message).toContain(
        "Page 2: table"
      )
      // Reproduce by dropping the phone pass from checkDocument: the table that is too wide for a
      // phone's one sheet goes unreported.
      expect(warnings.find((warning) => warning.part === "phone")?.message).toContain(
        "On a phone (390px): table"
      )
    },
    { timeout: 120_000 }
  )

  // Reproduce by returning undefined first in hyperframes.cjs's mediaSights: the first scene's
  // footage then stays black on every frame, and the card of the third empty, and the check passes both.
  // Seek nowhere (drop the seek in mediaSights) and the second scene's, which fades in, reads as
  // never shown too. Take no box in mediaProbe (`paints` always false) and the card goes unseen;
  // take the scene's own ground for one (drop `inset`) and its title, before its footage comes in,
  // reads as an empty box.
  test(
    "names a video's footage never shown while it plays and a box left empty, not footage that fades in",
    async () => {
      const { warnings } = await publish("video", "launch", {
        ...VIDEO,
        "media/phone.mp4": "no recording: the test needs none",
      })

      const hidden = warnings.filter((warning) => warning.code === "video_media_hidden")
      expect(hidden.map((warning) => warning.part)).toEqual(["stuck"])
      expect(hidden[0]?.message).toStartWith(
        "From 0 s to 3.75 s, in scene 'stuck': the <video> media/phone.mp4 never shows while it plays: its opacity, or a parent's, is 0."
      )
      const empty = warnings.filter((warning) => warning.code === "video_media_box_empty")
      expect(empty.map((warning) => warning.part)).toEqual(["ends"])
      expect(empty[0]?.message).toStartWith(
        "From 10 s to 13.75 s, in scene 'ends': the box that frames the <video> media/phone.mp4 is on screen with nothing in it: it stopped playing at 10 s."
      )
      expect(await browsers(root)).toEqual(new Set())
    },
    { timeout: 120_000 }
  )

  test(
    "checks what is published already, as anyone who may read it",
    async () => {
      const { printed } = await publish("page", "again", {
        "index.html": "<!doctype html><html><body><main><h1>Again</h1></main></body></html>",
      })
      const checked = await instance.run("check", printed.id)
      expect(checked).toMatchObject({
        id: printed.id,
        status: "checked",
        revision: 1,
        warnings: [],
      })
      expect(existsSync(join(checked.pictures, "desktop.png"))).toBe(true)
    },
    { timeout: 120_000 }
  )
})

/** A canvas's `canvas.json`: its boards, then what else lies on it. */
function canvasOf(
  boards: readonly Readonly<Record<string, unknown>>[],
  others: readonly unknown[] = []
): string {
  return JSON.stringify({
    items: [...boards.map((board) => ({ type: "board", ...board })), ...others],
  })
}

/** A PNG's width and height, at bytes 16 to 24 of its header. */
function pngSize(png: Buffer): [number, number] {
  return [png.readUInt32BE(16), png.readUInt32BE(20)]
}

/** Waits for the browsers a check started to end: they do just after it reports. */
async function browsersGone(root: string, before: ReadonlySet<string>): Promise<void> {
  const left = async () => [...(await browsers(root))].filter((pid) => !before.has(pid))
  for (let wait = 0; (await left()).length > 0 && wait < 30; wait++) await Bun.sleep(100)
  expect(await left()).toEqual([])
}
