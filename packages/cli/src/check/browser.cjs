// What both of the check's scripts need: the browser they open, and the line of JSON they report.
"use strict"

/** Where Playwright may be: named, in the agent image, or in the project the command runs from. */
const PLAYWRIGHTS = [
  () => process.env.SIXB_PLAYWRIGHT,
  () => "/opt/sixb/js/node_modules/playwright",
  () => require.resolve("playwright", { paths: [process.cwd()] }),
  () => require.resolve("playwright-core", { paths: [process.cwd()] }),
]

function loadPlaywright() {
  for (const candidate of PLAYWRIGHTS) {
    try {
      const path = candidate()
      if (path) return require(path)
    } catch {
      // The next candidate, then none.
    }
  }
  return null
}

/**
 * Playwright's headless Chromium: the one `SIXB_CHROMIUM` names, its own, or, where it was never
 * downloaded, the Chrome installed here. Null when none starts.
 */
async function launchBrowser() {
  const playwright = loadPlaywright()
  if (!playwright) return null

  const named = process.env.SIXB_CHROMIUM
  const choices = named ? [{ executablePath: named }] : [{}, { channel: "chrome" }]
  for (const choice of choices) {
    try {
      return await playwright.chromium.launch({ headless: true, ...choice })
    } catch {
      // The next one, then none.
    }
  }
  return null
}

let reported = false
/** Writes the report, then exits once it is written: a page that stalled keeps nothing waiting. */
function report(result) {
  if (reported) return
  reported = true
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0))
}

module.exports = { launchBrowser, report }
