import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { en, fr } from "./locale-messages"
import { renderAppManifest } from "./manifest"
import { resolveAppMetadata } from "./metadata"
import { renderCustomAppRuntimeScript } from "./runtime"
import { type AppRouteLayout, type PageRoute, routePatternKey } from "./scanner"
import { RESERVED_PATH_PREFIXES, SERVICE_WORKER_PATH } from "./service-worker"

export interface BuiltInRouteManifestEntry {
  readonly path: string
  readonly moduleSpecifier: string
  readonly exportName: string
  /** False for developer tooling, whose views are not app activity. Default: true. */
  readonly recordsActivity?: boolean
}

export interface GenerateRouteManifestOptions {
  readonly builtInRoutes?: readonly BuiltInRouteManifestEntry[]
  readonly layouts?: readonly AppRouteLayout[]
}

/** The shared shell's unavailable message per language, inlined before any module loads. */
function sharedUnavailableTranslations(): Record<string, string> {
  return { en: en.shared.unavailableDetail, fr: fr.shared.unavailableDetail }
}

export const AUTH_EXPERIENCE_BOOTSTRAP_PLACEHOLDER = "__SIXB_AUTH_BOOTSTRAP__"

function assertNoReservedSharedRoutes(routes: readonly PageRoute[]): void {
  const reservedRoute = routes.find((route) => route.path === "/s" || route.path.startsWith("/s/"))
  if (!reservedRoute) return

  throw new Error(
    `[SixbCustomApp] ${reservedRoute.relativePath} maps to the reserved ${JSON.stringify(reservedRoute.path)} route. Shared links open under it and reuse ordinary app pages; move this page outside app/s/.`
  )
}

/**
 * Generates `.sixb/generated/routes.ts` with static page/layout imports. Modules are
 * eager on purpose: project-specific apps bundle small, and a single bundle
 * (one JS file, one render-blocking CSS file) means no Suspense gap or
 * late-arriving styles when navigating.
 */
export async function generateRouteManifest(
  routes: readonly PageRoute[],
  generatedDir: string,
  options: GenerateRouteManifestOptions = {}
): Promise<string> {
  assertNoReservedSharedRoutes(routes)
  await mkdir(generatedDir, { recursive: true })

  const pages = [...routes].sort(compareRouteModules)
  const pageImports = pages
    .map((route, index) => {
      const rel = relativeTo(generatedDir, route.filePath)
      return `import Page${index} from ${JSON.stringify(rel)}`
    })
    .join("\n")
  const projectRoutePatterns = new Set(pages.map((route) => routePatternKey(route.path)))
  const builtInRoutes = (options.builtInRoutes ?? []).filter(
    (route) => !projectRoutePatterns.has(routePatternKey(route.path))
  )
  const builtInImports = builtInRoutes
    .map(
      (route, index) =>
        `import { ${route.exportName} as BuiltInPage${index} } from ${JSON.stringify(route.moduleSpecifier)}`
    )
    .join("\n")
  const routePatterns = [...pages, ...builtInRoutes].map((route) => routePatternKey(route.path))
  const layouts = [...(options.layouts ?? [])]
    .filter((layout) => {
      const layoutPattern = routePatternKey(layout.path)
      return routePatterns.some(
        (routePattern) =>
          routePattern === layoutPattern || routePattern.startsWith(`${layoutPattern}/`)
      )
    })
    .sort(compareRouteModules)
  const layoutImports = layouts
    .map((layout, index) => {
      const rel = relativeTo(generatedDir, layout.filePath)
      return `import Layout${index} from ${JSON.stringify(rel)}`
    })
    .join("\n")

  const tree = createRouteTree()
  for (const [index, layout] of layouts.entries()) {
    insertRouteLayout(tree, layout, `Layout${index}`)
  }
  for (const [index, route] of pages.entries()) {
    insertRoutePage(tree, route.path, `Page${index}`, route.relativePath)
  }
  for (const [index, route] of builtInRoutes.entries()) {
    insertRoutePage(
      tree,
      route.path,
      `BuiltInPage${index}`,
      `${route.moduleSpecifier} (${route.path})`
    )
  }

  const importEntries = [
    'import { createElement } from "react"',
    layouts.length > 0
      ? 'import { Outlet, type RouteObject } from "react-router-dom"'
      : 'import type { RouteObject } from "react-router-dom"',
    pageImports,
    builtInImports,
    layoutImports,
  ]
    .filter(Boolean)
    .join("\n")
  const routePaths = [
    ...pages.map((route) => route.path),
    ...builtInRoutes.map((route) => route.path),
  ]
  const activityRoutePaths = [
    ...pages.map((route) => route.path),
    ...builtInRoutes.filter((route) => route.recordsActivity !== false).map((route) => route.path),
  ]
  const content = `${importEntries}

export const routePaths = ${JSON.stringify(routePaths, null, 2)} as const

/** The pages whose views count as app activity: all but the built-in sections. */
export const activityRoutePaths: readonly string[] = ${JSON.stringify(activityRoutePaths, null, 2)}

export const routes = [
${renderRootRouteObjects(tree)}
] satisfies RouteObject[]
`

  const outPath = join(generatedDir, "routes.ts")
  await writeFileIfChanged(outPath, content)
  return outPath
}

interface RouteTreePage {
  readonly componentName: string
  readonly source: string
}

interface RouteTreeLayout {
  readonly componentName: string
  readonly source: string
}

interface RouteTreeNode {
  readonly segment: string
  readonly children: Map<string, RouteTreeNode>
  page?: RouteTreePage
  layout?: RouteTreeLayout
}

function createRouteTree(segment = ""): RouteTreeNode {
  return { segment, children: new Map() }
}

function insertRouteLayout(
  root: RouteTreeNode,
  layout: AppRouteLayout,
  componentName: string
): void {
  if (layout.path === "/") {
    throw new Error(
      `[SixbCustomApp] Root layout ${layout.relativePath} must remain the global app wrapper.`
    )
  }
  const node = resolveRouteNode(root, layout.path, layout.relativePath)
  if (node.layout) {
    throw new Error(
      `[SixbCustomApp] Conflicting layouts '${node.layout.source}' and '${layout.relativePath}' own route '${layout.path}'.`
    )
  }
  node.layout = { componentName, source: layout.relativePath }
}

function insertRoutePage(
  root: RouteTreeNode,
  path: string,
  componentName: string,
  source: string
): void {
  const node = resolveRouteNode(root, path, source)
  if (node.page) {
    throw new Error(
      `[SixbCustomApp] Conflicting pages '${node.page.source}' and '${source}' match route '${path}'.`
    )
  }
  node.page = { componentName, source }
}

function resolveRouteNode(root: RouteTreeNode, path: string, source: string): RouteTreeNode {
  let node = root
  for (const segment of splitRoutePath(path)) {
    const key = segment.startsWith(":") ? ":" : segment.toLowerCase()
    const existing = node.children.get(key)
    if (existing) {
      if (
        existing.segment.startsWith(":") &&
        segment.startsWith(":") &&
        existing.segment !== segment
      ) {
        throw new Error(
          `[SixbCustomApp] Route '${source}' uses dynamic segment '${segment}', but '${existing.segment}' already owns the same route position. Use one parameter name consistently.`
        )
      }
      node = existing
      continue
    }

    const child = createRouteTree(segment)
    node.children.set(key, child)
    node = child
  }
  return node
}

