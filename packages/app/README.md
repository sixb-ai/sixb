# @sixb/app

Reusable toolkit for project-specific Sixb apps. It owns custom app route scanning, entry generation, Bun dev serving, production builds, and serving built custom apps in production.

## Installation

```bash
bun add @sixb/app
```

## Public environment variables

Set browser-safe values with the `SIXB_PUBLIC_` prefix:

```dotenv
SIXB_PUBLIC_GOOGLE_MAPS_API_KEY=your-browser-key
```

```ts
import { publicEnv } from "@sixb/app"

const key = publicEnv.SIXB_PUBLIC_GOOGLE_MAPS_API_KEY // string | undefined
```

Values are strings; missing keys return `undefined`. Only prefixed variables are available. Outside
the browser, `publicEnv` is empty. With `sixb dev` and `sixb serve web`, restart the server
after changing values; no rebuild is required.

Public values are visible to every user. Never use `SIXB_PUBLIC_` for backend secrets.

## How It Works

The build pipeline has three stages: **scan**, **codegen**, and **build**.

### 1. Scan

The internal scanner recursively walks `app/` for `page.tsx` (or `page.ts`) files and descendant
`layout.tsx` files. It converts the file tree into nested React Router routes. Files and folders
prefixed with `_`, plus the static `app/public/` tree, are ignored.

```
app/
  page.tsx                -> /
  about/page.tsx          -> /about
  about/layout.tsx        -> wraps /about and its descendants
  remote/[id]/page.tsx    -> /remote/:id
  remote/[id]/layout.tsx  -> wraps /remote/:id and its descendants
```

### 2. Codegen

Two functions generate the entry point files into `.sixb/generated/`:

- **`generateRouteManifest(routes, generatedDir)`** -- writes `routes.ts` with static page and
  layout imports plus native nested `RouteObject` entries. Routes are eager on purpose: project
  apps bundle small, and a single bundle means no loading gap when navigating between pages.
- **`generateAppEntry(projectRoot, generatedDir, options)`** -- writes the ordinary and shared HTML bootstraps, their entry points, one common React route tree, and `app.webmanifest`.

The generated entry also intercepts plain same-origin `<a href="/...">` clicks and routes them client-side, so internal links work like react-router's `<Link>` without authors having to remember it. The interceptor is conservative — modified clicks, `target`/`download`/`rel="external"` anchors, cross-origin URLs, reserved Sixb paths (`/api`, `/auth`, `/ws`, `/docs`, `/s`), and destinations that don't match an app route all keep native browser navigation. `<Link>` remains the idiomatic choice in app code.

If `app/layout.tsx` exists, it is the global wrapper outside the route tree. It can also export a
`metadata` object (`title`, `description`, `favicon`, `themeColor`, and `backgroundColor`). Metadata
is loaded during generation and written into the static HTML and manifest, so it is available
before auth and client startup. The root layout module must therefore be import-safe in Bun: do
not access `window` or `document` at module scope. An `app/globals.css` file is imported
automatically when present.

A descendant `app/**/layout.tsx` wraps only pages at its URL prefix. It receives `children`, can use
React Router hooks such as `useParams`, and stays mounted while navigation remains inside its
subtree. Descendant layout metadata is not read. A layout with no project or framework page below
it creates no route and is not bundled.

### Shared links

