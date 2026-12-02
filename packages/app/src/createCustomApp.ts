import { randomBytes } from "node:crypto"
import { existsSync, watch } from "node:fs"
import { access, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  type BuildAppResult,
  type BuildSharedAppDevResult,
  buildApp,
  buildAuthExperience,
  buildSharedAppDev,
  prepareAppHtmlBundleEntry,
  restoreAppStaticUrls,
  SHARED_APP_SHELL_FILE_NAME,
} from "./build"
import {
  type BuiltInRouteManifestEntry,
  generateAppEntry,
  generateAuthExperienceEntry,
  generateRouteManifest,
} from "./codegen"
import { devReloadResponse } from "./dev-reload"
import { readAppFrameOrigins } from "./frame-origins"
import { collectPublicEnv, type DesktopPlatform, renderCustomAppRuntimeScript } from "./runtime"
import { type PageRoute, routePatternKey, scanAppRoutes } from "./scanner"
import { sectionCatalog } from "./sections/catalog"
import { IMMUTABLE_ASSET_PATTERN, SERVICE_WORKER_PATH } from "./service-worker"
import { type CustomAppStylesheet, resolveCustomAppStylesheet } from "./styles"
import { createTailwindCssCompiler, type TailwindCssCompiler } from "./tailwind"

export interface CreateCustomAppOptions {
  rootDir: string
  appDir?: string
  generatedDir?: string
  publicDir?: string
  apiBaseUrl?: string
  authEnabled?: boolean
  /** Home, the agent, object pages and the sections. On unless a test turns them off. */
  builtInPages?: boolean
}

export interface CustomAppDevOptions {
  host?: string
  port?: number
}

export interface CustomAppBuildOptions {
  outdir?: string
}

export interface CustomAuthExperienceBuildOptions {
  outdir?: string
}

export interface CustomAuthExperienceBuildResult {
  readonly outdir: string
}

export interface CustomAppStartOptions {
  host?: string
  port?: number
  outdir?: string
  apiBaseUrl?: string
  authEnabled?: boolean
}

export interface CustomAppStopOptions {
  /**
   * How long in-flight requests may take to finish before remaining connections are closed.
   * Defaults to 5 seconds; `0` closes them at once.
   */
  readonly timeoutMs?: number
}

export interface CustomAppServer {
  host: string
  /** The port it listens on: the one it bound when asked for port 0. */
  port: number
  url: string
  stop(options?: CustomAppStopOptions): Promise<void>
}

export interface CustomAppDevServer extends CustomAppServer {
  /** Whether it reloads the app's sources itself: not while the project has no `app/` folder. */
  watchesSources: boolean
}

export interface CustomAppInstance {
  scanRoutes(): Promise<PageRoute[]>
  prepareAuthExperience(
    options?: CustomAuthExperienceBuildOptions
  ): Promise<CustomAuthExperienceBuildResult | null>
  dev(options?: CustomAppDevOptions): Promise<CustomAppDevServer>
  build(options?: CustomAppBuildOptions): Promise<BuildAppResult>
  start(options?: CustomAppStartOptions): Promise<CustomAppServer>
}

type BunServeRoutes = NonNullable<Parameters<typeof Bun.serve>[0]["routes"]>
type BunServeRoute = BunServeRoutes[string]
const packageRoot = resolve(import.meta.dir, "..")
// The shell parts a layout imports from `@sixb/app` style themselves with the same Tailwind build.
const shellSourcePath = join(packageRoot, "src", "shell")
const builtInPageModule = "@sixb/app/pages"
const builtInPageSourcePath = join(packageRoot, "src", "pages")
// Styles built-in pages need beyond utilities: the pipeline canvas.
const builtInPageStylesheetPath = join(packageRoot, "src", "pages", "canvas.css")
// The agent's styles beyond utilities, and the `@source` for its components.
const agentStylesheetPath = join(packageRoot, "src", "agent", "agent.css")
// The artifact viewer's: the document page and the `@source` for its components.
const artifactsStylesheetPath = join(packageRoot, "src", "artifacts", "artifacts.css")
// Phone navigation: screen motion and pull to refresh.
const phoneStylesheetPath = join(packageRoot, "src", "shell", "phone", "phone.css")
const customAppManifestRoute = "/app.webmanifest"
const internalAppShellRoute = "/__sixb/generated/app-shell"
// Files the built-in pages show, such as connector logos, served from the package itself so they
// need no build step of the project's.
const frameworkAssetsRoute = "/__sixb/assets"
const frameworkAssetsDir = join(packageRoot, "assets")
const internalSharedAppShellRoute = "/__sixb/generated/shared-app-shell"
// The desktop app's releases, from the folder `SIXB_DESKTOP_DIR` names: what people download, and
// what installed apps update themselves from. `sixb desktop release` publishes them there.
const desktopReleasesRoute = "/__sixb/desktop"
const DESKTOP_FEED_PATTERN = /^\/__sixb\/desktop\/[a-z0-9]+\/releases\.json$/