function renderRootRouteObjects(root: RouteTreeNode): string {
  const lines: string[] = []
  if (root.page) {
    lines.push(`  { path: "/", element: createElement(${root.page.componentName}) },`)
  }
  for (const child of sortedRenderableChildren(root)) {
    lines.push(...renderRouteNode(child, 1))
  }
  return lines.join("\n")
}

function renderRouteNode(node: RouteTreeNode, depth: number): string[] {
  const indent = "  ".repeat(depth)
  const children = sortedRenderableChildren(node)
  if (!node.layout && node.page && children.length === 0) {
    return [
      `${indent}{ path: ${JSON.stringify(node.segment)}, element: createElement(${node.page.componentName}) },`,
    ]
  }

  const lines = [`${indent}{`, `${indent}  path: ${JSON.stringify(node.segment)},`]
  if (node.layout) {
    lines.push(
      `${indent}  element: createElement(${node.layout.componentName}, { children: createElement(Outlet) }),`
    )
  }
  lines.push(`${indent}  children: [`)
  if (node.page) {
    lines.push(`${indent}    { index: true, element: createElement(${node.page.componentName}) },`)
  }
  for (const child of children) {
    lines.push(...renderRouteNode(child, depth + 2))
  }
  lines.push(`${indent}  ],`, `${indent}},`)
  return lines
}

function sortedRenderableChildren(node: RouteTreeNode): RouteTreeNode[] {
  return [...node.children.values()].filter(hasPageDescendant).sort((a, b) => {
    const aDynamic = a.segment.startsWith(":")
    const bDynamic = b.segment.startsWith(":")
    if (aDynamic !== bDynamic) return aDynamic ? 1 : -1
    return compareText(a.segment, b.segment)
  })
}

function hasPageDescendant(node: RouteTreeNode): boolean {
  if (node.page) return true
  for (const child of node.children.values()) {
    if (hasPageDescendant(child)) return true
  }
  return false
}

function splitRoutePath(path: string): string[] {
  if (path === "/") return []
  if (!path.startsWith("/")) {
    throw new Error(`[SixbCustomApp] Route path '${path}' must start with '/'.`)
  }
  const segments = path.slice(1).split("/")
  if (segments.some((segment) => !segment)) {
    throw new Error(`[SixbCustomApp] Route path '${path}' contains an empty segment.`)
  }
  return segments
}

