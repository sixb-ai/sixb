import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateAppEntry, generateRouteManifest } from "../src/codegen"

interface SharedAppFixture {
  readonly root: string
  readonly appDir: string
  readonly generatedDir: string
}

async function createFixture(): Promise<SharedAppFixture> {
  const root = await mkdtemp(join(tmpdir(), "sixb-shared-app-"))
  const appDir = join(root, "app")
  const generatedDir = join(root, ".sixb", "generated")
  await mkdir(join(appDir, "public"), { recursive: true })
  await writeFile(join(appDir, "globals.css"), "body { color: inherit; }\n")
  await writeFile(
    join(appDir, "layout.tsx"),
    [
      'export const metadata = { title: "Private workspace", favicon: "/favicon.svg" }',
      "export default function Layout({ children }) { return children }",
      "",
    ].join("\n")
  )
  await writeFile(join(appDir, "public", "favicon.svg"), "<svg></svg>\n")
  return { root, appDir, generatedDir }
}

const SECRET = "S".repeat(22)

describe("generated shared application bootstrap", () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  test("aborts the executable bootstrap when the secret cannot leave the address bar", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { sharedHtmlPath } = await generateAppEntry(fixture.root, fixture.generatedDir)
    const shell = await readFile(sharedHtmlPath, "utf-8")
    let sharedImports = 0

    await executeSharedShellBootstrap(shell, {
      pathname: `/s/${SECRET}`,
      replaceState() {
        throw new DOMException("history unavailable", "SecurityError")
      },
      async loadSharedMain() {
        sharedImports += 1
        return { startSharedApp() {} }
      },
    })

    expect(sharedImports).toBe(0)
  })

  // The shell's inline bootstrap runs here with the browser stubbed. Removing or moving the scrub
  // reorders the events; reading a grant id as a secret, or the reverse, changes the bootstrap.
  test.each([
    {
      name: "removes a link's secret from the address bar before importing any shared code",
      pathname: `/s/${SECRET}`,
      events: ["scrub /s/?utm_source=newsletter", "import", "start"],
      bootstrap: { prefix: "/s", secret: SECRET },
    },
    {
      name: "resumes an open link by the grant in its path, page and anchor left as they are",
      pathname: "/s/shr_1/reports/report-1",
      events: ["import", "start"],
      bootstrap: { prefix: "/s", grantId: "shr_1" },
    },
    {
      name: "opens nothing once reloaded where the secret was taken out of the address bar",
      pathname: "/s/",
      events: [],
      bootstrap: undefined,
    },
    {
      name: "opens a link on a share domain, where nothing comes before the secret",
      pathname: `/${SECRET}`,
      events: ["scrub /?utm_source=newsletter", "import", "start"],
      bootstrap: { prefix: "", secret: SECRET },
    },
    {
      name: "resumes an open link on a share domain",
      pathname: "/shr_1",
      events: ["import", "start"],
      bootstrap: { prefix: "", grantId: "shr_1" },
    },
  ])("$name", async ({ pathname, events: expectedEvents, bootstrap }) => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { sharedHtmlPath } = await generateAppEntry(fixture.root, fixture.generatedDir)
    const shell = await readFile(sharedHtmlPath, "utf-8")
    const events: string[] = []
    let receivedBootstrap: unknown

    await executeSharedShellBootstrap(shell, {
      pathname,
      replaceState(_state, _title, url) {
        events.push(`scrub ${url}`)
      },
      async loadSharedMain() {
        events.push("import")
        return {
          startSharedApp(bootstrap) {
            events.push("start")
            receivedBootstrap = bootstrap
          },
        }
      },
    })

    expect(events).toEqual([...expectedEvents])
    expect(receivedBootstrap).toEqual(bootstrap)
  })

  test("exchanges a secret once, then shows the grant's page before any app code loads", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { sharedMainPath } = await generateAppEntry(fixture.root, fixture.generatedDir)
    const sharedMain = await readFile(sharedMainPath, "utf-8")

    const exchange = sharedMain.indexOf("await exchangeSixbSharedLink(config, secret)")
    const forgetSecret = sharedMain.indexOf("secret = null", exchange)
    const connect = sharedMain.indexOf("controller = connect(grantId)", forgetSecret)
    const accept = sharedMain.indexOf("session = controller.accept(exchanged)", connect)
    const showPage = sharedMain.indexOf(
      "if (!showPage(basenameOf(grantId) + pageOf(session.destinationPath))) return",
      accept
    )
    const resume = sharedMain.indexOf("session = await controller.getSession()", showPage)
    const loadStyles = sharedMain.indexOf("await loadAppStyles?.()", resume)
    const importApp = sharedMain.indexOf('await import("./app-runtime")', loadStyles)
    const start = sharedMain.indexOf(
      "startApp({ basename: basenameOf(grantId), sharedSession: session })",
      importApp
    )

    // A retry after a successful exchange resumes the session: the secret is never sent twice.
    // The page the grant names is in the address bar before the app runtime is imported.
    expect(exchange).toBeGreaterThan(-1)
    expect(forgetSecret).toBeGreaterThan(exchange)
    expect(connect).toBeGreaterThan(forgetSecret)
    expect(accept).toBeGreaterThan(connect)
    expect(showPage).toBeGreaterThan(accept)
    expect(resume).toBeGreaterThan(showPage)
    expect(loadStyles).toBeGreaterThan(resume)
    expect(importApp).toBeGreaterThan(loadStyles)
    expect(start).toBeGreaterThan(importApp)
    expect(sharedMain).toContain('window.history.replaceState(window.history.state, "", path)')
    expect(sharedMain).toContain("window.location.replace(path)")

    expect(sharedMain).not.toContain('from "./app-runtime"')
    expect(sharedMain).not.toContain('from "./routes"')
    expect(sharedMain).not.toContain("RootLayout")
    expect(sharedMain).toContain("readonly loadAppStyles?: () => Promise<void>")
  })

  test("opens an artifact at the part its link names, and keeps it in the address", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { sharedMainPath } = await generateAppEntry(fixture.root, fixture.generatedDir)
    const sharedMain = await readFile(sharedMainPath, "utf-8")
    const source = /^function pageOf[\s\S]*?^}$/m.exec(sharedMain)?.[0]
    if (!source) throw new Error("Expected the generated page of a link.")

    const pageOf = (path: string, search: string): string =>
      new Function(
        "window",
        "path",
        `${new Bun.Transpiler({ loader: "ts" }).transformSync(source)}\nreturn pageOf(path)`
      )({ location: { search } }, path)

    // Only where it opens: the visit's UTM parameters are not part of the page.
    expect(pageOf("/artifacts/art_1", "?utm_source=newsletter&part=price&open=1")).toBe(
      "/artifacts/art_1?part=price&open=1"
    )
    expect(pageOf("/artifacts/art_1", "?part=chart%3Dsla")).toBe(
      "/artifacts/art_1?part=chart%3Dsla"
    )
    expect(pageOf("/artifacts/art_1", "")).toBe("/artifacts/art_1")
    expect(pageOf("/reports/r1", "?part=price")).toBe("/reports/r1")
  })

  test("hands the session the bootstrap loaded to the app instead of fetching it again", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { mainPath, runtimePath, sharedMainPath } = await generateAppEntry(
      fixture.root,
      fixture.generatedDir
    )
    const main = await readFile(mainPath, "utf-8")
    const runtime = await readFile(runtimePath, "utf-8")
    const sharedMain = await readFile(sharedMainPath, "utf-8")

    expect(main).toContain("startApp({ session: authSession ?? undefined })")
    expect(runtime).toContain(
      "if (options.session) queryClient.setQueryData(getAuthSessionQueryKey(), options.session)"
    )
    // A shared link has no member session to hand over: the guest's session goes instead, and
    // nothing asks for a member's.
    expect(sharedMain).toContain(
      "startApp({ basename: basenameOf(grantId), sharedSession: session })"
    )
    expect(runtime).toContain(
      "if (options.sharedSession) keepSharedSession(queryClient, options.sharedSession)"
    )
  })

  test("keeps the shared transport in a distinct generic shell and document boundary", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const { runtimePath, sharedHtmlPath, sharedMainPath } = await generateAppEntry(
      fixture.root,
      fixture.generatedDir,
      { apiBaseUrl: "https://api.example.test" }
    )
    const runtime = await readFile(runtimePath, "utf-8")
    const shell = await readFile(sharedHtmlPath, "utf-8")
    const sharedMain = await readFile(sharedMainPath, "utf-8")

    expect(shell).toContain('<meta name="robots" content="noindex, nofollow, noarchive" />')
    expect(shell).toContain('<meta name="referrer" content="no-referrer" />')
    expect(shell).not.toContain('rel="manifest"')
    expect(shell).not.toContain('rel="icon"')
    expect(shell).not.toContain('rel="apple-touch-icon"')
    expect(shell).toContain('"baseUrl":"https://api.example.test"')
    expect(shell).toContain('"enabled":false')
    expect(shell).not.toContain("app.webmanifest")
    // The shell names no app code: its one module loads only after the bootstrap above.
    expect(shell).not.toContain('<script type="module">')
    expect(shell).not.toContain('src="./shared-main.tsx"')
    expect(shell).not.toContain('import("./app-runtime")')
    expect(shell).not.toContain("configureSixbSharedBrowserClient")

    const genericMessage = "This shared link is invalid, expired, or no longer available."
    expect(shell).toContain(genericMessage)
    // The bootstrap reads it from the catalog; the shell inlines every translation.
    expect(sharedMain).toContain("messages.unavailableDetail")
    // Shared links cannot read project settings: they declare the reader's language instead.
    expect(sharedMain).toContain("document.documentElement.lang = browserAppLocale()")
    expect(shell).toContain('document.documentElement.lang = language || "en"')
    expect(shell).toContain("Ce lien de partage est invalide")
    expect(sharedMain).not.toContain('", error)')

    // Shared links are captured before React Router can open them in a member's document;
    // programmatic navigation gates the page tree while forcing the document boundary.
    expect(runtime).toContain(
      'const RESERVED_PATH_PREFIXES = ["/api", "/auth", "/ws", "/docs", "/health", "/ready", "/s"]'
    )
    expect(runtime).toContain("if (isReservedPath(appPath)) return")
    expect(runtime).toContain("<SharedDocumentLinkInterceptor basename={basename} />")
    expect(runtime).toContain('document.addEventListener("click", onClick, true)')
    expect(runtime).toContain("event.stopImmediatePropagation()")
    expect(runtime).toContain(
      "const documentUrl = new URL(appPath + url.search + url.hash, url.origin)"
    )
    expect(runtime).toContain("window.location.assign(documentUrl.href)")
    expect(runtime).toContain("<SharedDocumentBoundary>")
    expect(runtime).toContain("React.useLayoutEffect")
    expect(runtime).toContain("return crossingBoundary ? null : children")
    expect(runtime).toContain("window.location.reload()")
    expect(runtime).toContain("? messages.sharedDetail")
    expect(runtime).toContain("<RoutedApp hideErrorDetails />")
    expect(runtime).toContain('console.error("[SixbApp] A shared page failed to render.")')
  })

  // Reproduce: render `renderUnavailable` in place of Sixb's screen once `established` is set, or
  // import the screen statically, and the ordering checks below fail.
  test("loads the project's unavailable screen only once a link opens nothing", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)
    const withoutScreen = await generateAppEntry(fixture.root, fixture.generatedDir)
    const defaultMain = await readFile(withoutScreen.sharedMainPath, "utf-8")
    expect(defaultMain).toContain(
      "const loadUnavailableScreen: (() => Promise<UnavailableScreenModule>) | null = null"
    )
    expect(await Bun.file(join(fixture.generatedDir, "shared-unavailable.tsx")).exists()).toBe(
      false
    )

    await writeFile(
      join(fixture.appDir, "shared-unavailable.tsx"),
      "export default function Unavailable({ title }) { return <h1>{title}</h1> }\n"
    )
    const { sharedMainPath } = await generateAppEntry(fixture.root, fixture.generatedDir)
    const sharedMain = await readFile(sharedMainPath, "utf-8")
    const screen = await readFile(join(fixture.generatedDir, "shared-unavailable.tsx"), "utf-8")

    expect(sharedMain).toContain('() => import("./shared-unavailable")')
    expect(sharedMain).not.toContain('from "./shared-unavailable"')
    // Before a session exists the controller is retired and the project's screen shows; after,
    // the live session keeps Sixb's own screen.
    const established = sharedMain.indexOf("} else if (established) {")
    const builtIn = sharedMain.indexOf('renderSharedFallback("unavailable")', established)
    const dispose = sharedMain.indexOf("controller?.dispose()", established)
    const custom = sharedMain.indexOf("renderUnavailable(loadAppStyles)", established)
    expect(established).toBeGreaterThan(-1)
    expect(builtIn).toBeGreaterThan(established)
    expect(dispose).toBeGreaterThan(builtIn)
    expect(custom).toBeGreaterThan(dispose)
    expect(sharedMain).toContain("title: messages.unavailableTitle")

    expect(screen).toContain('import SharedUnavailable from "../../app/shared-unavailable.tsx"')
    expect(screen).toContain('import "../../app/globals.css"')
    expect(screen).not.toContain("QueryClientProvider")
    expect(screen).not.toContain("SixbEventsProvider")
    expect(screen).toContain("<Boundary onError={fail}>")

    // Removing the file removes the generated screen with it.
    await rm(join(fixture.appDir, "shared-unavailable.tsx"))
    await generateAppEntry(fixture.root, fixture.generatedDir)
    expect(await Bun.file(join(fixture.generatedDir, "shared-unavailable.tsx")).exists()).toBe(
      false
    )
  })

  test("rejects app/s pages because shared links open there and reuse ordinary pages", async () => {
    const fixture = await createFixture()
    roots.push(fixture.root)

    await expect(
      generateRouteManifest(
        [
          {
            path: "/s/:grantId",
            filePath: join(fixture.appDir, "s", "[grantId]", "page.tsx"),
            relativePath: "s/[grantId]/page.tsx",
          },
        ],
        fixture.generatedDir
      )
    ).rejects.toThrow('s/[grantId]/page.tsx maps to the reserved "/s/:grantId" route')

    await expect(
      generateRouteManifest(
        [
          {
            path: "/shared",
            filePath: join(fixture.appDir, "shared", "page.tsx"),
            relativePath: "shared/page.tsx",
          },
        ],
        fixture.generatedDir
      )
    ).resolves.toBe(join(fixture.generatedDir, "routes.ts"))
  })
})