export async function createCustomApp(options: CreateCustomAppOptions): Promise<CustomAppInstance> {
  const rootDir = resolve(options.rootDir)
  const appDir = options.appDir ? resolve(rootDir, options.appDir) : resolve(rootDir, "app")
  const generatedDir = resolve(rootDir, options.generatedDir ?? join(".sixb", "generated"))
  const publicDir = options.publicDir
    ? resolve(rootDir, options.publicDir)
    : resolve(appDir, "public")
  const apiBaseUrl = options.apiBaseUrl
  const authEnabled = options.authEnabled ?? true
  const builtInPagesEnabled = options.builtInPages ?? true

  async function scanRoutes(): Promise<PageRoute[]> {
    return [...(await scanAppRoutes(appDir)).pages]
  }

  // With the built-in pages on, every project is an app, even without an `app/` folder: they fill
  // its routes, Home included.
  function servesApp(routes: readonly PageRoute[]): boolean {
    return routes.length > 0 || builtInPagesEnabled
  }

  let tailwindCompiler: TailwindCssCompiler | null = null
  let tailwindCompilerKey: string | null = null
  let authTailwindCompiler: TailwindCssCompiler | null = null
  let frameworkCssCompiler: TailwindCssCompiler | null = null

  // `app/globals.css` is source. When it uses Tailwind, compile it to
  // `.sixb/generated/app.css` and bundle that; plain CSS bundles as-is. This
  // runs in both dev and build, so `sixb build` alone always produces fresh CSS.
  async function prepareStylesheet(stylesheet?: CustomAppStylesheet): Promise<CustomAppStylesheet> {
    stylesheet ??= await resolveCustomAppStylesheet({ appDir, generatedDir, rootDir })
    if (stylesheet.kind !== "tailwind") {
      return stylesheet
    }

    await compileAppTailwindStylesheet(stylesheet.sourcePath, stylesheet.outputPath)
    return stylesheet
  }

  async function compileAppTailwindStylesheet(
    inputPath: string,
    outputPath: string
  ): Promise<void> {
    const key = `${inputPath}\0${outputPath}`
    if (tailwindCompilerKey !== key) {
      await tailwindCompiler?.stop()
      tailwindCompiler = createTailwindCssCompiler({
        inputPath,
        outputPath,
        // Scope Tailwind's automatic source detection to app/ so it never walks
        // vendor/ or unrelated trees; resolve the CLI from the project's deps.
        cwd: appDir,
        resolveFrom: rootDir,
        label: "[SixbCustomApp]",
      })
      tailwindCompilerKey = key
    }

    const compiler = tailwindCompiler
    if (!compiler) {
      throw new Error("[SixbCustomApp] Tailwind CSS compiler was not initialized")
    }

    await compiler.compile()
  }

  async function prepareCombinedStylesheet(
    stylesheet: Extract<CustomAppStylesheet, { kind: "tailwind" }>
  ): Promise<string> {
    const inputPath = join(generatedDir, "app.input.css")
    const uiGlobalsPath = Bun.resolveSync("@sixb/ui/globals.css", packageRoot)
    await writeFileIfChanged(
      inputPath,
      [
        `@import ${JSON.stringify(uiGlobalsPath)};`,
        `@source ${JSON.stringify(shellSourcePath)};`,
        `@source ${JSON.stringify(builtInPageSourcePath)};`,
        `@import ${JSON.stringify(builtInPageStylesheetPath)};`,
        `@import ${JSON.stringify(stylesheet.sourcePath)};`,
        `@import ${JSON.stringify(agentStylesheetPath)};`,
        `@import ${JSON.stringify(artifactsStylesheetPath)};`,
        `@import ${JSON.stringify(phoneStylesheetPath)};`,
        "",
      ].join("\n")
    )

    await compileAppTailwindStylesheet(inputPath, stylesheet.outputPath)
    return stylesheet.outputPath
  }

  async function prepareStylesheets(builtInRoutes: readonly BuiltInRouteManifestEntry[]): Promise<{
    stylesheetPath: string | null
    frameworkStylesheetPaths: readonly string[]
  }> {
    const stylesheet = await resolveCustomAppStylesheet({ appDir, generatedDir, rootDir })

    if (stylesheet.kind === "tailwind" && builtInRoutes.length > 0) {
      return {
        stylesheetPath: await prepareCombinedStylesheet(stylesheet),
        frameworkStylesheetPaths: [],
      }
    }

    const preparedStylesheet = await prepareStylesheet(stylesheet)
    const frameworkStylesheetPath = await prepareFrameworkStylesheet(builtInRoutes)

    return {
      frameworkStylesheetPaths: frameworkStylesheetPath ? [frameworkStylesheetPath] : [],
      stylesheetPath:
        preparedStylesheet.kind === "none"
          ? null
          : preparedStylesheet.kind === "static"
            ? preparedStylesheet.path
            : preparedStylesheet.outputPath,
    }
  }

  async function prepareFrameworkStylesheet(
    builtInRoutes: readonly BuiltInRouteManifestEntry[]
  ): Promise<string | null> {
    if (builtInRoutes.length === 0) {
      return null
    }

    const inputPath = join(generatedDir, "framework.input.css")
    const outputPath = join(generatedDir, "framework.css")
    const uiGlobalsPath = Bun.resolveSync("@sixb/ui/globals.css", packageRoot)
    await writeFileIfChanged(
      inputPath,
      [
        `@import ${JSON.stringify(uiGlobalsPath)};`,
        `@source ${JSON.stringify(shellSourcePath)};`,
        `@source ${JSON.stringify(builtInPageSourcePath)};`,
        `@import ${JSON.stringify(builtInPageStylesheetPath)};`,
        `@import ${JSON.stringify(agentStylesheetPath)};`,
        `@import ${JSON.stringify(artifactsStylesheetPath)};`,
        `@import ${JSON.stringify(phoneStylesheetPath)};`,
        "",
      ].join("\n")
    )

    frameworkCssCompiler ??= createTailwindCssCompiler({
      inputPath,
      outputPath,
      cwd: packageRoot,
      resolveFrom: packageRoot,
      label: "[SixbCustomApp]",
    })
    await frameworkCssCompiler.compile()
    return outputPath
  }

  async function prepareGeneratedApp(): Promise<{
    htmlPath: string
    mainPath: string
    manifestPath: string
    runtimePath: string
    sharedHtmlPath: string
    sharedMainPath: string
    routes: PageRoute[]
  }> {
    assertAppPackagesInstalled(rootDir)
    const discovery = await scanAppRoutes(appDir)
    const routes = [...discovery.pages]
    if (!servesApp(routes)) {
      throw new Error(`[SixbCustomApp] No app routes found in ${appDir}`)
    }

    const builtInRoutes = builtInPagesEnabled ? builtInRoutesFor(routes) : []
    const stylesheets = await prepareStylesheets(builtInRoutes)
    await generateRouteManifest(routes, generatedDir, {
      builtInRoutes,
      layouts: discovery.layouts,
    })
    const entry = await generateAppEntry(rootDir, generatedDir, {
      apiBaseUrl,
      authEnabled,
      appDir,
      publicDir,
      frameworkStylesheetPaths: stylesheets.frameworkStylesheetPaths,
      stylesheetPath: stylesheets.stylesheetPath,
      sections: builtInPagesEnabled,
      projectPages: routes.length > 0,
    })
    return { ...entry, routes }
  }

  async function prepareAuthExperience(
    authOptions: CustomAuthExperienceBuildOptions = {}
  ): Promise<CustomAuthExperienceBuildResult | null> {
    const outdir = authOptions.outdir
      ? resolve(rootDir, authOptions.outdir)
      : join(generatedDir, "auth")
    if (!(await pathExists(join(appDir, "auth.tsx")))) {
      await rm(outdir, { recursive: true, force: true })
      return null
    }

    const stylesheet = await resolveCustomAppStylesheet({ appDir, generatedDir, rootDir })
    let stylesheetPath: string | null
    if (stylesheet.kind === "none") {
      stylesheetPath = null
    } else if (stylesheet.kind === "static") {
      stylesheetPath = stylesheet.path
    } else {
      const outputPath = join(generatedDir, "auth.css")
      authTailwindCompiler ??= createTailwindCssCompiler({
        inputPath: stylesheet.sourcePath,
        outputPath,
        cwd: appDir,
        resolveFrom: rootDir,
        label: "[SixbCustomApp]",
      })
      await authTailwindCompiler.compile()
      stylesheetPath = outputPath
    }

    const entry = await generateAuthExperienceEntry(rootDir, generatedDir, {
      appDir,
      publicDir,
      stylesheetPath,
    })
    if (!entry) {
      return null
    }

    const result = await buildAuthExperience({
      entryPath: entry.htmlPath,
      scriptEntryPath: entry.mainPath,
      outdir,
    })
    if (!result.success) {
      throw new Error(
        `[SixbCustomApp] Failed to build the auth experience: ${(result.logs ?? []).join("\n")}`
      )
    }
    return { outdir: result.outdir }
  }

  return {
    async scanRoutes() {
      return await scanRoutes()
    },

    async prepareAuthExperience(options) {
      return await prepareAuthExperience(options)
    },

    async dev(devOptions: CustomAppDevOptions = {}) {
      const publicEnv = collectPublicEnv()
      const frameOrigins = readAppFrameOrigins(process.env)
      const desktopDir = readDesktopDir(process.env)
      const withRuntime = (html: string) =>
        injectRuntimeConfig(html, {
          apiBaseUrl,
          authEnabled,
          publicEnv,
          desktopPlatforms: desktopReleasePlatforms(desktopDir),
        })
      const host = devOptions.host ?? "0.0.0.0"
      const port = devOptions.port ?? 3000
      const { htmlPath, manifestPath, sharedHtmlPath, sharedMainPath } = await prepareGeneratedApp()
      await prepareAuthExperience()
      let htmlImportVersion = 0
      let htmlBundle = await importHtmlBundle(htmlPath, htmlImportVersion)
      const sharedDevRoot = join(generatedDir, "shared-dev")
      await rm(sharedDevRoot, { recursive: true, force: true })
      let sharedBuildVersion = 0
      let sharedSourceVersion = 0
      let sharedBuiltSourceVersion = -1
      let sharedBuild: BuildSharedAppDevResult | null = null
      let sharedBuildPromise: Promise<BuildSharedAppDevResult> | null = null
      let sharedAssetRoutes: BunServeRoutes = {}
      let stopping = false
      const privateAppShellRoute = `${internalAppShellRoute}-${randomBytes(18).toString("base64url")}`
      const publicRoutes = (await pathExists(publicDir)) ? await createPublicRoutes(publicDir) : {}
      let internalOrigin = ""
      let server: ReturnType<typeof Bun.serve> | null = null
      const serveOptions = (bundle: Bun.HTMLBundle) =>
        ({
          port,
          hostname: host,
          development: true,
          routes: {
            ...publicRoutes,
            ...sharedAssetRoutes,
            ...reservedSixbRoutes(),
            "/__sixb/dev-reload.js": getHeadRoute(devReloadResponse),
            [`${frameworkAssetsRoute}/*`]: getHeadRoute((request) =>
              frameworkAssetResponse(request, new URL(request.url).pathname)
            ),
            [`${desktopReleasesRoute}/*`]: getHeadRoute((request) =>
              desktopReleaseResponse(request, new URL(request.url).pathname, desktopDir)
            ),
            [customAppManifestRoute]: manifestRoute(manifestPath),
            [privateAppShellRoute]: htmlBundleRoute(bundle),
            ...sharedAppDevRoutes(
              async () =>
                injectRuntimeConfig((await ensureSharedBuild()).html, {
                  apiBaseUrl,
                  authEnabled: false,
                  publicEnv,
                }),
              apiBaseUrl,
              frameOrigins
            ),
            "/": spaHtmlRoute(() => internalOrigin, {
              shellRoute: privateAppShellRoute,
              transformHtml: withRuntime,
              apiBaseUrl,
              frameOrigins,
            }),
            "/*": spaHtmlRoute(() => internalOrigin, {
              shellRoute: privateAppShellRoute,
              transformHtml: withRuntime,
              apiBaseUrl,
              frameOrigins,
            }),
          },
        }) as Parameters<typeof Bun.serve>[0]

      // Bun 1.3's programmatic bundler shares native state with HTMLBundle imports. Starting a
      // second browser build for every ordinary dev server can corrupt later builds in the same
      // process (EISDIR/Unseekable reads). A shared page is uncommon, so build it only on its first
      // request and deduplicate concurrent GET/HEAD requests. Watch rebuilds invalidate this cache;
      // the next shared request gets the new graph while old hashed assets remain reachable.
      async function ensureSharedBuild(): Promise<BuildSharedAppDevResult> {
        if (stopping) {
          throw new Error("[SixbCustomApp] Shared development build requested while stopping.")
        }
        if (sharedBuild && sharedBuiltSourceVersion === sharedSourceVersion) {
          return sharedBuild
        }
        if (sharedBuildPromise) {
          await sharedBuildPromise
          return await ensureSharedBuild()
        }

        const sourceVersion = sharedSourceVersion
        const outdir = join(sharedDevRoot, String(sharedBuildVersion++))
        const build = buildSharedAppDev({
          entryPath: sharedHtmlPath,
          outdir,
          scriptEntryPath: sharedMainPath,
        })
          .then((result) => {
            sharedAssetRoutes = {
              ...sharedAssetRoutes,
              ...createGeneratedAssetRoutes(outdir, result.assetPaths),
            }
            sharedBuild = result
            sharedBuiltSourceVersion = sourceVersion
            server?.reload(serveOptions(htmlBundle))
            return result
          })
          .finally(() => {
            sharedBuildPromise = null
          })
        sharedBuildPromise = build
        const result = await build
        if (!stopping && sourceVersion !== sharedSourceVersion) {
          return await ensureSharedBuild()
        }
        return result
      }

      server = Bun.serve(serveOptions(htmlBundle))
      const boundPort = server.port ?? port
      internalOrigin = devServerInternalOrigin(host, boundPort)

      // .ts/.tsx edits can change Tailwind's scanned classes and .css edits
      // change the stylesheet source, so both regenerate the entry and
      // recompile CSS. Debounced so a burst of saves builds once.
      let rebuildTimer: ReturnType<typeof setTimeout> | null = null
      let rebuildChain: Promise<void> = Promise.resolve()
      const enqueueRebuild = () => {
        rebuildChain = rebuildChain
          .then(async () => {
            const { htmlPath: nextHtmlPath } = await prepareGeneratedApp()
            await prepareAuthExperience()
            htmlImportVersion++
            htmlBundle = await importHtmlBundle(nextHtmlPath, htmlImportVersion)
            // prepareGeneratedApp refreshed the stable shared entry paths; invalidate the lazy
            // browser graph only after the normal HTML bundle also rebuilt successfully.
            sharedSourceVersion++
            server?.reload(serveOptions(htmlBundle))
          })
          .catch((error) => {
            // Keep serving the last good build, but tell the user why styles
            // or routes are stale instead of failing silently.
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[SixbCustomApp] Rebuild failed: ${message}`)
          })
      }
      // A project without an `app/` folder serves the built-in pages alone. Nothing here can
      // watch a folder that does not exist yet, so `sixb dev` restarts when one is created.
      const watcher = (await pathExists(appDir))
        ? watch(appDir, { recursive: true }, (_eventType, filename) => {
            if (!filename) return
            if (!/\.(ts|tsx|css)$/.test(String(filename))) return

            if (rebuildTimer) {
              clearTimeout(rebuildTimer)
            }
            rebuildTimer = setTimeout(() => {
              rebuildTimer = null
              enqueueRebuild()
            }, 80)
          })
        : null

      // An FSWatcher emits `error` as an event, and an unhandled one takes the whole dev process
      // down — the `.catch()` above only covers a failed rebuild. Losing file watching should cost
      // hot reload, not the server: keep serving the last good build and say so.
      watcher?.on("error", (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.error(
          `[SixbCustomApp] Stopped watching ${appDir}: ${message}. ` +
            "Serving the last build; restart to resume hot reload."
        )
      })

      const displayHost = host === "0.0.0.0" ? "localhost" : host

      return {
        host,
        port: boundPort,
        url: `http://${displayHost}:${boundPort}`,
        watchesSources: watcher !== null,
        async stop() {
          stopping = true
          if (rebuildTimer) {
            clearTimeout(rebuildTimer)
            rebuildTimer = null
          }
          watcher?.close()
          await rebuildChain
          await tailwindCompiler?.stop()
          await authTailwindCompiler?.stop()
          await frameworkCssCompiler?.stop()
          const activeServer = server
          server = null
          activeServer?.stop(true)
          await sharedBuildPromise?.catch(() => {})
          await rm(sharedDevRoot, { recursive: true, force: true })
        },
      }
    },

    async build(buildOptions: CustomAppBuildOptions = {}) {
      const outdir = resolve(rootDir, buildOptions.outdir ?? join(".sixb", "dist", "app"))
      const { htmlPath, mainPath, manifestPath, sharedHtmlPath, sharedMainPath } =
        await prepareGeneratedApp()
      const result = await buildApp({
        entryPath: htmlPath,
        scriptEntryPath: mainPath,
        sharedEntryPath: sharedHtmlPath,
        sharedScriptEntryPath: sharedMainPath,
        manifestPath,
        outdir,
      })

      if (result.success) {
        await prepareAuthExperience({ outdir: join(outdir, "auth") })
      }

      if (result.success && (await pathExists(publicDir))) {
        await cp(publicDir, outdir, {
          recursive: true,
          force: true,
          filter: (source) => {
            const resolvedSource = resolve(source)
            return (
              resolvedSource !== join(publicDir, "app.webmanifest") &&
              resolvedSource !== join(publicDir, SHARED_APP_SHELL_FILE_NAME) &&
              resolvedSource !== join(publicDir, "auth")
            )
          },
        })
      }

      return result
    },

    async start(startOptions: CustomAppStartOptions = {}) {
      const publicEnv = collectPublicEnv()
      const frameOrigins = readAppFrameOrigins(process.env)
      const desktopDir = readDesktopDir(process.env)
      const host = startOptions.host ?? "0.0.0.0"
      const port = startOptions.port ?? 3000
      const outdir = resolve(rootDir, startOptions.outdir ?? join(".sixb", "dist", "app"))
      const indexPath = join(outdir, "index.html")
      const sharedIndexPath = join(outdir, SHARED_APP_SHELL_FILE_NAME)

      if (!(await pathExists(indexPath))) {
        throw new Error(`[SixbCustomApp] No built app found in ${outdir}`)
      }
      if (!(await pathExists(sharedIndexPath))) {
        throw new Error(
          `[SixbCustomApp] Built app in ${outdir} is missing ${SHARED_APP_SHELL_FILE_NAME}; rebuild required.`
        )
      }

      const builtIndexHtml = await Bun.file(indexPath).text()
      const renderIndexHtml = (desktopPlatforms: readonly DesktopPlatform[]) =>
        injectRuntimeConfig(builtIndexHtml, {
          apiBaseUrl: startOptions.apiBaseUrl ?? apiBaseUrl,
          authEnabled: startOptions.authEnabled ?? authEnabled,
          publicEnv,
          desktopPlatforms,
        })
      const indexHtml = renderIndexHtml([])
      const indexHtmlWithDesktop = renderIndexHtml(["darwin"])
      // Asked for each page, so a release shows up the moment it's published.
      const indexResponse = (request: Request) =>
        htmlResponse(
          request,
          desktopReleasePlatforms(desktopDir).length > 0 ? indexHtmlWithDesktop : indexHtml,
          runtimeApiBaseUrl,
          frameOrigins
        )
      const sharedIndexHtml = injectRuntimeConfig(await Bun.file(sharedIndexPath).text(), {
        apiBaseUrl: startOptions.apiBaseUrl ?? apiBaseUrl,
        authEnabled: false,
        publicEnv,
      })
      const runtimeApiBaseUrl = startOptions.apiBaseUrl ?? apiBaseUrl
      const server = Bun.serve({
        port,
        hostname: host,
        development: false,
        async fetch(req) {
          const url = new URL(req.url)
          if (isReservedSixbRoute(url.pathname)) {
            return notFoundResponse()
          }

          if (isFrameworkPrivateRoute(url.pathname)) {
            return notFoundResponse()
          }

          if (req.method !== "GET" && req.method !== "HEAD") {
            return notFoundResponse()
          }

          if (url.pathname.startsWith(`${frameworkAssetsRoute}/`)) {
            return frameworkAssetResponse(req, url.pathname)
          }

          if (url.pathname.startsWith(`${desktopReleasesRoute}/`)) {
            return desktopReleaseResponse(req, url.pathname, desktopDir)
          }

          if (isSharedAppRoute(url.pathname)) {
            if (isAssetRequest(url.pathname)) {
              return notFoundResponse()
            }
            return sharedHtmlResponse(req, sharedIndexHtml, runtimeApiBaseUrl, frameOrigins)
          }

          if (isSharedNamespace(url.pathname)) {
            return notFoundResponse()
          }

          if (url.pathname === "/" || url.pathname === "") {
            return indexResponse(req)
          }

          const resolvedPath = resolveStaticPath(outdir, url.pathname)
          if (!resolvedPath) {
            return notFoundResponse()
          }

          const directFile = Bun.file(resolvedPath)
          if (await directFile.exists()) {
            if (resolvedPath === indexPath) {
              return indexResponse(req)
            }
            return staticFileResponse(req, resolvedPath, staticAssetHeaders(url.pathname))
          }

          if (isAssetRequest(url.pathname)) {
            return notFoundResponse()
          }

          const htmlFile = Bun.file(`${resolvedPath}.html`)
          if (await htmlFile.exists()) {
            if (`${resolvedPath}.html` === indexPath) {
              return indexResponse(req)
            }
            return fileResponse(req, htmlFile)
          }

          const nestedIndexFile = Bun.file(join(resolvedPath, "index.html"))
          if (await nestedIndexFile.exists()) {
            return fileResponse(req, nestedIndexFile)
          }

          return indexResponse(req)
        },
      })

      const displayHost = host === "0.0.0.0" ? "localhost" : host
      const boundPort = server.port ?? port

      return {
        host,
        port: boundPort,
        url: `http://${displayHost}:${boundPort}`,
        async stop(stopOptions: CustomAppStopOptions = {}) {
          await stopBunAppServer(server, stopOptions.timeoutMs)
        },
      }
    },
  }
}

const DEFAULT_APP_STOP_TIMEOUT_MS = 5_000

async function stopBunAppServer(
  server: ReturnType<typeof Bun.serve>,
  timeoutMs: number = DEFAULT_APP_STOP_TIMEOUT_MS
): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("[SixbCustomApp] Stop timeout must be a non-negative finite number.")
  }
  if (timeoutMs <= 0) {
    await server.stop(true)
    return
  }

  const draining = server.stop(false)
  const deadline = Date.now() + timeoutMs
  let settled = false
  void draining.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )

  while (!settled && (server.pendingRequests > 0 || server.pendingWebSockets > 0)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        draining,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(remaining, 25))
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  await server.stop(true)
  await draining
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