function compareRouteModules(
  a: Pick<AppRouteLayout, "path" | "relativePath">,
  b: Pick<AppRouteLayout, "path" | "relativePath">
): number {
  return compareText(a.path, b.path) || compareText(a.relativePath, b.relativePath)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Generates the optional browser entry served by the API for `/auth/*`. */
export async function generateAuthExperienceEntry(
  projectRoot: string,
  generatedDir: string,
  options: {
    readonly appDir?: string
    readonly publicDir?: string
    readonly stylesheetPath?: string | null
  } = {}
): Promise<{ readonly htmlPath: string; readonly mainPath: string } | null> {
  await mkdir(generatedDir, { recursive: true })

  const appDir = options.appDir ? resolve(projectRoot, options.appDir) : join(projectRoot, "app")
  const authPath = join(appDir, "auth.tsx")
  if (!(await fileExists(authPath))) {
    return null
  }

  const publicDir = options.publicDir
    ? resolve(projectRoot, options.publicDir)
    : join(appDir, "public")
  const layoutPath = join(appDir, "layout.tsx")
  const globalsCssPath = join(appDir, "globals.css")
  const metadata = await resolveAppMetadata({ layoutPath, publicDir })
  const stylesheetPath =
    options.stylesheetPath !== undefined
      ? options.stylesheetPath
      : (await fileExists(globalsCssPath))
        ? globalsCssPath
        : null
  const stylesheetImport = stylesheetPath
    ? `import ${JSON.stringify(relativeTo(generatedDir, stylesheetPath))}`
    : ""
  const authRel = relativeTo(generatedDir, authPath)

  const mainContent = `import React from "react"
import { createRoot } from "react-dom/client"
import type {
  AuthExperienceActions,
  AuthExperienceState,
} from "@sixb/app"
import AuthExperience from ${JSON.stringify(authRel)}
${stylesheetImport}

interface AuthExperienceBootstrap {
  readonly state: AuthExperienceState
  readonly signInUrl: string
  readonly submission?: {
    readonly kind: "requestMagicLink" | "confirmSignIn"
    readonly action: string
    readonly fields: Readonly<Record<string, string>>
  }
}

const root = document.getElementById("root")
if (!root) {
  throw new Error("[SixbApp] Could not find the auth experience root element.")
}

const encodedBootstrap = root.dataset.sixbAuth
if (!encodedBootstrap) {
  throw new Error("[SixbApp] Auth experience bootstrap is missing.")
}

const bootstrap = decodeBootstrap(encodedBootstrap)
const actions: AuthExperienceActions = {
  requestMagicLink(email) {
    submit("requestMagicLink", { email })
  },
  confirmSignIn(input) {
    // Pages often pass this straight to onClick, which hands over the click event, not a name.
    const displayName = typeof input?.displayName === "string" ? input.displayName : undefined
    submit("confirmSignIn", displayName === undefined ? {} : { displayName })
  },
  restartSignIn() {
    window.location.assign(bootstrap.signInUrl)
  },
}

function submit(
  kind: NonNullable<AuthExperienceBootstrap["submission"]>["kind"],
  additionalFields: Readonly<Record<string, string>> = {}
): void {
  const submission = bootstrap.submission
  if (!submission || submission.kind !== kind) {
    throw new Error("[SixbApp] Auth action '" + kind + "' is not available in this state.")
  }

  const form = document.createElement("form")
  form.method = "post"
  form.action = submission.action
  form.hidden = true
  for (const [name, value] of Object.entries({ ...submission.fields, ...additionalFields })) {
    const input = document.createElement("input")
    input.type = "hidden"
    input.name = name
    input.value = value
    form.append(input)
  }
  document.body.append(form)
  form.submit()
}

function decodeBootstrap(value: string): AuthExperienceBootstrap {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/")
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")
  const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0))
  return JSON.parse(new TextDecoder().decode(bytes)) as AuthExperienceBootstrap
}

createRoot(root).render(<AuthExperience state={bootstrap.state} actions={actions} />)
`

  const mainPath = join(generatedDir, "auth-main.tsx")
  await writeFileIfChanged(mainPath, mainContent)

  const htmlContent = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
${renderAuthMetadataHead(metadata)}
    <style>
      * { box-sizing: border-box; }
      html, body, #root { margin: 0; min-height: 100%; }
      body, #root { min-height: 100vh; min-height: 100dvh; }
    </style>
  </head>
  <body>
    <div id="root" data-sixb-auth="${AUTH_EXPERIENCE_BOOTSTRAP_PLACEHOLDER}"></div>
    <script type="module" src="./auth-main.tsx"></script>
  </body>
</html>
`
  const htmlPath = join(generatedDir, "auth-index.html")
  await writeFileIfChanged(htmlPath, htmlContent)
  return { htmlPath, mainPath }
}

/**
 * Generates the app entry files:
 * - `.sixb/generated/index.html` — ordinary authenticated HTML shell
 * - `.sixb/generated/main.tsx` — ordinary authentication bootstrap
 * - `.sixb/generated/app-runtime.tsx` — shared route, layout, and query runtime
 * - `.sixb/generated/shared-index.html` — isolated shared-link HTML shell
 * - `.sixb/generated/shared-main.tsx` — delegated-session bootstrap
 * - `.sixb/generated/app.webmanifest` — installable app identity
 */
export async function generateAppEntry(
  projectRoot: string,
  generatedDir: string,
  options: {
    apiBaseUrl?: string
    authEnabled?: boolean
    appDir?: string
    publicDir?: string
    /**
     * Stylesheet to import from the generated entry. `undefined` auto-detects
     * `app/globals.css` and imports it when it exists; `null` skips the import;
     * a path imports that file (e.g. compiled Tailwind output).
     */
    stylesheetPath?: string | null
    /** Framework-owned stylesheets imported before the app stylesheet. */
    frameworkStylesheetPaths?: readonly string[]
    /** A stylesheet URL to link from the HTML instead of importing into the browser entry. */
    stylesheetHref?: string
    /** The built-in section pages are routed, so the app draws their navigation. */
    sections?: boolean
    /** The project has pages of its own in `app/`. */
    projectPages?: boolean
  } = {}
): Promise<{
  htmlPath: string
  mainPath: string
  manifestPath: string
  runtimePath: string
  sharedHtmlPath: string
  sharedMainPath: string
}> {
  await mkdir(generatedDir, { recursive: true })

  const appDir = options.appDir ? resolve(projectRoot, options.appDir) : join(projectRoot, "app")
  const publicDir = options.publicDir
    ? resolve(projectRoot, options.publicDir)
    : join(appDir, "public")
  const globalsCssPath = join(appDir, "globals.css")
  const layoutPath = join(appDir, "layout.tsx")
  const metadata = await resolveAppMetadata({ layoutPath, publicDir })
  const manifestPath = join(generatedDir, "app.webmanifest")
  await writeFileIfChanged(manifestPath, renderAppManifest(metadata))
  const layoutRel = relativeTo(generatedDir, layoutPath)
  const hasLayout = await fileExists(layoutPath)
  const stylesheetPath =
    options.stylesheetPath !== undefined
      ? options.stylesheetPath
      : (await fileExists(globalsCssPath))
        ? globalsCssPath
        : null
  const stylesheetPaths = [
    ...(options.frameworkStylesheetPaths ?? []),
    ...(stylesheetPath ? [stylesheetPath] : []),
  ]
  const globalsCssImport = stylesheetPaths
    .map((path) => `import ${JSON.stringify(relativeTo(generatedDir, path))}`)
    .join("\n")
  const mainStylesheetImport = options.stylesheetHref ? "" : globalsCssImport
  const sections = options.sections ?? false
  // The namespace import reads the optional `toolViews` export without naming it, so a layout that
  // leaves it out still bundles without a missing-export warning.
  const layoutImport = hasLayout
    ? `import RootLayout, * as rootLayoutModule from ${JSON.stringify(layoutRel)}\n`
    : ""
  // How every chat in the app shows the project's tools, from the same layout. Shared links too:
  // they render the same layout, and any chat in it.
  const toolViewsImport = hasLayout
    ? `import { AgentToolViewsProvider } from "@sixb/app/pages"\n`
    : ""
  const toolViewsSetup = hasLayout
    ? `const toolViews = Reflect.get(rootLayoutModule, "toolViews")`
    : ""
  // A project with no `app/` of its own gets the default shell: its user menu is the way into every
  // section. Pages without a layout keep rendering bare, as they did before the built-in pages.
  const defaultShell = sections && !hasLayout && !options.projectPages
  const sectionsImport = sections
    ? `${defaultShell ? 'import { AppShell } from "@sixb/app"\n' : ""}import { ConsoleShell, SectionsProvider, useAtConsole } from "@sixb/app/pages"\n`
    : ""
  const sectionsStart = sections ? "<SectionsProvider enabled={!basename}>" : ""
  const sectionsEnd = sections ? "</SectionsProvider>" : ""
  const layoutWrapperStart = hasLayout
    ? "<AgentToolViewsProvider views={toolViews}><RootLayout>"
    : defaultShell
      ? "<AppShell>"
      : "<>"
  const layoutWrapperEnd = hasLayout
    ? "</RootLayout></AgentToolViewsProvider>"
    : defaultShell
      ? "</AppShell>"
      : "</>"
  // The Console takes the window in place of the project's layout, so it reads the same in every
  // project. Its agent runs still show the project's tools.
  const consoleSetup = sections
    ? `if (useAtConsole()) {
    return (
      <RoutedErrorBoundary hideErrorDetails={hideErrorDetails}>
        ${hasLayout ? "<AgentToolViewsProvider views={toolViews}>" : "<>"}
          <ConsoleShell>
            <AppRoutes />
          </ConsoleShell>
        ${hasLayout ? "</AgentToolViewsProvider>" : "</>"}
      </RoutedErrorBoundary>
    )
  }

  `
    : ""
  const runtimeConfigScript = options.apiBaseUrl
    ? renderCustomAppRuntimeScript({
        api: { baseUrl: options.apiBaseUrl },
        auth: { enabled: options.authEnabled ?? true },
      })
    : ""

  // Keep the authored route tree in one runtime. The normal entry imports it directly; the
  // shared entry imports it only after establishing a grant-bound session.
  const runtimeContent = `import React from "react"
import { createRoot, type Root } from "react-dom/client"
import type { GetAuthSessionResponse } from "@sixb/client"
import type { SixbSharedAccessSession } from "@sixb/client/browser"
import {
  BrowserRouter,
  matchPath,
  matchRoutes,
  useLocation,
  useNavigate,
  useRoutes,
} from "react-router-dom"
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query"
import { isSixbApiError, recordSixbPageView } from "@sixb/client/browser"
import {
  getAuthSessionQueryKey,
  getProjectInfoOptions,
  SixbEventsProvider,
} from "@sixb/client/hooks"
import { LocaleProvider, useAppMessages } from "@sixb/app/locale"
import {
  BranchBanner,
  BranchSignedOut,
  keepSharedSession,
  PhoneFoundations,
  refreshOnReturn,
  restoreLastScreen,
  usePageTitle,
} from "@sixb/app/pages"
${sectionsImport}${toolViewsImport}import { activityRoutePaths, routePaths, routes } from "./routes"
${layoutImport}

interface CustomAppHotData {
  root?: Root
  queryClient?: QueryClient
}

export interface StartAppOptions {
  readonly basename?: string
  /** The session the bootstrap already loaded, so useCurrentUser does not fetch it again. */
  readonly session?: GetAuthSessionResponse
  /** A shared link's session, which the bootstrap opened for its visitor. */
  readonly sharedSession?: SixbSharedAccessSession
}

if (import.meta.hot) import.meta.hot.accept()

const queryClient = getQueryClient()

function getRoot(): Root {
  const element = document.getElementById("root")
  if (!element) {
    throw new Error("[SixbApp] Could not find the root element.")
  }

  if (import.meta.hot) {
    const data = import.meta.hot.data as CustomAppHotData
    data.root ??= createRoot(element)
    return data.root
  }

  return createRoot(element)
}

function getQueryClient(): QueryClient {
  if (import.meta.hot) {
    const data = import.meta.hot.data as CustomAppHotData
    data.queryClient ??= createQueryClient()
    return data.queryClient
  }

  return createQueryClient()
}

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  })
}

