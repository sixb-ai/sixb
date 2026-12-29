import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { ApiClient } from "../src/api-client"
import browserScript from "../src/check/browser.cjs" with { type: "text" }
import { localPolicy, serveFrame } from "../src/check/frame-server"
import { layoutWarnings, oversizedWarnings, pagesLook, pagesWarnings } from "../src/check/layout"
import pagesScript from "../src/check/pages.cjs" with { type: "text" }
import { videoInstants, videoLook } from "../src/check/video"
import { CliError } from "../src/output"
import { type ArtifactInstance, folderOf, startArtifactInstance } from "./artifact-instance"
import { isolatedConfig } from "./cli-process"

// What a check says of what its browser saw, and what it says when it could not look. The browser
// itself is `check.e2e.ts`'s.

type Problem = Parameters<typeof layoutWarnings>[0][number]

const rect = { x: 96, y: 72, width: 200, height: 22 }
const problem = (overrides: Partial<Problem>): Problem => ({
  code: "small_text",
  rect,
  text: "Q3 2026",
  selector: "p.eyebrow",
  size: 16,
  slide: 1,
  theme: "light",
  ...overrides,
})

describe("layout warnings", () => {
  test("name one cause once, with every slide it is on, worst first", () => {
    const warnings = layoutWarnings([
      problem({ slide: 1, text: "Q3 2026" }),
      problem({ slide: 2, text: "Highlights" }),
      problem({ slide: 3, text: "Regions" }),
      problem({ slide: 5, text: "Parts" }),
      problem({ slide: 2, theme: "dark", text: "Highlights" }),
      problem({ code: "outside", slide: 4, text: "A long table", selector: "table" }),
      problem({
        code: "contrast",
        slide: 2,
        theme: "dark",
        selector: "span.kicker",
        text: "Territories",
        ratio: 2.72,
        colors: ["#1d5f68", "#0a0a0a"],
      }),
    ])
    expect(warnings).toEqual([
      {
        code: "layout_outside",
        part: "4",
        message:
          "Slide 4: table “A long table” runs past the slide's edge at 96,72 (200×22), which cuts it off.",
      },
      {
        code: "layout_contrast",
        part: "2",
        message:
          "Slide 2: span.kicker “Territories” has a contrast of 2.72:1 (#1d5f68 on #0a0a0a), under WCAG AA in dark mode.",
      },
      {
        code: "layout_small_text",
        part: "1",
        message:
          "Slides 1–3 and 5: p.eyebrow “Q3 2026”, “Highlights” and 2 more are 16px; nothing on a slide may be under 18px.",
      },
    ])
  })

  test("name a page's problems by the widths they are at, with a page's own limits", () => {
    const warnings = layoutWarnings([
      problem({ slide: undefined, view: "desktop", size: 11, text: "Updated daily" }),
      problem({ slide: undefined, view: "phone", size: 11, text: "Updated daily" }),
      problem({
        code: "small_target",
        slide: undefined,
        view: "phone",
        selector: "button.ghost",
        text: "×",
        size: 18,
      }),
    ])
    expect(warnings).toEqual([
      {
        code: "layout_small_target",
        part: "phone",
        message:
          "On a phone (390px): button.ghost “×” is 18px across; make each control at least 24px each way.",
      },
      {
        code: "layout_small_text",
        part: "desktop",
        message:
          "At 1280px and on a phone (390px): p.eyebrow “Updated daily” is 11px; nothing on a page may be under 12px.",
      },
    ])
  })

  test("name a designed document's problems on its sheet, or on a phone when only there", () => {
    const colors: [string, string] = ["#c86f3d", "#ffffff"]
    const contrast = { code: "contrast", slide: undefined, selector: "span.number" } as const
    const warnings = layoutWarnings(
      [
        problem({ ...contrast, text: "01", ratio: 3.62, colors }),
        problem({ ...contrast, view: "phone", text: "01", ratio: 3.62, colors }),
        problem({
          code: "wide",
          slide: undefined,
          view: "phone",
          selector: "img",
          text: "img",
          rect: { x: 249, y: 171, width: 210, height: 210 },
        }),
      ],
      "document"
    )
    // Reproduce by dropping `checked`: the phone's problem reads as a web page's, and the sheet's
    // contrast as only a phone's.
    expect(warnings).toEqual([
      {
        code: "layout_wide",
        part: "phone",
        message:
          "On a phone (390px): img “img” runs past the screen's right edge at 249,171 (210×210), so the document scrolls sideways; let it wrap, or stack it in an @media screen and (max-width: 600px) rule.",
      },
      {
        code: "layout_contrast",
        message:
          "In the document: span.number “01” has a contrast of 3.62:1 (#c86f3d on #ffffff), under WCAG AA in light mode.",
      },
    ])
  })

  test("stop at twelve, and say how many more the screenshots show", () => {
    const warnings = layoutWarnings(
      Array.from({ length: 15 }, (_, index) =>
        problem({ code: "outside", slide: index + 1, text: `Table ${index + 1}` })
      )
    )
    expect(warnings).toHaveLength(13)
    expect(warnings.at(-1)).toEqual({
      code: "layout_more",
      message: "3 more layout problems; the screenshots show them.",
    })
  })
})