// The generated app imports these from the project, so the page code and the framework share one
// copy of React. `@sixb/app` only names them as peers.
const appPeerPackages = ["react", "react-dom", "react-router-dom", "@tanstack/react-query"] as const

// Looks for `node_modules` as the bundler does. `Bun.resolveSync` would also find Bun's global
// install cache, which the bundler never reads.
function assertAppPackagesInstalled(rootDir: string): void {
  const missing = appPeerPackages.filter((name) => {
    for (let dir = rootDir; ; dir = dirname(dir)) {
      if (existsSync(join(dir, "node_modules", name, "package.json"))) return false
      if (dirname(dir) === dir) return true
    }
  })
  if (missing.length > 0) throw new AppPackagesMissingError(missing)
}

/** The project lacks packages the app is bundled from. `sixb dev` keeps the API running. */
export class AppPackagesMissingError extends Error {
  readonly name = "AppPackagesMissingError"

  constructor(readonly missing: readonly string[]) {
    super(
      `[SixbCustomApp] The app needs ${missing.join(", ")} in this project. Install them with: ` +
        `bun add ${missing.join(" ")}`
    )
  }
}

function builtInRoutesFor(routes: readonly PageRoute[]): BuiltInRouteManifestEntry[] {
  const projectRoutePatterns = new Set(routes.map((route) => routePatternKey(route.path)))
  const builtInRoutes: BuiltInRouteManifestEntry[] = [
    { path: "/threads", moduleSpecifier: builtInPageModule, exportName: "ThreadsPage" },
    {
      path: "/threads/:threadId",
      moduleSpecifier: builtInPageModule,
      exportName: "ThreadPage",
    },
    {
      path: "/agents/:threadId",
      moduleSpecifier: builtInPageModule,
      exportName: "AgentThreadRedirect",
      // It only sends the reader on; the conversation it opens records the view.
      recordsActivity: false,
    },
    // Home starts threads that continue under /threads, so it ships with them.
    { path: "/", moduleSpecifier: builtInPageModule, exportName: "HomePage" },
    // Every object has a page, outside any section: grants decide who reads it.
    {
      path: "/objects/:objectTypeId/:primaryId",
      moduleSpecifier: builtInPageModule,
      exportName: "ObjectPage",
    },
    // So does every artifact: its owner reads it wherever a link to it leads, and finds it among
    // the rest in the gallery.
    { path: "/artifacts", moduleSpecifier: builtInPageModule, exportName: "ArtifactsPage" },
    {
      path: "/artifacts/:artifactId",
      moduleSpecifier: builtInPageModule,
      exportName: "ArtifactPage",
    },
    // The sections are developer tooling: opening one is not using the app.
    ...sectionCatalog.flatMap((section) => [
      {
        path: section.path,
        moduleSpecifier: builtInPageModule,
        exportName: section.indexExportName,
        recordsActivity: false,
      },
      ...section.pages.flatMap((page) => [
        {
          path: page.path,
          moduleSpecifier: builtInPageModule,
          exportName: page.exportName,
          recordsActivity: false,
        },
        ...(page.details ?? []).map((detail) => ({
          path: detail.path,
          moduleSpecifier: builtInPageModule,
          exportName: detail.exportName,
          recordsActivity: false,
        })),
      ]),
    ]),
  ]

  return builtInRoutes.filter((route) => !projectRoutePatterns.has(routePatternKey(route.path)))
}