const RESERVED_PATH_PREFIXES = [${RESERVED_PATH_PREFIXES.map((prefix) => JSON.stringify(prefix)).join(", ")}]

function isReservedPath(pathname: string) {
  return RESERVED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + "/")
  )
}

function isSharedLinkPath(pathname: string): boolean {
  return pathname === "/s" || pathname.startsWith("/s/")
}

function primaryNavigationAnchor(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented) return null
  if (event.button !== 0) return null
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null

  const target = event.target
  if (!(target instanceof Element)) return null
  const anchor = target.closest("a")
  if (!(anchor instanceof HTMLAnchorElement)) return null
  if (anchor.target && anchor.target !== "_self") return null
  if (anchor.hasAttribute("download")) return null
  if (anchor.relList.contains("external")) return null
  if (!anchor.getAttribute("href")) return null
  return anchor
}

// A React Router <Link> mutates the current document before effects can reload it. Capture shared
// link clicks first, so a member's document never opens a link's session in place.
function SharedDocumentLinkInterceptor({ basename }: { readonly basename?: string }) {
  React.useLayoutEffect(() => {
    function onClick(event: MouseEvent) {
      const anchor = primaryNavigationAnchor(event)
      if (!anchor) return

      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      const appPath = pathInsideApp(url.pathname, basename)
      if (!isSharedLinkPath(appPath)) return

      // React Router prefixes an absolute <Link to="/s/..."> with the current basename.
      // Rebuild the link from the path inside the app so switching grants does not nest the new
      // link beneath /s/:currentGrantId.
      const documentUrl = new URL(appPath + url.search + url.hash, url.origin)

      event.preventDefault()
      event.stopImmediatePropagation()
      window.location.assign(documentUrl.href)
    }

    document.addEventListener("click", onClick, true)
    return () => document.removeEventListener("click", onClick, true)
  }, [basename])

  return null
}

// Makes plain same-origin <a href="/..."> clicks navigate client-side, so app
// authors get SPA navigation without remembering react-router's <Link>.
// Deliberately conservative: anything unusual falls through to the browser.
function InternalLinkInterceptor({ basename }: { readonly basename?: string }) {
  const navigate = useNavigate()

  React.useEffect(() => {
    function onClick(event: MouseEvent) {
      const anchor = primaryNavigationAnchor(event)
      if (!anchor) return

      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      const appPath = pathInsideApp(url.pathname, basename)
      if (isReservedPath(appPath)) return
      // Only intercept destinations the app actually routes; anything else may
      // be a real server resource and keeps native navigation.
      if (!routePaths.some((path) => matchPath(path, appPath))) return
      // Same-document hash links keep native scroll behavior.
      if (
        url.hash &&
        url.pathname === window.location.pathname &&
        url.search === window.location.search
      ) {
        return
      }

      event.preventDefault()
      navigate(appPath + url.search + url.hash)
    }

    document.addEventListener("click", onClick)
    return () => document.removeEventListener("click", onClick)
  }, [basename, navigate])

  return null
}

// The page frames only the API and the sites SIXB_APP_FRAME_ORIGINS lists. The browser logs a
// refused <iframe> without saying where that list lives: name it, once per site. A site counts
// only when an <iframe> asked for it: an artifact frame that navigates elsewhere keeps the API's
// address as its src, and the list is no place for wherever its code tried to go.
function RefusedFrameReporter() {
  // Subscribed before the browser can report a frame rendered in the same commit.
  React.useLayoutEffect(() => {
    const reported = new Set<string>()

    function onViolation(event: SecurityPolicyViolationEvent) {
      if (event.effectiveDirective !== "frame-src") return

      const origin = originOf(event.blockedURI)
      if (!origin || reported.has(origin)) return

      const frames = Array.from(document.querySelectorAll("iframe"))
      if (!frames.some((frame) => originOf(frame.src) === origin)) return

      reported.add(origin)
      console.warn(
        "[SixbApp] The app refused to frame " +
          origin +
          ". Add each site a frame loads, redirects included, to SIXB_APP_FRAME_ORIGINS on the " +
          "app server."
      )
    }

    document.addEventListener("securitypolicyviolation", onViolation)
    return () => document.removeEventListener("securitypolicyviolation", onViolation)
  }, [])

  return null
}

function originOf(url: string): string | null {
  try {
    const { origin } = new URL(url)
    return origin === "null" ? null : origin
  } catch {
    return null
  }
}

function pathInsideApp(pathname: string, basename: string | undefined): string {
  if (
    basename &&
    (pathname === basename || pathname.startsWith(basename.endsWith("/") ? basename : basename + "/"))
  ) {
    return pathname.slice(basename.length) || "/"
  }
  return pathname
}

// Programmatic React Router navigation cannot be blocked by BrowserRouter. Gate the ordinary page
// tree while forcing the new document so no route can run under the previous OIDC authority.
function SharedDocumentBoundary({ children }: { readonly children: React.ReactNode }) {
  const location = useLocation()
  const crossingBoundary = isSharedLinkPath(location.pathname)

  React.useLayoutEffect(() => {
    if (crossingBoundary) window.location.reload()
  }, [crossingBoundary])

  return crossingBoundary ? null : children
}