describe("what a check found", () => {
  test("names a board that stopped answering, and one too small for its page", () => {
    expect(
      pagesWarnings("canvas", {
        stalls: [{ board: "region", message: "board 'region' in light mode did not respond" }],
        oversized: [{ board: "deck", w: 520, h: 292, page: { w: 1280, h: 720 } }],
      })
    ).toEqual([
      {
        code: "layout_board_too_small",
        part: "deck",
        message:
          'Board \'deck\' is 520×292 but its page draws 1280×720, so the canvas, its preview and the opened board show only its top left. Set its "w" and "h" in canvas.json to 1280 and 720: the canvas\'s zoom draws it small, never a smaller board.',
      },
      {
        code: "layout_incomplete",
        part: "region",
        message:
          "Board 'region' stopped answering: board 'region' in light mode did not respond. The check went on without it.",
      },
    ])
    expect(oversizedWarnings([])).toEqual([])
  })

  test("says what a designed document's pictures are, with paper and without", () => {
    const paged = pagesLook("document", {
      pages: 42,
      screenshots: ["/checks/phone.png", "/checks/page-01.png", "/checks/page-02.png"],
    })
    expect(paged).toContain(
      "page-NN.png is each page as it prints (42 pages, the first 2 pictured)"
    )

    const sheet = pagesLook("document", { screenshots: ["/checks/document.png"] })
    expect(sheet).toContain("give its stylesheet an @page rule with a size to print it")

    expect(pagesLook("page", { screenshots: [] })).toBe(
      "No picture could be taken: the warnings say why."
    )
  })
})