async function writeFileIfChanged(path: string, content: string): Promise<void> {
  try {
    if ((await readFile(path, "utf-8")) === content) {
      return
    }
  } catch (error) {
    if (!isFileNotFoundError(error)) {
      throw error
    }
  }

  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content, "utf-8")
}

function isFileNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: unknown }).code === "ENOENT"
  )
}

async function frameworkAssetResponse(request: Request, pathname: string): Promise<Response> {
  const resolvedPath = resolveStaticPath(
    frameworkAssetsDir,
    pathname.slice(frameworkAssetsRoute.length)
  )
  if (!resolvedPath || !(await Bun.file(resolvedPath).exists())) return notFoundResponse()
  // A release replaces the package, and with it every asset, so a day of caching is safe.
  return staticFileResponse(request, resolvedPath, { "cache-control": "public, max-age=86400" })
}

/** The folder of desktop releases this app serves, if it serves any. */
function readDesktopDir(env: NodeJS.ProcessEnv): string | undefined {
  const dir = env.SIXB_DESKTOP_DIR?.trim()
  return dir ? resolve(dir) : undefined
}

/** The systems the folder holds a release for, which the page offers without asking. */
function desktopReleasePlatforms(desktopDir: string | undefined): readonly DesktopPlatform[] {
  return desktopDir && existsSync(join(desktopDir, "darwin", "install.dmg")) ? ["darwin"] : []
}