// Shared presentational fallback used by the not-found view and the error
// boundary. Styled with @sixb/ui design tokens (var(--token)) so it adopts the
// app's theme when those tokens are loaded, but every token has a hardcoded
// fallback so it stays self-contained and readable when they are not. The
// background/foreground pair is always set together so text stays legible
// regardless of the surrounding app's background.
function AppFallback({
  title,
  detail,
  showReload = true,
  action,
}: {
  title: string
  detail: string
  showReload?: boolean
  action?: React.ReactNode
}) {
  const messages = useAppMessages()
  usePageTitle(title)
  return (
    <div
      role="alert"
      style={{
        minHeight: "100dvh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: "1rem",
        padding:
          "calc(2rem + env(safe-area-inset-top, 0px)) 2rem calc(2rem + env(safe-area-inset-bottom, 0px))",
        textAlign: "center",
        fontFamily:
          "var(--font-sans, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif)",
        background: "var(--background, #ffffff)",
        color: "var(--foreground, #1f2933)",
      }}
    >
      <h1 style={{ margin: 0, fontSize: "1.5rem", fontWeight: 600 }}>{title}</h1>
      <p style={{ margin: 0, maxWidth: "32rem", color: "var(--muted-foreground, #52606d)" }}>
        {detail}
      </p>
      <div style={{ display: "flex", gap: "0.75rem" }}>
        {action ?? (
          <>
            <a
              href="/"
              style={{
                padding: "0.5rem 1rem",
                borderRadius: "var(--radius, 0.5rem)",
                background: "var(--primary, #1f2933)",
                color: "var(--primary-foreground, #ffffff)",
                textDecoration: "none",
              }}
            >
              {messages.goHome}
            </a>
            {showReload ? (
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: "0.5rem 1rem",
                  borderRadius: "var(--radius, 0.5rem)",
                  border: "1px solid var(--border, #cbd2d9)",
                  background: "transparent",
                  color: "inherit",
                  cursor: "pointer",
                }}
              >
                {messages.reload}
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

// The not-found view. Rendered both for unmatched client routes (the catch-all
// route below) and for an expected 404 surfaced through a query. Apps will be
// able to override this via app/not-found.tsx.
function NotFoundView() {
  const messages = useAppMessages().notFound
  return (
    <AppFallback
      title={messages.title}
      detail={messages.detail}
      showReload={false}
    />
  )
}

// Last-resort safety net so an uncaught render throw (a 404 surfaced through a
// suspense/throwOnError query, a bug, a failed import) shows a fallback instead
// of a blank page and a console error. A missing object is an expected state,
// so a 404 reuses the not-found view rather than the generic crash screen.
// Apps will be able to override this via app/error.tsx.
function AppErrorFallback({
  error,
  hideErrorDetails,
}: {
  error: unknown
  hideErrorDetails: boolean
}) {
  const messages = useAppMessages().error
  if (isSixbApiError(error) && error.status === 404) {
    return <NotFoundView />
  }
  return (
    <AppFallback
      title={messages.title}
      detail={
        hideErrorDetails
          ? messages.sharedDetail
          : error instanceof Error
            ? error.message
            : String(error)
      }
    />
  )
}

class AppErrorBoundary extends React.Component<
  { resetKey: string; hideErrorDetails: boolean; children: React.ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null }

  static getDerivedStateFromError(error: unknown) {
    return { error }
  }

  componentDidCatch(error: unknown) {
    if (this.props.hideErrorDetails) {
      console.error("[SixbApp] A shared page failed to render.")
    } else {
      console.error("[SixbApp] Uncaught render error:", error)
    }
  }

  // Clear the error when the route changes so navigating away (or an in-app
  // link) recovers without a full reload.
  componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error !== null) {
      return (
        <AppErrorFallback
          error={this.state.error}
          hideErrorDetails={this.props.hideErrorDetails}
        />
      )
    }
    return this.props.children
  }
}

function RoutedErrorBoundary({
  children,
  hideErrorDetails,
}: {
  children: React.ReactNode
  hideErrorDetails: boolean
}) {
  const location = useLocation()
  return (
    <AppErrorBoundary
      resetKey={location.pathname + location.search}
      hideErrorDetails={hideErrorDetails}
    >
      {children}
    </AppErrorBoundary>
  )
}

const appRoutes = [...routes, { path: "*", element: <NotFoundView /> }]
${toolViewsSetup}

const routePatterns = routePaths.map((path) => ({ path }))
const recordedRoutePaths = new Set(activityRoutePaths)

// Reports the pattern of the page shown, never its URL. A page that is not recorded, such as a
// built-in section or an unknown path, reports null, which pauses activity until the next one.
// Only a new path is a new view: a changed search or hash, or the same path again, is not.
function ActivityPageView() {
  const { pathname } = useLocation()

  React.useEffect(() => {
    const path = matchRoutes(routePatterns, pathname)?.at(-1)?.route.path
    recordSixbPageView(path !== undefined && recordedRoutePaths.has(path) ? path : null)
  }, [pathname])

  return null
}

function AppRoutes() {
  return useRoutes(appRoutes)
}

function RoutedApp({ hideErrorDetails }: { readonly hideErrorDetails: boolean }) {
  ${consoleSetup}return (
    <RoutedErrorBoundary hideErrorDetails={hideErrorDetails}>
      ${layoutWrapperStart}
        <AppRoutes />
      ${layoutWrapperEnd}
    </RoutedErrorBoundary>
  )
}

// Project settings do not change while the app runs: never refetch or collect them. Built on use:
// the query key captures the API base URL, which the bootstrap configures after this module loads.
function projectInfoQuery() {
  return {
    ...getProjectInfoOptions(),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
  }
}

// Framework text follows the reader's browser languages and falls back to the project's. A shared
// link's grant cannot read project settings, so it keeps the browser's languages alone.
function ProjectLocale({
  shared,
  children,
}: {
  readonly shared: boolean
  readonly children: React.ReactNode
}) {
  const { data: project } = useQuery({ ...projectInfoQuery(), enabled: !shared })
  return <LocaleProvider fallbackLocale={project?.locale}>{children}</LocaleProvider>
}

function App({ basename }: StartAppOptions) {
  return (
    <QueryClientProvider client={queryClient}>
      {/* One event socket for every live page, opened only once something subscribes. */}
      <SixbEventsProvider>
      <ProjectLocale shared={Boolean(basename)}>
        ${sectionsStart}
        <BrowserRouter basename={basename}>
          <PhoneFoundations />
          {/* On a branch's app, its bar above every page; nothing in production. */}
          {basename ? null : <BranchBanner />}
          <ActivityPageView />
          <RefusedFrameReporter />
          <SharedDocumentLinkInterceptor basename={basename} />
          <InternalLinkInterceptor basename={basename} />
          {basename ? (
            <RoutedApp hideErrorDetails />
          ) : (
            <SharedDocumentBoundary>
              <RoutedApp hideErrorDetails={false} />
            </SharedDocumentBoundary>
          )}
        </BrowserRouter>
        ${sectionsEnd}
      </ProjectLocale>
      </SixbEventsProvider>
    </QueryClientProvider>
  )
}

export function startApp(options: StartAppOptions = {}) {
  if (options.session) queryClient.setQueryData(getAuthSessionQueryKey(), options.session)
  if (options.sharedSession) keepSharedSession(queryClient, options.sharedSession)
  // The installed app reopens where it was left, and shows what changed while it was away.
  if (!options.basename) restoreLastScreen()
  refreshOnReturn(queryClient)
  // The HTML is built without loading the project: declare the project's language on the document
  // as soon as the API answers, without waiting for the page tree to render.
  if (!options.basename) {
    void queryClient.fetchQuery(projectInfoQuery()).then(
      (project) => {
        document.documentElement.lang = project.locale
      },
      () => undefined
    )
  }
  getRoot().render(<App basename={options.basename} />)
}

// A browser signed out of a branch, where nobody signs in but through whoever started it: it says
// how to get back in, in the browser's language, rather than open pages that refuse.
export function renderBranchSignedOut(
  branch: React.ComponentProps<typeof BranchSignedOut>["branch"]
) {
  getRoot().render(
    <LocaleProvider>
      <BranchSignedOut branch={branch} />
    </LocaleProvider>
  )
}

// Without a session the project's locale is unknown: this speaks the browser's language.
export function renderApiUnavailable(apiBaseUrl: string) {
  getRoot().render(
    <LocaleProvider>
      <ApiUnavailableView apiBaseUrl={apiBaseUrl} />
    </LocaleProvider>
  )
}

function ApiUnavailableView({ apiBaseUrl }: { readonly apiBaseUrl: string }) {
  const messages = useAppMessages()
  // Opened offline, from the device: say so, and open by itself once the connection is back. A
  // phone can report itself online with no way out, so the app's own server out of reach as well
  // as the API means offline too; the API alone is the API.
  const [offline, setOffline] = React.useState<boolean | null>(() => (navigator.onLine ? null : true))
  React.useEffect(() => {
    if (offline === null) {
      // A request that hangs for want of a route out is offline too.
      fetch("/", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(3000) }).then(
        () => setOffline(false),
        () => setOffline(true)
      )
    }
    const retry = () => window.location.reload()
    window.addEventListener("online", retry)
    return () => window.removeEventListener("online", retry)
  }, [offline])
  if (offline === null) return null
  return (
    <AppFallback
      title={offline ? messages.offline.title : messages.apiUnavailable.title}
      detail={offline ? messages.offline.detail : messages.apiUnavailable.detail(apiBaseUrl)}
      action={
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: "0.5rem 1rem",
            borderRadius: "var(--radius, 0.5rem)",
            border: "1px solid var(--border, #cbd2d9)",
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
          }}
        >
          {messages.retry}
        </button>
      }
    />
  )
}
`

  const runtimePath = join(generatedDir, "app-runtime.tsx")
  await writeFileIfChanged(runtimePath, runtimeContent)

  // A project can draw the screen a dead shared link shows. Only the shared bootstrap imports this
  // module, and only once the link has failed to open a session.
  const sharedUnavailablePath = join(appDir, "shared-unavailable.tsx")
  const hasSharedUnavailable = await fileExists(sharedUnavailablePath)
  const sharedUnavailableModulePath = join(generatedDir, "shared-unavailable.tsx")
  if (hasSharedUnavailable) {
    await writeFileIfChanged(
      sharedUnavailableModulePath,
      renderSharedUnavailableModule(
        relativeTo(generatedDir, sharedUnavailablePath),
        globalsCssImport
      )
    )
  } else {
    await rm(sharedUnavailableModulePath, { force: true })
  }

  // The normal entry owns only ambient application authentication. Its imported runtime is the
  // exact same module the shared bootstrap loads after establishing delegated authority.
  const mainContent = `import {
  configureSixbBrowserClient,
  readSixbBrowserRuntimeConfig,
  requireSixbBrowserAuthSession,
  startSixbActivityCapture,
} from "@sixb/client/browser"
${mainStylesheetImport}
import { renderApiUnavailable, renderBranchSignedOut, startApp } from "./app-runtime"

