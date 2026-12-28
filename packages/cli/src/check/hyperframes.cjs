// Looks at a video as its reader sees it: `sixb artifacts check` runs it. A video plays rather than
// lays out, so HyperFrames checks it, on the files its export renders, which the command laid out
// as a project.
//
//   node hyperframes.cjs <job.json>
//
// The job holds the project's folder, where the video's frame is served, the seconds to picture with
// the scenes playing at each, the seconds to look at the media, the same way, the probe that looks,
// the folder the pictures go to, and the time the check has.
//
// First `hyperframes check` (lint, runtime, layout, motion, sound), for what breaks: without its
// contrast and craft passes, which judge a style the project chooses. Then a look at the media of
// the scenes playing at each instant, in the root as the app's frame plays it, sought there with
// Playwright. Then `hyperframes snapshot` at the instants to picture, which writes them and a
// contact sheet. It writes one line of JSON:
// { layout: "video", findings, sheets, frames, media?, stopped? }.
//
// Each HyperFrames command runs in a process group of its own, killed with its browser once the
// deadline passes, and the look at the media is bounded: the check then reports what it found.
"use strict"

const { spawn } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { launchBrowser, report } = require("./browser.cjs")

/**
 * HyperFrames' Chrome runs without a sandbox of its own, as Playwright's does: in an
 * Agent's sandbox, that sandbox is the boundary, and a seatbelt, as a local one on macOS, refuses
 * to nest Chrome's, which then takes no frame. It reports usage unless told not to.
 */
Object.assign(process.env, {
  HYPERFRAMES_CHROME_SANDBOX: "0",
  HYPERFRAMES_NO_TELEMETRY: "1",
  DO_NOT_TRACK: "1",
})

const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const { project, url, instants, looks, probe, out } = job
const started = Date.now()
const left = () => job.deadlineMs - (Date.now() - started)

/** What `hyperframes check` may take at most: half the time left, and never under its floor. */
const CHECK_BUDGET_MS = { min: 30_000, max: 90_000 }
/** How long past its budget `hyperframes check` is given to report what it found. */
const CHECK_GRACE_MS = 20_000
/** The time the snapshot keeps for itself, whatever the check takes. */
const SNAPSHOT_RESERVE_MS = 45_000
/** The most the look at the media takes, and the least time it is worth starting with. */
const MEDIA_MS = { min: 8_000, max: 30_000 }

/** Ends the HyperFrames command under way, its browser included. */
let stopCommand = () => {}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopCommand()
    process.exit(1)
  })
}

/**
 * Runs a command in a process group of its own and resolves with what it wrote, killing the whole
 * group, a browser included, after `ms`.
 */
function run(command, args, ms) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] })
    stopCommand = () => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        // Gone already.
      }
    }
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))

    const timer = setTimeout(
      () => {
        timedOut = true
        stopCommand()
      },
      Math.max(1_000, ms)
    )
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: String(error.message), timedOut })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

/** The JSON a HyperFrames command printed: its last line that parses, or its whole output. */
function json(stdout) {
  try {
    return JSON.parse(stdout)
  } catch {
    const line = stdout.trim().split("\n").at(-1)
    try {
      return line ? JSON.parse(line) : null
    } catch {
      return null
    }
  }
}

/**
 * HyperFrames keeps its fonts and frames in its cache, `~/.cache/hyperframes`, and takes no frame
 * when it cannot write there, as in a sandbox whose home is read only: its cache is then beside
 * this script, for this check alone.
 */
function hyperframesCache() {
  const cache =
    process.env.HYPERFRAMES_CACHE_DIR || path.join(os.homedir(), ".cache", "hyperframes")
  // A sandbox may deny what the file's mode allows: only a write says.
  const written = path.join(cache, `.sixb-${process.pid}`)
  try {
    fs.mkdirSync(cache, { recursive: true })
    fs.writeFileSync(written, "")
    fs.rmSync(written)
  } catch {
    process.env.HYPERFRAMES_CACHE_DIR = path.join(__dirname, ".hyperframes-cache")
    fs.mkdirSync(process.env.HYPERFRAMES_CACHE_DIR, { recursive: true })
  }
}

/**
 * What the scenes playing at each instant show of their media, as the probe sees them: the root is
 * opened as the app's frame plays it, sought to each instant with HyperFrames' player, and probed
 * there; past `ms`, the instants looked at so far. Undefined when that cannot be told: no
 * browser, a page that does not start, or a script that fails to load, such as GSAP in a sandbox
 * without the CDNs, where what brings media in would not run, here only.
 */