async function desktopReleaseResponse(
  request: Request,
  pathname: string,
  desktopDir: string | undefined
): Promise<Response> {
  if (!desktopDir) return notFoundResponse()
  const resolvedPath = resolveStaticPath(desktopDir, pathname.slice(desktopReleasesRoute.length))
  const file = resolvedPath ? await stat(resolvedPath).catch(() => null) : null
  if (!resolvedPath || !file?.isFile()) {
    // Not a 404, which an app that serves no releases at all answers: this one has none yet.
    return DESKTOP_FEED_PATTERN.test(pathname)
      ? new Response(null, { status: 204, headers: { "cache-control": "no-cache" } })
      : notFoundResponse()
  }

  // Each release reuses the names of the last, so this tells them apart: a cached copy is checked
  // again before use, and a download cut off before a new release starts over instead of joining
  // the two.
  const etag = `"${file.size.toString(16)}-${Math.trunc(file.mtimeMs).toString(16)}"`
  const known = request.headers.get("if-none-match")?.split(",") ?? []
  if (known.some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
    return new Response(null, { status: 304, headers: { "cache-control": "no-cache", etag } })
  }
  return staticFileResponse(request, resolvedPath, {
    "cache-control": "no-cache",
    etag,
    // Without a file name, which Bun would otherwise add and browsers would prefer: the web app's
    // link names the download after the app.
    "content-disposition": "attachment",
  })
}