const runtimeConfig = readSixbBrowserRuntimeConfig()
const browserClient = configureSixbBrowserClient(runtimeConfig)

if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(() => browserClient.dispose())
}

// A production build keeps the app on the device, so the installed app opens without the network.
// A browser gives the root one worker: a project that registers its own there keeps it. The
// development server has no worker, and removes Sixb's if an earlier build left it on its address.
if ("serviceWorker" in navigator) {
  const isSixbWorker = (registration: ServiceWorkerRegistration) =>
    [registration.installing, registration.waiting, registration.active].some((worker) =>
      worker?.scriptURL.endsWith(${JSON.stringify(SERVICE_WORKER_PATH)})
    )
  if (import.meta.hot) {
    void navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const registration of registrations) {
        if (isSixbWorker(registration)) void registration.unregister()
      }
    })
  } else {
    // Once the page has loaded, so installing never competes with opening the app.
    const register = () => {
      navigator.serviceWorker
        .getRegistration("/")
        .then((existing) =>
          existing && !isSixbWorker(existing)
            ? undefined
            : navigator.serviceWorker.register(${JSON.stringify(SERVICE_WORKER_PATH)})
        )
        .catch((error: unknown) => {
          console.warn("[SixbCustomApp] Could not register the service worker:", error)
        })
    }
    if (document.readyState === "complete") register()
    else window.addEventListener("load", register, { once: true })
  }
}

// Without the API's answer the app can neither render nor send the user to sign in.
const authSession = runtimeConfig.auth.enabled
  ? await requireSixbBrowserAuthSession(runtimeConfig, browserClient).catch((error: unknown) => {
      console.error("[SixbCustomApp] Could not load the session from the API:", error)
      return "unavailable" as const
    })
  : null

if (authSession === "unavailable") {
  renderApiUnavailable(runtimeConfig.api.baseUrl)
} else if (authSession?.authenticated === false && authSession.branch) {
  renderBranchSignedOut(authSession.branch)
} else if (
  !runtimeConfig.auth.enabled ||
  (authSession?.authenticated === false && authSession.authEnabled === false) ||
  authSession?.authenticated === true
) {
  // Only a signed-in person's visits are recorded; without auth there is nobody to attribute.
  if (authSession?.authenticated === true) startSixbActivityCapture()
  startApp({ session: authSession ?? undefined })
}
`

  const mainPath = join(generatedDir, "main.tsx")
  await writeFileIfChanged(mainPath, mainContent)

  // This module contains framework bootstrap only. It must never statically import routes, the
  // authored layout, or any page: that graph is imported after the session is accepted.
  const sharedMainContent = `import { browserAppLocale, browserAppMessages } from "@sixb/app/locale"
import {
  configureSixbSharedBrowserClient,
  exchangeSixbSharedLink,
  isSixbApiError,
  preserveSixbActivityArrival,
  readSixbBrowserRuntimeConfig,
  type SixbBrowserRuntimeConfig,
  type SixbSharedAccessSession,
  type SixbSharedBrowserClientController,
  startSixbActivityCapture,
} from "@sixb/client/browser"
${globalsCssImport}

/**
 * What the address bar names: a link's secret, opened now, or the grant of a link already open,
 * on a reload. \`prefix\` is what comes before either.
 */
export type SharedAppBootstrap =
  | { readonly prefix: string; readonly secret: string }
  | { readonly prefix: string; readonly grantId: string }

export interface SharedAppStartOptions {
  readonly loadAppStyles?: () => Promise<void>
}

let activeController: SixbSharedBrowserClientController | null = null

interface UnavailableScreenModule {
  renderSharedUnavailable(
    container: HTMLElement,
    props: { readonly locale: string; readonly title: string; readonly description: string },
    onError: () => void
  ): void
}

// The project's own screen for a link that opens nothing, from app/shared-unavailable.tsx.
const loadUnavailableScreen: (() => Promise<UnavailableScreenModule>) | null = ${
    hasSharedUnavailable ? '() => import("./shared-unavailable")' : "null"
  }

if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(() => {
    activeController?.dispose()
    activeController = null
  })
}