async function mediaSights(ms) {
  if (ms < MEDIA_MS.min) return undefined

  let browser
  let timer
  let over = false
  let started = false
  let failed = false
  const samples = []
  // A page that never yields keeps its browser busy: node's exit takes it with it.
  const close = () =>
    Promise.race([browser?.close(), new Promise((resolve) => setTimeout(resolve, 2_000))])

  const look = async () => {
    browser = await launchBrowser()
    if (!browser) return undefined
    // Launched once the time ran out.
    if (over) {
      await close()
      return undefined
    }
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    page.on("requestfailed", (request) => {
      if (request.resourceType() === "script") failed = true
    })
    page.on("response", (answer) => {
      if (answer.request().resourceType() === "script" && answer.status() >= 400) failed = true
    })

    await page.goto(`${url}index.html`, { waitUntil: "load" })
    await page.waitForFunction(() => {
      const player = window.__player
      return typeof window.__hfStartupError === "string" || typeof player?.seek === "function"
    })
    started = await page.evaluate(() => typeof window.__hfStartupError !== "string")
    if (!started || failed) return undefined

    const size = await page.evaluate(() => {
      const root = document.querySelector("[data-composition-id]")
      return {
        width: Number(root?.getAttribute("data-width")) || 1920,
        height: Number(root?.getAttribute("data-height")) || 1080,
      }
    })
    await page.setViewportSize(size)

    for (const { at, scenes } of looks) {
      if (over) break
      if (scenes.length === 0) continue
      await page.evaluate((time) => {
        const player = window.__player
        if (typeof player.renderSeek === "function") player.renderSeek(time, { exact: true })
        else player.seek(time)
        window.gsap?.ticker?.tick()
      }, at)
      // What the seek set is laid out by the next frame; a page that draws none moves on.
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            setTimeout(resolve, 100)
            requestAnimationFrame(() => requestAnimationFrame(resolve))
          })
      )
      samples.push({ time: at, sights: await page.evaluate(`${probe}(${JSON.stringify(scenes)})`) })
    }
    return failed ? undefined : samples
  }

  try {
    return await Promise.race([
      // A look cut short by the time fails once its browser closes, which nothing waits for.
      look().catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(started && !failed ? [...samples] : undefined), ms)
      }),
    ])
  } catch {
    return undefined
  } finally {
    over = true
    clearTimeout(timer)
    await close()
  }
}

/** The last words a failed command wrote, for the report. */
const tail = (text) => text.trim().split("\n").slice(-3).join(" ").slice(0, 300)

async function main() {
  hyperframesCache()

  const findings = []
  let stopped
  // HyperFrames takes no budget under its floor.
  const spare = left() - SNAPSHOT_RESERVE_MS - CHECK_GRACE_MS
  const budget = Math.max(CHECK_BUDGET_MS.min, Math.min(CHECK_BUDGET_MS.max, left() / 2, spare))
  const checked = await run(
    "hyperframes",
    [
      "check",
      "--json",
      "--no-contrast",
      "--no-craft",
      `--budget=${Math.floor(budget / 1000)}s`,
      project,
    ],
    budget + CHECK_GRACE_MS
  )
  const check = json(checked.stdout)
  if (check) {
    for (const pass of ["lint", "runtime", "layout", "motion", "contrast", "craft", "audio"]) {
      for (const finding of check[pass]?.findings ?? []) findings.push({ ...finding, pass })
    }
  } else {
    stopped = checked.timedOut
      ? "hyperframes check took too long"
      : `hyperframes check failed: ${tail(checked.stderr)}`
  }

  // It leaves the snapshot its time.
  const media = await mediaSights(Math.min(MEDIA_MS.max, left() - SNAPSHOT_RESERVE_MS))

  // A browser that starts badly, such as one racing another for the machine, takes no frame: the
  // snapshot is taken again once while there is time for it.
  const at = instants.map((instant) => instant.at).join(",")
  const snap = () =>
    run(
      "hyperframes",
      ["snapshot", `--at=${at}`, "--no-end", "--json", `--output=${out}`, project],
      left() - 2_000
    )
  let snapshot = await snap()
  let snapped = json(snapshot.stdout)
  if (!snapped?.frames?.length && !snapshot.timedOut && left() > 30_000) {
    snapshot = await snap()
    snapped = json(snapshot.stdout)
  }
  if (!snapped?.frames?.length) {
    stopped ??= snapshot.timedOut
      ? "hyperframes snapshot took too long"
      : `hyperframes snapshot took no frame: ${tail(snapshot.stderr) || "it gave no reason"}`
  }

  report({
    layout: "video",
    findings,
    sheets: snapped?.contactSheets ?? [],
    frames: (snapped?.frames ?? []).map((frame) => ({ path: frame.path, time: frame.time })),
    ...(media ? { media } : {}),
    ...(stopped ? { stopped } : {}),
  })
}

main().catch((error) => report({ failed: String(error?.stack ?? error).slice(0, 1000) }))