describe("the frame a check opens", () => {
  const FRAME = "/api/artifact-frames/token/"

  /** An API that answers each path under the frame with its own name. */
  function frameApi(headers: Record<string, string> = {}) {
    const opened: string[] = []
    const open = async (path: string) => {
      opened.push(path)
      if (path.endsWith("missing.png"))
        throw new CliError({ code: "not_found", status: 404, message: "None" })
      return new Response(path, { headers })
    }
    return { api: { open } as unknown as ApiClient, opened }
  }

  test("is the version's own, under its own policy, named here", async () => {
    // Guard proof: send the frame's policy as it came; the browser refuses every script and
    // stylesheet, which the policy allows from the API's address alone.
    const policy = `default-src 'none'; script-src https://api.example.com${FRAME} 'unsafe-inline'; img-src data: https://api.example.com${FRAME}`
    const { api, opened } = frameApi({
      "content-security-policy": policy,
      "content-type": "text/html",
      "set-cookie": "session=1",
    })
    const frame = await serveFrame(api, {
      frame: FRAME,
      query: async () => null,
      recordings: new Map(),
    })
    try {
      const page = await fetch(`${frame.url}boards/one.html?pages`)
      expect(await page.text()).toBe(`${FRAME}boards/one.html?pages`)
      expect(page.headers.get("content-security-policy")).toBe(
        `default-src 'none'; script-src ${frame.url} 'unsafe-inline'; img-src data: ${frame.url}`
      )
      expect(page.headers.get("set-cookie")).toBeNull()

      expect((await fetch(`${frame.url}missing.png`)).status).toBe(404)
      expect(opened).toEqual([`${FRAME}boards/one.html?pages`, `${FRAME}missing.png`])
    } finally {
      frame.close()
    }
    expect(localPolicy("default-src 'none'", FRAME, frame.url)).toBe("default-src 'none'")
  })

  test("answers the version's queries as the caller, each run once, and keeps why one failed", async () => {
    // Guard proof: run the query for every request (drop `answers`); a page opened at two widths
    // and in two themes runs it four times.
    const ran: string[] = []
    const { api } = frameApi()
    const frame = await serveFrame(api, {
      frame: FRAME,
      query: async (name) => {
        ran.push(name)
        if (name === "blocked")
          throw new CliError({ code: "forbidden", status: 403, message: "Not yours." })
        return { kind: "objects", total: 1 }
      },
      recordings: new Map(),
    })
    try {
      const read = (name: string) => fetch(`${frame.url}__sixb/queries/${name}.json`)
      expect(await (await read("open")).json()).toEqual({ kind: "objects", total: 1 })
      await read("open")
      const blocked = await read("blocked")
      expect(blocked.status).toBe(403)
      expect(await blocked.json()).toEqual({ error: "Not yours." })
      expect(ran).toEqual(["open", "blocked"])
      expect([...frame.failedQueries]).toEqual([["blocked", "Not yours."]])
    } finally {
      frame.close()
    }
  })

  test("plays a recording from this computer, a part at a time, and nothing else from it", async () => {
    // Guard proof: read any path from the folder the recording is in; the second file is served.
    const root = await mkdtemp(join(tmpdir(), "sixb-frame-"))
    await writeFile(join(root, "a b.mp4"), "0123456789")
    await writeFile(join(root, "secret.txt"), "mine")
    const { api } = frameApi()
    const frame = await serveFrame(api, {
      frame: FRAME,
      query: async () => null,
      recordings: new Map([["media/a b.mp4", join(root, "a b.mp4")]]),
    })
    try {
      const url = `${frame.url}media/a%20b.mp4`
      expect(await (await fetch(url)).text()).toBe("0123456789")
      const part = await fetch(url, { headers: { range: "bytes=2-4" } })
      expect([part.status, await part.text()]).toEqual([206, "234"])
      expect(part.headers.get("content-range")).toBe("bytes 2-4/10")
      expect((await fetch(url, { headers: { range: "bytes=20-" } })).status).toBe(416)

      const other = await fetch(`${frame.url}media/..%2Fsecret.txt`)
      expect(await other.text()).toBe(`${FRAME}media/..%2Fsecret.txt`)
    } finally {
      frame.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

test("names the scene of each frame on a video's contact sheets, numbered from 1 on each", () => {
  const scenes = ["intro", "demo", "detail", "outro"].map((id, index) => ({
    id,
    startMs: index * 2_000,
    durationMs: 2_000,
  }))
  const frames = videoInstants({ durationMs: 8_000, scenes })
  const report = {
    frames: frames.map(({ atMs }) => ({ path: `/checks/${atMs}.png`, time: atMs / 1000 })),
    // HyperFrames pages its sheet by nine frames.
    sheets: ["/checks/contact-sheet-1.jpg", "/checks/contact-sheet-2.jpg"],
  }
  expect(videoLook(frames, report, (path) => path.replace("/checks/", ""))).toStartWith(
    "contact-sheet-1.jpg (1–4 intro, 5–7 demo, 8–9 detail); contact-sheet-2.jpg (1 detail, 2–4 outro): 13 frames"
  )
})

describe("a publish's check", () => {
  let root: string
  let instance: ArtifactInstance
  const path = process.env.PATH

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sixb-cli-check-"))
    instance = await startArtifactInstance()
  })
  afterEach(async () => {
    process.env.PATH = path
    await instance.stop()
    await rm(root, { recursive: true, force: true })
  })

  /** Puts a `node` first on the PATH that runs this instead of the check's script. */
  async function nodeThat(script: string): Promise<void> {
    await mkdir(join(root, "bin"), { recursive: true })
    await writeFile(join(root, "bin/node"), `#!/bin/sh\n${script}\n`)
    await chmod(join(root, "bin/node"), 0o755)
    process.env.PATH = `${join(root, "bin")}:${path}`
  }

  async function publishPage() {
    const folder = await folderOf(root, `page-${crypto.randomUUID()}`, {
      "index.html": "<!doctype html><html><body><h1>One</h1></body></html>",
    })
    return instance.run("publish", folder, "--kind", "page", "--title", "One")
  }

  test("says why it could not look, and the page stays published", async () => {
    // Guard proof: drop `.catch(checkFailure)` and the reasons of runScript; a computer with no
    // browser then fails every publish.
    const reasons: [script: string, reason: string][] = [
      [`echo '{"skipped":"no_browser"}'`, "there is no browser here"],
      [`printf '%s' '{"failed":"Error: no\\nat x"}'`, "it failed: Error: no at x"],
      ["echo Segmentation fault >&2; exit 1", "it failed: Segmentation fault"],
      ["exit 1", "it failed: it gave no reason"],
    ]
    for (const [script, reason] of reasons) {
      await nodeThat(script)
      const published = await publishPage()
      expect(published).toMatchObject({ version: 1, created: true, warnings: [] })
      expect(published.check).toMatchObject({ status: "skipped" })
      expect(published.check.reason).toStartWith(reason)
    }

    process.env.PATH = join(root, "empty")
    expect((await publishPage()).check.reason).toBe("Node.js is not installed here")
  })

  test("keeps what the browser reported, however it ended", async () => {
    // Guard proof: look at the exit code before the report; a browser that hung on its way out
    // then loses what it found.
    await nodeThat(
      `echo '{"layout":"page","problems":[],"errors":["app.js did not load (404)"],"screenshots":["/checks/desktop.png","/checks/phone.png"]}'; exit 137`
    )
    const { check, warnings } = await publishPage()
    expect(check).toMatchObject({ status: "checked", revision: 1 })
    expect(check.look).toContain("desktop.png and phone.png")
    expect(warnings).toEqual([
      {
        code: "layout_load_error",
        message: "While the page loaded: app.js did not load (404).",
      },
    ])
  })

  test("says what is published before it looks, for a caller that stops waiting", async () => {
    // Guard proof: drop the line on stderr from publishArtifact; a publish whose command is cut off while the
    // browser works reads as one that never happened, and is run again as a second artifact.
    await nodeThat(`echo '{"skipped":"no_browser"}'`)
    const { id } = await publishPage()
    expect(JSON.parse(instance.stderr())).toEqual({
      published: {
        id,
        address: `artifact:${id}`,
        kind: "page",
        title: "One",
        version: 1,
        revision: 1,
        created: true,
      },
    })
  })

  test("lays a video out as its export renders it: recordings from here, or their proxies", async () => {
    // Guard proof: keep the frame's HTML as it is served (drop FRAME_ONLY); HyperFrames then plays
    // the frame's player beside its own, and looks for a file named with the proxy's query.
    await nodeThat(
      `cp -RL "$(dirname "$2")/project" "${join(root, "project")}"; cp "$2" "${join(root, "job.json")}"; echo '{"layout":"video","findings":[],"sheets":[],"frames":[]}'`
    )
    await writeFile(join(root, "bin/hyperframes"), "", { mode: 0o755 })
    const scene = (id: string, body: string) =>
      `<template><div data-composition-id="${id}" data-width="1280" data-height="720">${body}</div></template>`
    const shot = await folderOf(root, "shot", { "a.png": "a picture" })
    const lender = await instance.run(
      "publish",
      join(shot, "a.png"),
      "--kind",
      "file",
      "--title",
      "A"
    )
    const folder = await folderOf(root, "film", {
      "index.html": `<!doctype html><html><head></head><body><div data-composition-id="main" data-width="1280" data-height="720">
        <div data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="2"></div>
        <div data-composition-id="demo" data-composition-src="scenes/demo.html" data-start="intro" data-duration="3"></div>
      </div></body></html>`,
      "scenes/intro.html": scene("intro", `<img src="artifact:${lender.id}/a.png" alt="">`),
      "scenes/demo.html": scene("demo", '<video src="media/clip.mp4" muted></video>'),
      "media/clip.mp4": "the footage",
    })
    const project = (path: string) => readFile(join(root, "project", path), "utf8")

    const film = await instance.run("publish", folder, "--kind", "video", "--title", "Film")
    expect(film.check).toMatchObject({ status: "checked" })
    expect(await project("index.html")).not.toContain("__sixb/")
    expect(await project("scenes/intro.html")).toContain(`__sixb/ref/${lender.id}@latest/a.png`)
    expect(await project(`__sixb/ref/${lender.id}@latest/a.png`)).toBe("a picture")
    expect(await project("media/clip.mp4")).toBe("the footage")
    // The first frame, then each scene 0.4 s in, at its middle and at its end.
    expect(JSON.parse(await readFile(join(root, "job.json"), "utf8")).instants).toEqual(
      [0, 0.4, 1, 1.8, 2.4, 3.5, 4.75].map((at) => ({ at, scenes: [at < 2 ? "intro" : "demo"] }))
    )

    // Checked from anywhere else: with no proxy yet, the recording is left out, and said to be.
    await rm(join(root, "project"), { recursive: true })
    const early = await instance.run("check", film.id)
    expect(early.warnings).toEqual([
      expect.objectContaining({
        code: "video_unchecked_media",
        message: expect.stringContaining("media/clip.mp4 was not checked"),
      }),
    ])

    await proxied(film.id, "media/clip.mp4", "the proxy")
    await rm(join(root, "project"), { recursive: true })
    const checked = await instance.run("check", film.id)
    expect(checked.warnings).toEqual([])
    expect(await project("media/clip.mp4")).toBe("the proxy")
    expect(await project("scenes/demo.html")).toContain('src="media/clip.mp4"')
  })

  /** Keeps a proxy for a recording of the artifact, as the render worker does. */
  async function proxied(id: string, file: string, bytes: string): Promise<void> {
    const { artifacts } = instance.host.storage
    const projectId = instance.host.id
    const version = await artifacts?.getVersion({ projectId, artifactId: id, version: 1 })
    const recording = version?.files.find((each) => each.path === file)
    if (!artifacts || !recording) throw new Error(`No recording at ${file}`)

    const body = new TextEncoder().encode(bytes)
    const proxy = await instance.host.blobStorage.put({ body, mediaType: "video/mp4" })
    const pending = { status: "pending" } as const
    await artifacts.putMedia({
      projectId,
      digest: recording.file.digest,
      parts: {
        probe: pending,
        proxy: { status: "ready", file: proxy },
        poster: pending,
        filmstrip: pending,
        waveform: pending,
        cuts: pending,
        transcript: pending,
      },
      attempts: 1,
      updatedAt: new Date("2026-12-01T10:00:00.000Z"),
    })
  }

  // Guard proof: drop either onInterrupt from check/index.ts; the browser's script never hears that
  // its command ended, or the work folder stays.
  test("leaves nothing running or behind when its command is stopped", async () => {
    const { id } = await publishPage()

    // A `node` that tells this test when it starts, and when it is told to stop.
    const heard = {
      started: Promise.withResolvers<string>(),
      stopped: Promise.withResolvers<void>(),
    }
    const listener = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/started")
          heard.started.resolve(await request.text())
        else heard.stopped.resolve()
        return new Response()
      },
    })
    await writeFile(
      join(root, "browser.ts"),
      `const tell = (what: string) =>
        fetch("${listener.url}" + what, { method: "POST", body: process.argv.at(-1) })
      process.on("SIGTERM", async () => {
        await tell("stopped")
        process.exit()
      })
      await tell("started")
      setTimeout(() => {}, 20_000)
      export {}`
    )
    await nodeThat(`exec "${process.execPath}" "${join(root, "browser.ts")}" "$2"`)

    const config = await isolatedConfig()
    const command = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../src/main.ts"), "artifacts", "check", id],
      {
        env: { ...process.env, ...config.env, ...instance.env },
        stdout: "ignore",
        stderr: "ignore",
      }
    )
    try {
      const work = dirname(await heard.started.promise)
      expect(await readdir(work)).toContain("job.json")

      command.kill("SIGTERM")
      await command.exited
      expect(command.signalCode).toBe("SIGTERM")
      await heard.stopped.promise
      expect(existsSync(work)).toBe(false)
    } finally {
      command.kill("SIGKILL")
      await listener.stop(true)
      await config.cleanup()
    }
  })

  test("is not run for what Sixb draws itself, nor with --no-check", async () => {
    await nodeThat("exit 1")
    const folder = await folderOf(root, "notes", { "document.md": "# Notes\n" })
    const published = await instance.run(
      "publish",
      folder,
      "--kind",
      "document",
      "--title",
      "Notes"
    )
    expect(published.check).toBeUndefined()
    expect(await instance.run("check", published.id)).toMatchObject({ status: "skipped" })

    const page = await folderOf(root, "page", { "index.html": "<!doctype html><h1>One</h1>" })
    const unchecked = await instance.run(
      "publish",
      page,
      "--kind",
      "page",
      "--title",
      "One",
      "--no-check"
    )
    expect(unchecked.check).toBeUndefined()
  })
})