A link opens at `/s/:secret` (or a share domain's `/:secret`) and continues at
`/s/:grantId/<destination>`, reusing ordinary pages, layouts, query hooks, and Action mutations.
The shell removes the secret from the address bar and exchanges it for an isolated session before
loading app code or styles. `app/s` is reserved; no separate pages or data hooks are needed.

- Each request is restricted to the Share grant's selected objects, properties, link paths, and Actions.
- Shared sessions exclude uploads, direct object/link/telemetry writes, Action-run listing or files,
  and every WebSocket but the live updates of the artifacts a link reaches.
- Open shared URLs with native `<a href={url}>` links, not programmatic SPA navigation.
- Shared pages are not indexable or installable as a PWA.
- In development, shared pages build on demand and require a browser reload after edits; ordinary
  pages retain HMR.

Add an optional `app/auth.tsx` default export to customize the app's magic-link pages. It receives `AuthExperienceProps` from `@sixb/app` with `signIn`, `checkEmail`, `confirm`, `invalidLink`, and `error` states plus framework-owned actions. Sixb builds it separately, includes `app/globals.css`, and serves it from the API's existing `/auth/*` routes. It is not wrapped by `app/layout.tsx`, and it never owns tokens, cookies, callbacks, or return redirects. When the file is absent, the generic server login remains the fallback.

### Built-in Agent Routes

Custom apps automatically receive the shared Sixb agent chat UI at:

```
/agents
/agents/new/:agentId
/agents/:threadId
```

They come with the built-in pages. Project-authored pages win by exact path: define `app/agents/page.tsx` to replace the gallery, `app/agents/new/[agentId]/page.tsx` to replace the blank chat route, and `app/agents/[threadId]/page.tsx` to replace the thread route.

With them comes a home page at `/` (`HomePage` from `@sixb/app/pages`), served until the project adds `app/page.tsx`. It starts a conversation that continues on `/agents/:threadId`, and shows the app's name when `GET /api/agent` finds no agent the caller may use.

Settings comes the same way: `/settings` and its pages (`personal`, `developers`, `members`, `service-accounts`). Built-in sections are listed in `src/sections/catalog.ts`, which the build reads for routes and the browser reads for navigation. A section page draws its section's pages as tabs unless a `SectionNav` is mounted, which registers itself before paint so the tabs never flash. The Console is a frame of its own: at `/console` and below, the generated `RoutedApp` renders the routes inside `ConsoleShell` (`src/shell/console-shell.tsx`) in place of the project's layout, whose tool views it keeps. `useAtConsole` decides from the address alone, so a page the person may not open says so inside the frame. Who opens what comes from the session: the server reports `access` (the Console for `can.observe(project.console)`, each Settings project page for the policy or grant behind it) and `resolveOpenSections` reads it. Shared links get no sections.

The built-in agent pages and the agent components both live in `@sixb/app` (`src/agent/`). A framework-owned `framework.css` bundle is generated before the app stylesheet and imports normal `@sixb/ui` styles, which means app-level token overrides in `app/globals.css` still apply in the usual way. With a Tailwind `app/globals.css`, the framework's sources and `src/agent/agent.css` join the app's own build instead.

A tool call in a reply renders through one registry (`src/agent/tool-views/`): the project's view of that tool if there is one, else the framework's own view (`bash`, `read`, web results…), else the generic row. The project's views come from the layout's `toolViews` export, read through the same namespace import and handed to every chat by `AgentToolViewsProvider` around the root layout, shared links included.

The routed page uses the same conversation header, history dialog, and new-thread flow as an
embedded agent panel. Applications that want a conversation to move between a full page and an
in-app dock should mount one `AgentSurface` in their shell and derive its `fullPage` presentation
from the route instead of mounting a second chat.

Files and artifacts open beside the conversation in one viewer (`src/artifacts/`), which also
serves each artifact's own page at `/artifacts/:artifactId`. On the routed page the open artifact
lives in `?artifact=&v=&part=`, so reloads and shared links land on it.

### Embedded Agent Panel

Embed the same conversation runtime without changing the page route:

```tsx
import {
  AgentContextProvider,
  AgentPanel,
  agentContext,
  useAgentContext,
} from "@sixb/app"

function InvoicePage({ invoiceId }: { invoiceId: string }) {
  useAgentContext(agentContext.object(Invoice, invoiceId))
  return <InvoiceDetails invoiceId={invoiceId} />
}

function Layout() {
  return (
    <AgentContextProvider>
      <main><InvoicePage invoiceId="inv-123" /></main>
      <aside className="h-[42rem]">
        <AgentPanel />
      </aside>
    </AgentContextProvider>
  )
}
```

`AgentPanel.context` is controlled: when provided, it replaces provider context. `threadId` and
`onThreadChange` similarly opt into controlled thread state.

```tsx
const view = agentContext.appState("invoice-view", {
  label: "Invoice view",
  description: "Current invoice filters and selected tab",
  value: { activeTab, filters },
})

<AgentPanel context={[view]} />
```

Context is visible and removable before send, then stored on that user message. `@` adds authorized
object references explicitly. V1 accepts 12 entries, 16 KB per app-state entry, and 64 KB of app
state per message. Object references identify live data; they do not grant access.

For an assistant that lives beside the app, keep one `AgentSurface` mounted next to the route
outlet:

```tsx
import { AgentSurface } from "@sixb/app"

function AppAssistant() {
  return (
    <AgentSurface
      title="Invoice Assistant"
      launcherLabel="Ask about invoices"
    />
  )
}
```

`AgentSurface` opens as a resizable dock by default and owns its open/closed state, width, and
selected thread. It persists those values in `sessionStorage`: refreshes restore them, while each
browser tab can diverge without changing the app URL. Pass controlled `mode`, `threadId`, or
`dockWidth` props when the host needs to own a value, or `persistenceKey={false}` to disable per-tab
persistence. Documents open in a modeless tabbed canvas over the app area while the dock stays
visible and interactive; hiding the canvas preserves its tabs. Mobile uses a full-screen dock and
modal document overlay. Set `fullPage` from the host's conversation route when that same session
should occupy the main application canvas. Connect `onRequestFullPage` and `onRequestDock` to host
navigation; leaving that route returns the session to its dock without changing the selected
thread.

For a chat with its own layout, build it from the parts these use: `useAgentConversation`,
`Transcript`, `Composer` and the rest are listed in
[Build your own chat](../../docs/models/overview.md#build-your-own-chat).

### Styling and Tailwind

`app/globals.css` is treated as source:

- **Plain CSS** is bundled as-is.
- **Tailwind v4 source** — a file using Tailwind at-rules (`@source`, `@theme`, `@apply`, ...) or importing package CSS such as `@import "@sixb/ui/globals.css"` — is compiled with the project's `@tailwindcss/cli` to `.sixb/generated/app.css`, and the generated entry imports the compiled output. Compilation runs during both dev and build, so `sixb build` alone always produces fresh production CSS, and `dev()` recompiles on `.css`/`.ts`/`.tsx` changes without any userland watcher.

A typical Tailwind + `@sixb/ui` setup is just:

```css
/* app/globals.css */
@import "@sixb/ui/globals.css";
@source "./**/*.{ts,tsx}";
```

Tailwind's source detection is scoped to `app/`, and the CLI is resolved from the project's own dependencies (`bun add tailwindcss @tailwindcss/cli`). If `globals.css` uses Tailwind features but the CLI is missing, dev and build fail with an actionable `[SixbCustomApp]` error.

On a branch, every page opens under a thin bar (`src/shell/branch-banner.tsx`) that writes its height to `--app-top-inset` on the root element. The app's shell leaves room for it; a custom layout that sizes itself to the screen subtracts `var(--app-top-inset, 0px)`.

### 3. Build

`buildApp(options)` runs `Bun.build()` on the generated HTML entry point to produce a minified, browser-targeted bundle with external source maps in `.sixb/dist/app/`. Pass the generated `manifestPath` to copy the framework manifest to the stable output URL. The output directory is build-owned and cleared before each build so stale hashed chunks don't accumulate.

### 4. Serve

`createHandler(options)` serves the built app from `.sixb/dist/app/`, and `createDevMount()` the
dev bundle; `@sixb/server` mounts either on its own `Bun.serve` (see Usage). The page calls the API
on the origin it was opened on, unless `createCustomApp({ apiBaseUrl })` names another: it is
injected into the served HTML so the shell calls that origin with credentials.

Every app and shared page, in development too, carries `frame-src` for the API's origin plus the
sites in `SIXB_APP_FRAME_ORIGINS`, read when the mount is created. That directive is what keeps an
artifact frame's own navigations on those origins (its sandbox already denies popups and top
navigation), so the list takes exact origins only: a wildcard would let an artifact send what it
reads to any site it matches. When the browser refuses an `<iframe>` the page itself rendered, the
generated runtime names the variable in the console; an artifact frame's refused navigation stays
unexplained.

Shared links require the built-in server in V1; static SPA fallbacks and external hosting adapters
are unsupported. It serves the isolated shell with a fresh CSP nonce, `no-store`, `no-referrer`,
and no eager asset loading. App and API must be same-site (`SameSite=Strict` cookies).

## Usage

The `sixb` CLI drives this; most projects never call it directly:

```typescript
import { createCustomApp } from "@sixb/app/server"

import { createSixbServer } from "@sixb/server"

const app = await createCustomApp({ rootDir: process.cwd() })

// `sixb dev`: the dev bundle, with hot reload. Stop it after the server.
const dev = await app.createDevMount()
createSixbServer({ host, browser, webApp: dev })

// `sixb build`, then `sixb serve web`: the built app.
await app.build({ outdir: ".sixb/dist/app" })
createSixbServer({ host, browser, webApp: await app.createHandler({ outdir: ".sixb/dist/app" }) })
```

Either mount answers every path the API does not: the page calls the API on its own origin.

The low-level pipeline (`scanPages`, `generateRouteManifest`, `generateAppEntry`,
`buildApp`) is internal — `createCustomApp` composes it. Only the surface above is
exported.

## Public Assets

Static files in `app/public/` are served at root-relative paths:

- `app/public/logo.svg` serves at `/logo.svg`
- `app/public/models/macbook.glb` serves at `/models/macbook.glb`

In dev mode the Bun server serves them directly; in production they are copied into `.sixb/dist/app/`.

Custom apps are PWAs by default. Sixb owns `/app.webmanifest`, emits `display: "standalone"`, and recognizes these optional files in `app/public/`:

| File | Purpose |
| --- | --- |
| `favicon.svg` | Browser favicon and manifest fallback |
| `icon-192.png` | 192x192 install icon |
| `icon-512.png` | 512x512 install icon |
| `icon-maskable-512.png` | 512x512 adaptive icon with artwork in the 80% safe zone |
| `apple-touch-icon.png` | 180x180 opaque iOS Home Screen icon |

A file at `app/public/app.webmanifest` is ignored because the generated manifest is framework-owned. The manifest is served with `no-cache`; fixed-name public icons are not given immutable caching. In standalone mode Sixb suppresses root overscroll without hiding overflow or preventing normal document scrolling.

## Exports

Three entries, split by where the code runs:

| Entry | Runs in | Exports |
| --- | --- | --- |
| `@sixb/app` | The browser, and Bun when the build imports `app/layout.tsx` | `AppMetadata`, `publicEnv`, the auth experience props, the shell (`AppShell`, `AppShellProvider`, `Brand`, `NavItems`, `SectionNav`, `UserMenu`), `useCurrentUser`, `useSignOut` and `useSections`, and the agent components, context and hooks |
| `@sixb/app/agent` | Any React renderer, React Native included | The agent conversation without its screens: `useAgentConversation`, and the pieces it composes (`threadQueryOptions`, `useThreadStream`, the pending-send store, `presentActiveTurn`, `conversationMessages`, `conversationTurn`). It imports no DOM, which `tests/agent-entry.test.ts` checks |
| `@sixb/app/server` | Bun only, for the `sixb` CLI | `createCustomApp(options)` |

The generated entry also imports `@sixb/app/pages` (the built-in agent, Home and section pages,
and the provider that carries `visibility`) and `@sixb/app/locale`. App code should use
`@sixb/app`.