async function createPublicRoutes(publicDir: string): Promise<BunServeRoutes> {
  const files = new Bun.Glob("**/*").scan({
    cwd: publicDir,
    absolute: true,
    onlyFiles: true,
  })
  const routes: BunServeRoutes = {}

  for await (const filePath of files) {
    const routePath = `/${filePath
      .slice(publicDir.length + 1)
      .split("\\")
      .join("/")}`
    if (
      isReservedSixbRoute(routePath) ||
      isSharedNamespace(routePath) ||
      isFrameworkPrivateRoute(routePath) ||
      routePath === customAppManifestRoute
    ) {
      continue
    }
    routes[routePath] = getHeadRoute((request) => filePathResponse(request, filePath))
  }

  return routes
}

function createGeneratedAssetRoutes(
  outputRoot: string,
  assetPaths: readonly string[]
): BunServeRoutes {
  const routes: BunServeRoutes = {}
  for (const assetPath of assetPaths) {
    const relativePath = relative(outputRoot, assetPath)
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      throw new Error(`[SixbCustomApp] Shared development asset escaped its output directory.`)
    }
    const routePath = `/${relativePath.split("\\").join("/")}`
    routes[routePath] = getHeadRoute((request) =>
      fileResponse(request, Bun.file(assetPath), { "cache-control": "no-store" })
    )
  }
  return routes
}

function reservedSixbRoutes(): BunServeRoutes {
  const handler = () => notFoundResponse()
  return {
    [internalAppShellRoute]: allMethodsRoute(handler),
    [`${internalAppShellRoute}/*`]: allMethodsRoute(handler),
    [internalSharedAppShellRoute]: allMethodsRoute(handler),
    [`${internalSharedAppShellRoute}/*`]: allMethodsRoute(handler),
    [`/${SHARED_APP_SHELL_FILE_NAME}`]: allMethodsRoute(handler),
    "/api": allMethodsRoute(handler),
    "/api/*": allMethodsRoute(handler),
    "/auth": allMethodsRoute(handler),
    "/auth/*": allMethodsRoute(handler),
    "/ws": allMethodsRoute(handler),
    "/ws/*": allMethodsRoute(handler),
    "/docs": allMethodsRoute(handler),
    "/docs/*": allMethodsRoute(handler),
  }
}

function sharedAppDevRoutes(
  html: () => string | Promise<string>,
  apiBaseUrl: string | undefined,
  frameOrigins: readonly string[]
): BunServeRoutes {
  const reject = () => notFoundResponse()
  const guardedHandler = async (request: Request) => {
    const pathname = new URL(request.url).pathname
    if (!isSharedAppRoute(pathname) || isAssetRequest(pathname)) {
      return notFoundResponse()
    }
    return sharedHtmlResponse(request, await html(), apiBaseUrl, frameOrigins)
  }

  return {
    "/shared": allMethodsRoute(reject),
    "/shared/*": {
      GET: guardedHandler,
      HEAD: guardedHandler,
      POST: reject,
      PUT: reject,
      PATCH: reject,
      DELETE: reject,
      OPTIONS: reject,
    } as unknown as BunServeRoute,
  }
}

function isSharedAppRoute(pathname: string): boolean {
  return /^\/shared\/[^/]+(?:\/.*)?$/.test(pathname)
}

function isSharedNamespace(pathname: string): boolean {
  const decoded = decodeRoutePathname(pathname)
  return decoded === "/shared" || decoded?.startsWith("/shared/") === true
}

function isFrameworkPrivateRoute(pathname: string): boolean {
  const decoded = decodeRoutePathname(pathname)?.toLowerCase()
  if (!decoded) return false
  const sharedShellRoute = `/${SHARED_APP_SHELL_FILE_NAME}`
  return (
    decoded === sharedShellRoute ||
    decoded.startsWith(`${sharedShellRoute}/`) ||
    decoded === internalAppShellRoute ||
    decoded.startsWith(`${internalAppShellRoute}/`) ||
    decoded === internalSharedAppShellRoute ||
    decoded.startsWith(`${internalSharedAppShellRoute}/`)
  )
}

function decodeRoutePathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname).replaceAll("\\", "/")
  } catch {
    return null
  }
}

function isReservedSixbRoute(pathname: string): boolean {
  const decoded = decodeRoutePathname(pathname)
  if (!decoded) return false
  return (
    decoded === "/api" ||
    decoded.startsWith("/api/") ||
    decoded === "/auth" ||
    decoded.startsWith("/auth/") ||
    decoded === "/ws" ||
    decoded.startsWith("/ws/") ||
    decoded === "/docs" ||
    decoded.startsWith("/docs/")
  )
}

// Static-asset extensions whose absence should 404 rather than fall back to the
// SPA shell — otherwise the browser would receive HTML for a missing
// script/style/image and fail with a confusing content-type error.
const ASSET_EXTENSIONS = new Set([
  "js",
  "mjs",
  "cjs",
  "css",
  "map",
  "json",
  "wasm",
  "ico",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "avif",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp4",
  "webm",
  "ogg",
  "mp3",
  "wav",
  "txt",
  "xml",
  "webmanifest",
  "pdf",
])