export function startSharedApp(
  bootstrap: SharedAppBootstrap,
  options: SharedAppStartOptions = {}
): void {
  // A shared link speaks the reader's language: the grant cannot read the project's.
  document.documentElement.lang = browserAppLocale()
  let loadAppStyles = options.loadAppStyles
  activeController?.dispose()
  activeController = null

  let config: SixbBrowserRuntimeConfig
  try {
    config = readSixbBrowserRuntimeConfig({ authEnabled: false })
  } catch {
    renderUnavailable(loadAppStyles)
    return
  }

  const basenameOf = (id: string) => bootstrap.prefix + "/" + encodeURIComponent(id)
  let secret = "secret" in bootstrap ? bootstrap.secret : null
  let grantId = "grantId" in bootstrap ? bootstrap.grantId : ""
  let controller: SixbSharedBrowserClientController | null = null
  let established = false
  let appStylesLoaded = false
  let pending = false

  const connect = (id: string): SixbSharedBrowserClientController => {
    const connected = configureSixbSharedBrowserClient(config, {
      grantId: id,
      // A link revoked or a session expired while the page is open: loading it again finds no
      // session, and shows the unavailable screen.
      onEnded: () => {
        if (established) window.location.reload()
      },
    })
    activeController = connected
    return connected
  }

  const open = async () => {
    if (pending) return
    pending = true
    renderSharedFallback("loading")

    try {
      let session: SixbSharedAccessSession
      if (secret !== null) {
        const exchanged = await exchangeSixbSharedLink(config, secret)
        // A session now exists: a retry resumes it and never sends the secret again.
        secret = null
        grantId = exchanged.grantId
        controller = connect(grantId)
        session = controller.accept(exchanged)
        established = true
        // The link opens its grant's page: the address bar moves there before any page loads.
        if (!showPage(basenameOf(grantId) + pageOf(session.destinationPath))) return
      } else {
        controller ??= connect(grantId)
        session = await controller.getSession()
        established = true
      }

      if (!appStylesLoaded) {
        await loadAppStyles?.()
        loadAppStyles = undefined
        appStylesLoaded = true
      }

      const { startApp } = await import("./app-runtime")
      startApp({ basename: basenameOf(grantId), sharedSession: session })
      // After a start that held: a failed one is retried, and must still find the arrival.
      startSixbActivityCapture()
    } catch (error) {
      if (isRetryableSharedFailure(error)) {
        console.error("[SixbSharedApp] Shared access could not be opened; retry is available.")
        renderSharedFallback("retryable", () => void open())
      } else if (established) {
        // The link opened a session that is still live: project code does not run beside it.
        renderSharedFallback("unavailable")
      } else {
        controller?.dispose()
        if (activeController === controller) activeController = null
        renderUnavailable(loadAppStyles)
      }
    } finally {
      pending = false
    }
  }

  void open()
}

/**
 * Show that the link opens nothing: the project's screen when it has one, Sixb's otherwise, and
 * Sixb's again if the project's cannot load or render.
 */
function renderUnavailable(loadAppStyles?: () => Promise<void>): void {
  const load = loadUnavailableScreen
  if (!load) {
    renderSharedFallback("unavailable")
    return
  }

  const messages = browserAppMessages().shared
  const fallBack = () => renderSharedFallback("unavailable")
  void (async () => {
    await loadAppStyles?.()
    const { renderSharedUnavailable } = await load()
    const root = document.getElementById("root")
    if (!root) return
    root.replaceChildren()
    renderSharedUnavailable(
      root,
      {
        locale: browserAppLocale(),
        title: messages.unavailableTitle,
        description: messages.unavailableDetail,
      },
      fallBack
    )
  })().catch(() => {
    console.error("[SixbSharedApp] The project's unavailable screen could not be shown.")
    fallBack()
  })
}

/**
 * The page a link opens: an artifact's at the part its address names, which stays in the address
 * bar for a reload. Any other page takes nothing from it.
 */
function pageOf(destinationPath: string): string {
  if (!destinationPath.startsWith("/artifacts/")) return destinationPath
  const asked = new URLSearchParams(window.location.search)
  const kept = new URLSearchParams()
  for (const name of ["part", "open"]) {
    const value = asked.get(name)
    if (value) kept.set(name, value)
  }
  return kept.size > 0 ? destinationPath + "?" + kept : destinationPath
}

/** False when it takes a new document: one a browser or an embedding page keeps History from. */
function showPage(path: string): boolean {
  try {
    window.history.replaceState(window.history.state, "", path)
    return true
  } catch {
    preserveSixbActivityArrival()
    window.location.replace(path)
    return false
  }
}

function isRetryableSharedFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true
  return (
    isSixbApiError(error) &&
    (error.status === 408 || error.status === 429 || error.status >= 500)
  )
}

function renderSharedFallback(
  state: "loading" | "retryable" | "unavailable",
  retry?: () => void
): void {
  const root = document.getElementById("root")
  if (!root) return

  const main = document.createElement("main")
  main.setAttribute("role", state === "loading" ? "status" : "alert")
  main.style.cssText =
    "min-height:100dvh;display:flex;flex-direction:column;align-items:center;" +
    "justify-content:center;gap:.75rem;padding:2rem;text-align:center;" +
    "font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"

  const messages = browserAppMessages().shared
  const title = document.createElement("h1")
  title.style.cssText = "margin:0;font-size:1.5rem"
  title.textContent =
    state === "loading"
      ? messages.opening
      : state === "retryable"
        ? messages.retryableTitle
        : messages.unavailableTitle
  const detail = document.createElement("p")
  detail.style.cssText = "margin:0;max-width:32rem"
  detail.textContent =
    state === "loading"
      ? messages.verifying
      : state === "retryable"
        ? messages.retryableDetail
        : messages.unavailableDetail
  main.append(title, detail)

  if (retry) {
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = messages.tryAgain
    button.style.cssText =
      "margin-top:.25rem;padding:.625rem 1rem;border:1px solid currentColor;" +
      "border-radius:.375rem;background:transparent;color:inherit;cursor:pointer;font:inherit"
    button.addEventListener("click", retry, { once: true })
    main.append(button)
  }

  root.replaceChildren(main)
}
`

  const sharedMainPath = join(generatedDir, "shared-main.tsx")
  await writeFileIfChanged(sharedMainPath, sharedMainContent)

  // Generate index.html with static identity and only structural reset rules.
  // Apps own visual styling through app/globals.css.
  const metadataHead = renderMetadataHead(metadata)
  const htmlContent = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    ${options.stylesheetHref ? `<link rel="stylesheet" href="${options.stylesheetHref}" />` : ""}
${metadataHead}
    ${runtimeConfigScript}
    <style>
      * {
        box-sizing: border-box;
      }
      html,
      body,
      #root {
        margin: 0;
        min-height: 100%;
      }
      body,
      #root {
        min-height: 100vh;
        min-height: 100dvh;
      }
      @media (display-mode: standalone) {
        html,
        body {
          overscroll-behavior: none;
        }
      }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./main.tsx"></script>
  </body>
</html>
`

  const htmlPath = join(generatedDir, "index.html")
  await writeFileIfChanged(htmlPath, htmlContent)

  const sharedRuntimeConfigScript = options.apiBaseUrl
    ? renderCustomAppRuntimeScript({
        api: { baseUrl: options.apiBaseUrl },
        auth: { enabled: false },
      })
    : ""
  const sharedHtmlContent = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow, noarchive" />
    <meta name="referrer" content="no-referrer" />