interface SharedShellHarnessOptions {
  readonly pathname: string
  readonly replaceState: (state: unknown, title: string, url: string) => void
  readonly loadSharedMain: () => Promise<{
    readonly startSharedApp: (bootstrap: unknown) => void
  }>
}

async function executeSharedShellBootstrap(
  shell: string,
  options: SharedShellHarnessOptions
): Promise<void> {
  const scripts = [...shell.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  const source = scripts.at(-1)?.[1]
  if (!source) throw new Error("Expected the generated shared bootstrap script.")

  const rewrittenImport = source.replace(
    'const { startSharedApp } = await import("./shared-main.tsx")',
    "const { startSharedApp } = await loadSharedMain()"
  )
  if (rewrittenImport === source) {
    throw new Error("Expected to instrument the generated shared import.")
  }
  const executableSource = rewrittenImport.replace(
    "void bootstrapSharedApp()",
    "return bootstrapSharedApp()"
  )
  if (executableSource === rewrittenImport) {
    throw new Error("Expected to instrument the generated bootstrap invocation.")
  }

  const root = { replaceChildren() {} }
  const documentStub = {
    documentElement: { lang: "" },
    getElementById() {
      return root
    },
    createElement() {
      return {
        style: { cssText: "" },
        setAttribute() {},
        append() {},
        replaceChildren() {},
        addEventListener() {},
        textContent: "",
        type: "",
      }
    },
  }
  const windowStub = {
    location: {
      hash: "#section",
      pathname: options.pathname,
      // A link's UTM parameters: the visit's arrival reads them once the session opens.
      search: "?utm_source=newsletter",
    },
    history: {
      state: null,
      replaceState: options.replaceState,
    },
  }
  const consoleStub = { error() {} }
  const execute = new Function(
    "window",
    "document",
    "console",
    "loadSharedMain",
    executableSource
  ) as (
    windowValue: typeof windowStub,
    documentValue: typeof documentStub,
    consoleValue: typeof consoleStub,
    loadSharedMain: SharedShellHarnessOptions["loadSharedMain"]
  ) => Promise<void>

  await execute(windowStub, documentStub, consoleStub, options.loadSharedMain)
}