function isAssetRequest(pathname: string): boolean {
  // Decode first: client routes can carry percent-encoded slashes (`%2F`) inside a
  // single path segment (e.g. an object id), so the raw pathname's "last segment"
  // is unreliable. Falling back to the SPA shell for these is the whole point.
  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    // Keep the raw pathname when it isn't valid percent-encoding.
  }
  const lastSegment = decoded.split(/[\\/]+/).pop() ?? ""
  const dot = lastSegment.lastIndexOf(".")
  // No extension, a leading-dot file, or a trailing dot → not an asset request.
  if (dot <= 0 || dot === lastSegment.length - 1) return false
  return ASSET_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase())
}

function resolveStaticPath(appRoot: string, pathname: string): string | null {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return null
  }

  if (decodedPath.includes("\0")) return null
  const segments = decodedPath.split(/[\\/]+/)
  if (segments.includes("..")) return null

  const normalizedPath = normalize(decodedPath).replace(/^[\\/]+/, "")
  const resolvedPath = resolve(appRoot, normalizedPath)
  const rel = relative(appRoot, resolvedPath)

  if (rel.startsWith("..") || isAbsolute(rel)) return null
  return resolvedPath
}

function injectRuntimeConfig(
  html: string,
  config: {
    readonly apiBaseUrl?: string
    readonly authEnabled: boolean
    readonly publicEnv: Record<string, string>
    readonly desktopPlatforms?: readonly DesktopPlatform[]
  }
): string {
  const existingRuntimeScript = /<script>window\.__SIXB_RUNTIME__ = (.*?);<\/script>/
  const existingConfig = html.match(existingRuntimeScript)?.[1]
  const script = renderCustomAppRuntimeScript({
    auth: { enabled: config.authEnabled },
    ...(existingConfig ? JSON.parse(existingConfig) : {}),
    ...(config.apiBaseUrl
      ? {
          api: { baseUrl: config.apiBaseUrl },
          auth: { enabled: config.authEnabled },
        }
      : {}),
    publicEnv: config.publicEnv,
    ...(config.desktopPlatforms?.length ? { desktop: { platforms: config.desktopPlatforms } } : {}),
  })
  if (existingRuntimeScript.test(html)) {
    return html.replace(existingRuntimeScript, () => script)
  }

  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (head) => `${head}\n  ${script}`)
  }

  return `${script}\n${html}`
}

function htmlResponse(
  request: Request,
  html: string,
  apiBaseUrl: string | undefined,
  frameOrigins: readonly string[]
): Response {
  return new Response(request.method === "HEAD" ? null : html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": appContentSecurityPolicy(request, apiBaseUrl, frameOrigins),
    },
  })
}

/**
 * The policy of the app's own page: it frames what the API serves, its artifacts' frames, and the
 * sites `SIXB_APP_FRAME_ORIGINS` lists. A page in an artifact frame reads its queries' rows as the
 * reader; its frame opens no window, and the frame's policy keeps what it loads to its files and a
 * few CDNs. This keeps the frame's navigations on those origins too, so a page's code cannot send
 * what it reads to any other site in an address.
 *
 * It is the only directive: what a project's own pages load is theirs, but a frame they embed from
 * a site the list leaves out is refused too.
 */
function appContentSecurityPolicy(
  request: Request,
  apiBaseUrl: string | undefined,
  frameOrigins: readonly string[]
): string {
  return `frame-src ${frameSources(request, apiBaseUrl, frameOrigins)}`
}

/**
 * Where the page's frames may come from: the API's origin, `'self'` when it is the page's own, then
 * the listed sites.
 */
function frameSources(
  request: Request,
  apiBaseUrl: string | undefined,
  frameOrigins: readonly string[]
): string {
  const { requestOrigin, apiOrigin } = resolveOrigins(request, apiBaseUrl)
  const api = apiOrigin === requestOrigin ? "'self'" : apiOrigin
  return [api, ...frameOrigins.filter((origin) => origin !== apiOrigin)].join(" ")
}

function resolveOrigins(
  request: Request,
  apiBaseUrl: string | undefined
): { readonly requestOrigin: string; readonly apiOrigin: string } {
  const requestOrigin = new URL(request.url).origin
  try {
    return { requestOrigin, apiOrigin: new URL(apiBaseUrl ?? requestOrigin, requestOrigin).origin }
  } catch {
    // The browser client reports an invalid runtime URL. Keep the document policy fail-closed.
    return { requestOrigin, apiOrigin: requestOrigin }
  }
}

function sharedHtmlResponse(
  request: Request,
  html: string,
  apiBaseUrl: string | undefined,
  frameOrigins: readonly string[]
): Response {
  const secured = secureSharedHtml(html, request, { apiBaseUrl, frameOrigins })
  return new Response(request.method === "HEAD" ? null : secured.html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...secured.headers,
    },
  })
}

/** The origin of an API's WebSockets: `wss:` beside `https:`, `ws:` beside `http:`. */
function socketOrigin(apiOrigin: string): string {
  const url = new URL(apiOrigin)
  return `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`
}