${renderSharedMetadataHead(metadata)}
    ${sharedRuntimeConfigScript}
    <style>
      * { box-sizing: border-box; }
      html, body, #root { margin: 0; min-height: 100%; }
      body, #root { min-height: 100vh; min-height: 100dvh; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script>
      function renderUnavailable() {
        const root = document.getElementById("root")
        if (!root) return
        const main = document.createElement("main")
        main.setAttribute("role", "alert")
        main.style.cssText =
          "min-height:100dvh;display:grid;place-items:center;padding:2rem;text-align:center;" +
          "font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"
        const message = document.createElement("p")
        // Inline and dependency-free: the translations travel with the page.
        const translations = ${JSON.stringify(sharedUnavailableTranslations())}
        const language = (navigator.languages || [navigator.language])
          .map((tag) => String(tag).split("-")[0].toLowerCase())
          .find((tag) => tag in translations)
        document.documentElement.lang = language || "en"
        message.textContent = translations[language || "en"]
        main.append(message)
        root.replaceChildren(main)
      }

      // A link is <prefix>/<secret>; an open link is <prefix>/<grant id><page>. The prefix is /s
      // beside the app's own pages and empty on a share domain. A secret is 22 base62 characters
      // and never holds the "_" every grant id does.
      function consumeBootstrap() {
        const pathname = window.location.pathname
        const prefix = pathname.startsWith("/s/") ? "/s" : ""
        const match = /^\\/([^/]+)(\\/.*)?$/.exec(pathname.slice(prefix.length))
        if (!match) return null
        const segment = match[1]
        if (match[2] === undefined && /^[0-9A-Za-z]{22}$/.test(segment)) {
          // The secret leaves the address bar and its history entry before any other code loads.
          // The query stays: its UTM parameters are how the visit arrived, read once it opens.
          try {
            window.history.replaceState(
              window.history.state,
              "",
              prefix + "/" + window.location.search
            )
          } catch {
            return null
          }
          return { prefix, secret: segment }
        }

        let grantId
        try {
          grantId = decodeURIComponent(segment)
        } catch {
          return null
        }
        if (encodeURIComponent(grantId) !== segment) return null
        return { prefix, grantId }
      }

      async function bootstrapSharedApp() {
        const bootstrap = consumeBootstrap()
        if (!bootstrap) {
          renderUnavailable()
          return
        }

        try {
          const { startSharedApp } = await import("./shared-main.tsx")
          startSharedApp(bootstrap)
        } catch {
          console.error("[SixbSharedApp] Shared application bootstrap failed.")
          renderUnavailable()
        }
      }

      void bootstrapSharedApp()
    </script>
  </body>
</html>
`
  const sharedHtmlPath = join(generatedDir, "shared-index.html")
  await writeFileIfChanged(sharedHtmlPath, sharedHtmlContent)

  return {
    htmlPath,
    mainPath,
    manifestPath,
    runtimePath,
    sharedHtmlPath,
    sharedMainPath,
  }
}

/** The module that renders `app/shared-unavailable.tsx` into a session-less React root. */
function renderSharedUnavailableModule(componentPath: string, stylesheetImports: string): string {
  return `import React from "react"
import { createRoot, type Root } from "react-dom/client"
import type { SharedUnavailableProps } from "@sixb/app"
import SharedUnavailable from ${JSON.stringify(componentPath)}
${stylesheetImports}

interface BoundaryProps {
  readonly onError: () => void
  readonly children: React.ReactNode
}

// A screen that throws gives way to Sixb's own, so a dead link always says what it is.
class Boundary extends React.Component<BoundaryProps, { readonly failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {
    this.props.onError()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

// No provider wraps the screen: it has no session, router, or data client to read the project with.
export function renderSharedUnavailable(
  container: HTMLElement,
  props: SharedUnavailableProps,
  onError: () => void
): void {
  let root: Root | null = null
  const fail = () => {
    setTimeout(() => {
      root?.unmount()
      root = null
      onError()
    })
  }
  root = createRoot(container)
  root.render(
    <Boundary onError={fail}>
      <SharedUnavailable {...props} />
    </Boundary>
  )
}
`
}

function renderSharedMetadataHead(
  metadata: Awaited<ReturnType<typeof resolveAppMetadata>>
): string {
  return [
    `    <title>${escapeHtmlText(metadata.title)}</title>`,
    // The app's name stays here while pages name the tab (`usePageTitle`).
    `    <meta name="application-name" content="${escapeHtmlAttribute(metadata.title)}" />`,
    ...(metadata.description
      ? [`    <meta name="description" content="${escapeHtmlAttribute(metadata.description)}" />`]
      : []),
    `    <meta name="theme-color" content="${escapeHtmlAttribute(metadata.themeColor)}" />`,
  ].join("\n")
}

function renderMetadataHead(metadata: Awaited<ReturnType<typeof resolveAppMetadata>>): string {
  const tags = [
    `    <title>${escapeHtmlText(metadata.title)}</title>`,
    // The app's name stays here while pages name the tab (`usePageTitle`).
    `    <meta name="application-name" content="${escapeHtmlAttribute(metadata.title)}" />`,
    ...(metadata.description
      ? [`    <meta name="description" content="${escapeHtmlAttribute(metadata.description)}" />`]
      : []),
    `    <meta name="theme-color" content="${escapeHtmlAttribute(metadata.themeColor)}" />`,
    // iOS shows a Home Screen app's launch image only with the first; Chrome asks for the second.
    '    <meta name="apple-mobile-web-app-capable" content="yes" />',
    '    <meta name="mobile-web-app-capable" content="yes" />',
    // iOS reads this when the app is added to the Home Screen.
    ...(metadata.statusBar === "under"
      ? ['    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />']
      : []),
    '    <link rel="manifest" href="/app.webmanifest" />',
    ...(metadata.favicon
      ? [`    <link rel="icon" href="${escapeHtmlAttribute(metadata.favicon)}" />`]
      : []),
    ...(metadata.appleTouchIcon
      ? [`    <link rel="apple-touch-icon" href="${metadata.appleTouchIcon}" />`]
      : []),
  ]
  return tags.join("\n")
}

function renderAuthMetadataHead(metadata: Awaited<ReturnType<typeof resolveAppMetadata>>): string {
  const tags = [
    `    <title>${escapeHtmlText(metadata.title)}</title>`,
    ...(metadata.description
      ? [`    <meta name="description" content="${escapeHtmlAttribute(metadata.description)}" />`]
      : []),
    `    <meta name="theme-color" content="${escapeHtmlAttribute(metadata.themeColor)}" />`,
    ...(metadata.favicon && /^(?:https?:|data:)/.test(metadata.favicon)
      ? [`    <link rel="icon" href="${escapeHtmlAttribute(metadata.favicon)}" />`]
      : []),
  ]
  return tags.join("\n")
}

function escapeHtmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&#39;")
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

  await writeFile(path, content, "utf-8")
}

function isFileNotFoundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: unknown }).code === "ENOENT"
  )
}

function relativeTo(from: string, to: string): string {
  let rel = relative(from, to)
  // Ensure it starts with ./ or ../
  if (!rel.startsWith(".")) rel = `./${rel}`
  return rel
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