test("a check stops at its deadline, and reports what it found until then", async () => {
  // A Playwright whose page answers for the first slide and never again, like a deck whose script
  // never yields, and whose connection keeps node alive as Chromium's does. Guard proof: remove
  // pages.cjs's deadline; the script says nothing until it is killed.
  const work = await mkdtemp(join(tmpdir(), "sixb-pages-"))
  try {
    await writeFile(join(work, "playwright.cjs"), HANGING_PLAYWRIGHT)
    await writeFile(join(work, "browser.cjs"), browserScript)
    await writeFile(join(work, "check.cjs"), pagesScript)
    await writeFile(
      join(work, "job.json"),
      JSON.stringify({
        layout: "deck",
        url: "http://127.0.0.1:1/",
        entry: "index.html",
        out: work,
        probe: "(() => [])",
        themes: { light: { dark: false, tokens: {} } },
        deadlineMs: 500,
      })
    )
    const child = Bun.spawn(["node", join(work, "check.cjs"), join(work, "job.json")], {
      env: { ...process.env, SIXB_PLAYWRIGHT: join(work, "playwright.cjs") },
      stdout: "pipe",
    })
    const kill = setTimeout(() => child.kill("SIGKILL"), 8_000)
    const [output] = await Promise.all([new Response(child.stdout).text(), child.exited])
    clearTimeout(kill)
    expect(JSON.parse(output)).toMatchObject({
      layout: "deck",
      slides: 2,
      screenshots: [join(work, "slide-01.png")],
      stopped: "the check took longer than 1 seconds",
    })
    expect(await readFile(join(work, "slide-01.png"), "utf8")).toBe("png")
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}, 10_000)

const HANGING_PLAYWRIGHT = `const { writeFileSync } = require("node:fs")
exports.chromium = {
  async launch() {
    const connection = setInterval(() => {}, 1000)
    const page = {
      on() {},
      async goto() {},
      async addStyleTag() {},
      async evaluate(fn) {
        if (typeof fn === "string") return []
        return String(fn).includes(".length") ? 2 : undefined
      },
      waitForFunction: (_fn, slide) => (slide === 1 ? Promise.resolve() : new Promise(() => {})),
      async screenshot({ path }) {
        writeFileSync(path, "png")
      },
    }
    return { newPage: async () => page, close: async () => clearInterval(connection) }
  },
}
`