function secureSharedHtml(
  html: string,
  request: Request,
  options: { readonly apiBaseUrl?: string; readonly frameOrigins: readonly string[] }
): { readonly html: string; readonly headers: Record<string, string> } {
  const nonce = randomBytes(18).toString("base64url")
  const { requestOrigin, apiOrigin } = resolveOrigins(request, options.apiBaseUrl)

  const apiSources = apiOrigin === requestOrigin ? [] : [apiOrigin]
  // The artifacts a link reaches are followed live, over the API's sockets.
  const connectSources = ["'self'", ...apiSources, socketOrigin(apiOrigin)]
  // Files are fetched or embedded from the API, which a split deployment serves from its own
  // origin; `https:` alone misses it in plain-HTTP development.
  const fileSources = ["'self'", ...apiSources, "data:", "blob:", "https:"]
  const scriptSources = [`'nonce-${nonce}'`, "'strict-dynamic'", "'self'"]
  const contentSecurityPolicy = [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${fileSources.join(" ")}`,
    `media-src ${fileSources.join(" ")}`,
    "font-src 'self' data: https:",
    `connect-src ${connectSources.join(" ")}`,
    `frame-src ${frameSources(request, options.apiBaseUrl, options.frameOrigins)}`,
    "manifest-src 'none'",
  ].join("; ")

  return {
    html: html.replace(/<script(?![^>]*\snonce=)/g, `<script nonce="${nonce}"`),
    headers: {
      "cache-control": "no-store",
      "content-security-policy": contentSecurityPolicy,
      "permissions-policy":
        "camera=(), geolocation=(), microphone=(), payment=(), usb=(), browsing-topics=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "x-robots-tag": "noindex, nofollow, noarchive",
    },
  }
}

// buildApp emits content-hashed entry, chunk, and asset names (IMMUTABLE_ASSET_PATTERN). Their
// contents can never change under the same URL, so they are safe to cache forever. Files copied
// from `public/` keep their names across deploys and stay uncached.
function staticAssetHeaders(pathname: string): Record<string, string> {
  if (pathname === customAppManifestRoute) {
    return {
      "content-type": "application/manifest+json; charset=utf-8",
      "cache-control": "no-cache",
    }
  }
  // Checked on every launch, so a deploy reaches installed apps at once.
  if (pathname === SERVICE_WORKER_PATH) {
    return { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" }
  }

  const lastSegment = pathname.split("/").pop() ?? ""
  if (!IMMUTABLE_ASSET_PATTERN.test(lastSegment)) {
    return {}
  }

  return { "cache-control": "public, max-age=31536000, immutable" }
}

async function staticFileResponse(
  request: Request,
  path: string,
  headers: Record<string, string>
): Promise<Response> {
  const responseHeaders = new Headers(headers)
  const originalFile = Bun.file(path)
  let responseFile = originalFile

  if (isPrecompressedAsset(path)) {
    responseHeaders.append("vary", "Accept-Encoding")
    if (!request.headers.has("range")) {
      for (const encoding of acceptedPrecompressedEncodings(request)) {
        const candidate = Bun.file(`${path}.${encoding === "br" ? "br" : "gz"}`)
        if (!(await candidate.exists())) continue

        responseFile = candidate
        responseHeaders.set("content-encoding", encoding)
        responseHeaders.set("content-type", originalFile.type)
        break
      }
    }
  }

  return new Response(request.method === "HEAD" ? null : responseFile, {
    headers: responseHeaders,
  })
}

function isPrecompressedAsset(path: string): boolean {
  return path.endsWith(".js") || path.endsWith(".css")
}

function acceptedPrecompressedEncodings(request: Request): ("br" | "gzip")[] {
  const header = request.headers.get("accept-encoding")
  if (!header) return []

  const qualities = new Map<string, number>()
  for (const item of header.split(",")) {
    const [rawName, ...parameters] = item.trim().split(";")
    const name = rawName.toLowerCase()
    let quality = 1
    for (const parameter of parameters) {
      const match = parameter.trim().match(/^q=(0(?:\.\d+)?|1(?:\.0+)?)$/)
      if (match) quality = Number(match[1])
    }
    qualities.set(name, quality)
  }

  const wildcard = qualities.get("*") ?? 0
  return (["br", "gzip"] as const)
    .map((encoding, preference) => ({
      encoding,
      preference,
      quality: qualities.get(encoding) ?? wildcard,
    }))
    .filter((candidate) => candidate.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.preference - right.preference)
    .map((candidate) => candidate.encoding)
}

function fileResponse(
  request: Request,
  file: Bun.BunFile,
  headers: Record<string, string> = {}
): Response {
  return new Response(request.method === "HEAD" ? null : file, { headers })
}

function filePathResponse(request: Request, path: string): Response {
  return fileResponse(request, Bun.file(path))
}

function notFoundResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "cache-control": "no-store",
    },
  })
}

function getHeadRoute(handler: (request: Request) => Response | Promise<Response>): BunServeRoute {
  return {
    GET: handler,
    HEAD: handler,
  } as unknown as BunServeRoute
}

function allMethodsRoute(handler: (request: Request) => Response): BunServeRoute {
  return {
    GET: handler,
    HEAD: handler,
    POST: handler,
    PUT: handler,
    PATCH: handler,
    DELETE: handler,
    OPTIONS: handler,
  } as unknown as BunServeRoute
}

async function importHtmlBundle(htmlPath: string, version: number): Promise<Bun.HTMLBundle> {
  const bundleEntryPath = await prepareAppHtmlBundleEntry(htmlPath)
  const url = pathToFileURL(bundleEntryPath)
  url.searchParams.set("v", String(version))
  const htmlModule = (await import(url.href)) as { default: Bun.HTMLBundle }
  return htmlModule.default
}

function htmlBundleRoute(bundle: Bun.HTMLBundle): BunServeRoute {
  return {
    GET: bundle,
    HEAD: bundle,
  } as unknown as BunServeRoute
}

function manifestRoute(manifestPath: string): BunServeRoute {
  return getHeadRoute((request) =>
    fileResponse(request, Bun.file(manifestPath), staticAssetHeaders(customAppManifestRoute))
  )
}

function devServerInternalOrigin(host: string, port: number): string {
  if (host === "0.0.0.0") {
    return `http://127.0.0.1:${port}`
  }
  if (host === "::" || host === "[::]") {
    return `http://[::1]:${port}`
  }

  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `http://${urlHost}:${port}`
}

function spaHtmlRoute(
  internalOrigin: () => string,
  options: {
    readonly shellRoute?: string
    readonly transformHtml?: (html: string) => string
    readonly apiBaseUrl?: string
    readonly frameOrigins: readonly string[]
  }
): BunServeRoute {
  return getHeadRoute(async (request) => {
    const publicUrl = new URL(request.url)
    if (
      isReservedSixbRoute(publicUrl.pathname) ||
      isSharedNamespace(publicUrl.pathname) ||
      isFrameworkPrivateRoute(publicUrl.pathname)
    ) {
      return notFoundResponse()
    }
    if (publicUrl.pathname !== "/" && isAssetRequest(publicUrl.pathname)) {
      return notFoundResponse()
    }

    const url = new URL(options.shellRoute ?? internalAppShellRoute, internalOrigin())
    url.search = publicUrl.search
    const requestHeaders = new Headers(request.headers)
    for (const header of [
      "forwarded",
      "host",
      "x-forwarded-host",
      "x-forwarded-port",
      "x-forwarded-proto",
    ]) {
      requestHeaders.delete(header)
    }
    const bundleResponse = await fetch(
      new Request(url, { method: request.method, headers: requestHeaders })
    )
    const responseHeaders = new Headers(bundleResponse.headers)
    responseHeaders.delete("content-length")
    responseHeaders.delete("etag")
    responseHeaders.set(
      "content-security-policy",
      appContentSecurityPolicy(request, options.apiBaseUrl, options.frameOrigins)
    )
    if (request.method === "HEAD") {
      return new Response(null, {
        status: bundleResponse.status,
        statusText: bundleResponse.statusText,
        headers: responseHeaders,
      })
    }

    const html = restoreAppStaticUrls(await bundleResponse.text()).replace(
      "</head>",
      '<script src="/__sixb/dev-reload.js"></script></head>'
    )
    return new Response(options.transformHtml?.(html) ?? html, {
      status: bundleResponse.status,
      statusText: bundleResponse.statusText,
      headers: responseHeaders,
    })
  })
}
