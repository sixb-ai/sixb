# Building Apps

An app is a React interface for your Sixb project. Build pages that display your data and let users
interact with your domain model.

## Create a page

Add `app/page.tsx` to your project. Export a React component to serve it at `/`.

File: `app/page.tsx`

```tsx
export default function HomePage() {
  return (
    <main>
      <h1>My app</h1>
      <a href="/invoices">View invoices</a>
    </main>
  )
}
```

Start the development server and open the app URL printed in your terminal:

```bash
bun sixb dev
```

Sixb serves your app alongside the API and rebuilds it when you edit a page or stylesheet. It
configures routing, authentication, and the query client for you. A project without an `app/`
folder still has an app: Home, the agent, and the built-in sections, in the default
[sidebar](#add-a-sidebar).

Until you add `app/page.tsx`, Sixb serves a home page where people ask the project's agent. Without
a configured agent, it shows the app's name. An `app/layout.tsx` with no pages is enough to serve
it.

## Add routes

Each `page.tsx` or `page.ts` defines a route through its default export:

| File | Route |
| --- | --- |
| `app/page.tsx` | `/` |
| `app/invoices/page.tsx` | `/invoices` |
| `app/invoices/[invoiceId]/page.tsx` | `/invoices/:invoiceId` |

Use `[name]` for a dynamic segment and read its value with `useParams`:

File: `app/invoices/[invoiceId]/page.tsx`

```tsx
import { useParams } from "react-router-dom"

export default function InvoicePage() {
  const { invoiceId } = useParams()
  return <h1>Invoice {invoiceId}</h1>
}
```

Use ordinary `<a href="/invoices">` links between pages. Sixb handles client-side navigation for
known app routes. Files and folders beginning with `_` are ignored by routing.

[Shared access](../auth/shared-access.md) reuses these same pages with restricted
permissions. Open a shared URL with `<a href={url}>`, rather than programmatic router navigation.

## Add a layout

An optional `app/layout.tsx` wraps every page; without one, your pages render without a frame. A
project with no `app/` pages and no layout gets the default [sidebar](#add-a-sidebar). A layout in a
subdirectory, such as `app/invoices/layout.tsx`, wraps only that route and its descendants. Layouts
receive `children` and stay mounted while navigating between their pages.

File: `app/layout.tsx`

```tsx
import type { PropsWithChildren } from "react"

export default function RootLayout({ children }: PropsWithChildren) {
  return (
    <>
      <nav>
        <a href="/">Home</a>
        <a href="/invoices">Invoices</a>
      </nav>
      {children}
    </>
  )
}
```

The root layout is also loaded during app generation. Avoid accessing `window` or `document` at
module scope. Set the page title and app icons through [Customization](customization.md). Its
`toolViews` export shows your agent tools in the chat; see
[Show a tool in the chat](../models/tools-and-authorization.md#show-a-tool-in-the-chat).

## Add a sidebar

`AppShell` frames every page with a sidebar: the app's name, **Search**, your navigation, and a
menu for the signed-in user with the [Console](#console), [Settings](#settings), theme switching,
and sign-out. Opening Settings swaps the sidebar for its pages, with a link back; the Console has a
page of its own. When the project has an agent, it waits docked beside every page but Home, the
Console and its own pages. Sixb includes its styles, so it needs no stylesheet of yours.

File: `app/layout.tsx`

```tsx
import { AppShell } from "@sixb/app"
import { FileText, MapPin } from "lucide-react"
import type { PropsWithChildren } from "react"

export default function RootLayout({ children }: PropsWithChildren) {
  return (
    <AppShell
      nav={[
        {
          group: "Operations",
          items: [
            { label: "Quotes", href: "/quotes", icon: FileText },
            { label: "Job sites", href: "/sites", icon: MapPin },
          ],
        },
      ]}
    >
      {children}
    </AppShell>
  )
}
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `nav` | none | Links and groups, or your own sidebar content |
| `brand` | The app's title and icon | Top of the sidebar |
| `header` | `<SearchCommand />` | Content below the brand; pass `null` to remove search |
| `footer` | none | Content above the user menu |
| `userMenu` | `<UserMenu />` | Pass `null` to remove it |
| `agent` | `<AgentDock />` | Beside the app's pages; pass `null` to remove the docked agent |
| `variant`, `collapsible`, `side`, `defaultOpen` | `"inset"`, `"icon"`, `"left"`, `true` | Passed to the `@sixb/ui` sidebar |

The sidebar collapses to icons with ⌘B or the toggle at its foot, so give each nav item an `icon`.
A custom `brand` can show something smaller while collapsed with Tailwind's
`group-data-[collapsible=icon]:` variant.

To build your own sidebar, use the same parts with the `@sixb/ui` sidebar components:
`AppShellProvider`, `Brand`, `NavItems`, `SearchCommand`, `SectionNav`, `UserMenu`, and
`AgentDock`.

| Part | Shows |
| --- | --- |
| `SearchCommand` | A **Search** button, and ⌘K anywhere: your `pages`, Artifacts, every section page the person may open, and objects as they type |
| `SectionNav` | The pages of Settings with a link back while it is open, and its `fallback` everywhere else |
| `UserMenu` | The person, Artifacts, the sections they may open, theme switching, the [desktop app](desktop.md#distribute-it) once it's released, and sign-out. In the desktop app, also an update that's ready |
| `AgentDock` | The project's agent, collapsed beside the page until opened; nothing without an agent |

Wrap your own navigation in `SectionNav` so that opening Settings swaps it for its pages, and keep
your header and footer around it:

```tsx
import { SectionNav, UserMenu } from "@sixb/app"
import { Sidebar, SidebarContent, SidebarFooter } from "@sixb/ui/components"

<Sidebar>
  <SidebarContent>
    <SectionNav fallback={<OperationsNav />} />
  </SidebarContent>
  <SidebarFooter>
    <UserMenu />
  </SidebarFooter>
</Sidebar>
```

Without a `SectionNav`, Settings shows its pages as tabs above the page, so a sidebar with only
`UserMenu` still reaches every page. With authentication off nobody signs in, and the menu's button
reads **Sign-in off**. `useSections()` returns the same sections for drawing your own.

The pages of Settings bring their own margins. If your layout wraps pages in padding or a maximum
width, leave it off while `useCurrentSection()` returns a section. A page of yours that replaces one
of them counts too, so give it margins of its own:

```tsx
const inSection = useCurrentSection() !== null

<main className="min-h-0 flex-1 overflow-y-auto">
  <div className={inSection ? "h-full" : "mx-auto max-w-6xl px-6 py-8"}>{children}</div>
</main>
```

Add your own items to the user menu with `UserMenu.Item`; they appear below the sections:

```tsx
<UserMenu>
  <UserMenu.Item href="/release-notes">Release notes</UserMenu.Item>
</UserMenu>
```

To offer the desktop app outside the user menu, use
[`useDesktopDownload()`](desktop.md#your-own-download-button).

## Know who is signed in

`useCurrentUser()` returns the signed-in user, or `null` when nobody is signed in or authentication
is off: their `id`, `email`, `displayName`, `avatarUrl` and `groupIds`. It is the `user` an
[action's handlers receive](../actions/overview.md#know-who-requested-the-run), so write a rule once,
and use it in both:

```ts
// lib/tickets.ts
import type { CurrentUser, GroupRef, UserRef } from "@sixb/core"
import { managers } from "../security/groups/managers"

interface TicketAccess {
  readonly assignee?: UserRef | null
  readonly team?: GroupRef | null
}

export function mayClose(user: CurrentUser | null, ticket: TicketAccess) {
  if (!user) return false

  return user.is(ticket.assignee) || user.inGroup(ticket.team) || user.inGroup(managers)
}
```

```tsx
const user = useCurrentUser()

{mayClose(user, ticket.properties) && <Button onClick={close}>Close</Button>}
```

Hiding the button protects nothing by itself: call `mayClose(user, target.properties)` in the
action's `.validate()` too.

`useSignOut()` returns a function that signs the user out.

## Settings

Every app includes Settings, built from the same parts, for everyone signed in. Their own pages
are always there; a Project page appears to whoever may do what it is for, by a
[membership policy](../auth/members.md) or a [grant](../auth/authorization.md). A page of your own
at the same path replaces the built-in one: `app/settings/members/page.tsx` replaces Members.

| Group | Page | Path | Shows |
| --- | --- | --- | --- |
| Your account | Personal | `/settings/personal` | Their name (editable unless their identity provider sets it), email and groups, the theme, and where they are signed in |
| Your account | Developers | `/settings/developers` | Their [personal access tokens](../auth/members.md#service-accounts-and-tokens) |
| Your account | Memory | `/settings/memory` | What [the agent remembers](../models/overview.md#it-remembers) of them and of the project, with its history, to correct or delete |
| Project | Members | `/settings/members` | **People**: members and invitations their membership policy covers, by group. **Groups**: who is in each. **Service accounts**: accounts for automation and their tokens. Each tab is for those whose policy lets them invite, edit profiles, assign groups or suspend, or, for Service accounts, holds `serviceAccounts` |
| Project | Usage | `/settings/usage` | This month's [usage limits](../models/usage-and-limits.md), then cost, tokens and every model call for a date range; for those with `can.observe(agent.usage)` |
| Project | Activity | `/settings/activity` | Who [uses the app](activity.md): visits, the pages viewed in them, and each user's active days; for those with `can.observe(project.activity)` |

Changing limits on Usage needs `can.manage(agent.usage)`, and reading other users' conversations
from Activity needs `can.observe(agent.threads)` as well.

Settings needs a signed-in person, so it is absent when authentication is off.

## Console

Every app includes the Console, in the user menu for [those granted it](#choose-who-sees-the-console):
how data reaches the project, what the project models, and the logs its runs write.

It takes the whole window, in place of your layout, so it is the same in every project and needs
nothing from yours. Its sidebar lists every page with how many things it holds and a red mark where
something fails, and leads back to the page the person came from. In a smaller window the sidebar
shows icons, and on a phone it opens from the top bar. ⌘K searches there too. Colors and fonts your `globals.css` sets on `:root` and
`.dark` apply to it.

| Group | Page | Path | Shows |
| --- | --- | --- | --- |
| | Overview | `/console/overview` | What needs attention, what runs now, and the last 24 hours |
| Data | Connectors | `/console/connectors` | Each connector's syncs, and its webhooks and deliveries |
| Data | Syncs | `/console/syncs` | Each sync's runs, with **Sync now** to start one |
| Data | Datasets | `/console/datasets` | Each dataset's rows at any version across the whole page; **Details** shows what writes it, what reads it, its schema, how it is stored, and the run that wrote the version shown and the versions it was computed from. **Storage** lists what each one takes, and whether the lake [cleans up](../datasets/overview.md) |
| Data | Pipelines | `/console/pipelines` | Each pipeline as a canvas of datasets and steps; select a dataset to see its rows, open **Runs** for each run's step results, and **Run now** to start one |
| Data | Projections | `/console/projections` | Which dataset columns fill each object, link, or telemetry field, and its runs |
| Ontology | Object types | `/console/object-types` | Each type with its properties, links and actions, searchable by any of them; **Map** shows them all at once, by folder |
| Ontology | Objects | `/console/objects` | The objects updated last and a card per type; one type's objects, searchable, filtered and sorted, as cards or a table |
| Automation | Workflows | `/console/workflows` | Each workflow as a canvas of its steps, its runs, and **Run workflow** to start one |
| Automation | Actions | `/console/actions` | Each action and how its last 24 hours went, with **Request** to apply one; **All runs** lists every action run, filtered by action and status |
| Automation | Schedules | `/console/schedules` | What starts work, on a timer or on an event: what each one starts, when it is next, and **Run now** |
| | Logs | `/console/logs` | What runs write, as they write it, over bars of the last 24 hours |
| | Branches | `/console/branches` | The [branches next to production](../deployment/branches.md) and their copies of its data: **Open** a preview signed in, delete a copy or a branch |

Each item opens a page under its list, such as `/console/syncs/crm-accounts`. As with Settings, a
page of your own at the same path replaces the built-in one. It opens inside the Console, so wrap it
in any provider of your layout that it needs.

The Console opens on the **Overview**. **Needs attention** lists what failed the last time it ran,
with its error and since when; runs that take much longer than they usually do; and connectors with
an account to reconnect or a webhook that fails. **Running** lists every run under way or queued. An
action's failures are only counted in the last 24 hours, as whoever applied it saw the error.

**Cancel run** stops a sync, a pipeline, a projection or a workflow that is queued or under way, from
the Overview, the list's panel or its own page. It says first what stays of the run's work. See
[Cancel a run](../syncs/overview.md#cancel-a-run).

Connectors, syncs, datasets, pipelines, projections, workflows, actions and schedules are listed by
the folders their files are in, each beside its runs of the last 24 hours. A connector shows the
runs of its syncs and its webhook deliveries, a dataset the runs of what writes it, and a schedule
the runs of what it starts, whatever started them. Filter a list to what is running or failing.
Select a row to open a panel beside the list, with the error, the latest runs and their logs; the
arrow keys go to the next row. The panel is in the address, so a link opens it.

Each run sits with what ran: a sync's on its sync, a pipeline's on its pipeline, a projection's on
its projection and a webhook delivery on its connector. A workflow or action run opens its own page,
such as `/console/workflows/runs/run_123` or `/console/actions/runs/run_456`: its input and output,
each step with what it read and wrote, and its logs. An action run opens from **Actions › All runs**. A step that waits for someone's response links
to its workflow's page, which answers it.

**Logs** follows what runs write, newest first. Click a bar to go to its time. Find searches messages,
fields and ids in every line the project keeps, and the bars and counts follow it. A message a run
repeats is one row, with how many times. Select a line to open its fields, its error's stack, the rest
of its run, and when the last 24 hours had the same message. The panel is in the address, so a link
opens it.

An object type opens its own page, such as `/console/object-types/Deal`: what it inherits and what
extends it, then its properties, vectors, links, actions and the
[projections](../projections/overview.md) that fill it.

**Map** shows every object type at once, in an area for each folder of `ontology/`. A type sits under
the one it extends, or the one it links to in the same folder. Point at a type to see its links. Open
it to see what links to it on one side and what it links to on the other.

Syncs, datasets, projections and object types show where their data comes from: the connector, the
sync, the datasets and pipelines between them, the projection and the object type. A step whose last
run failed is marked. Where several lead to the same place, it follows the first and counts the
others.

A workflow opens as a canvas of its steps, such as `/console/workflows/review-deal`. **Run
workflow** starts one with a form for its input. **Runs** lists its runs; selecting one draws each
step's status on the canvas, and selecting a step shows what it read and wrote. A step waiting for
someone's response shows the form that answers it.

Each page shows what the API lets the person read. Runs follow the grants of what ran, such as
`can.run` on a workflow or `can.apply` on an action. A connector's webhooks and their deliveries
need [`can.manage`](../auth/authorization.md) on the connector, and **Sync now** and **Run now**
need `can.run` on the sync or pipeline, as does cancelling its runs. Cancelling a projection's run
takes `can.manage(project.source)`. Logs need `can.observe(project.logs)`. See
[Authorization](../auth/authorization.md).

To start a sync from your own pages, use `SyncButton`. It turns into **Syncing…** until the run
ends. On a sync of an [OAuth connector](../syncs/overview.md#sync-connected-accounts), it runs every
account the person may run, and its status describes those accounts.

```tsx
import { SyncButton } from "@sixb/app"

<SyncButton sync="crm-accounts" showStatus />
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `sync` | required | The sync's id |
| `showStatus` | `false` | Shows when it last synced, or that it failed, beside the button |
| `variant`, `size` | `"outline"`, `"sm"` | Passed to the `@sixb/ui` button |

## Object pages

Every object has a page at `/objects/:objectTypeId/:primaryId`, such as `/objects/Deal/D-48231`,
whatever section a person can see: its properties, its telemetry live with a trend over time, the
objects it links to and those that link to it, and its type's actions. References to an object
anywhere in the app open its page, inside your layout. As with any built-in page, a page of your own
at the same path replaces it.

Each property's name is marked with where its value comes from: imported by a projection, edited,
or set by telemetry. Selecting it shows the trail behind the value: the edit, who asked for it and
the imported value it replaced, or the projection, the dataset version it applied and the datasets
upstream of it. Steps the person cannot see are only counted. See [Lineage](../objects/lineage.md).

An [artifact a property holds](../ontology/properties.md#reference-an-artifact) shows as a card
with a preview of it, and opens its page, which names the objects it belongs to and leads back to
them. An action or workflow that takes an artifact offers the
artifacts the person can open to choose from, and accepts a pasted link to one.

What the page shows follows the person's grants: `can.view` on the type to read the object, and
`can.apply` on an action to run it. See [Authorization](../auth/authorization.md).

## Show an artifact

`ArtifactViewer` shows an artifact on a page of your own, such as the plan an object holds. It is
the viewer of the artifact's own page: live as people edit it, with its versions, its comments, and
a button to open it full page.

```tsx
import { ArtifactViewer } from "@sixb/app"

const plan = contract.properties.onboardingPlan

{plan ? <ArtifactViewer artifactId={plan.id} className="h-[40rem]" /> : null}
```

| Prop | Default | Purpose |
| --- | --- | --- |
| `artifactId` | required | The artifact, shown at its latest version |
| `className` | none | Sizes the frame, which is `34rem` tall otherwise |
| `defaultEditing` | `false` | Opens editing, as its Edit does, once the person may change it; a canvas opens edited regardless |
| `withoutTitle` | `false` | Leaves the kind and title out of its header, which keeps its actions and editing's controls |
| `inlineOnPhone` | `false` | Shows the viewer on a phone too, instead of the artifact's card |

For an editor built around the artifact, such as a post's video next to the post's details:

```tsx
<ArtifactViewer artifactId={post.properties.edit.id} defaultEditing withoutTitle inlineOnPhone />
```

Editing works as on the artifact's page: Done leaves it, and Edit starts it again. A canvas has
neither: whoever may change it edits it as it opens. Someone who may only read the artifact sees it
without editing. On a phone, a video being edited keeps its picture
under half the screen, so its chapters follow right under it, even for a tall video.

Without `inlineOnPhone`, a phone shows the artifact's card, which opens its page. A person who cannot open the
artifact sees why in its place. Through a
[shared link](../auth/shared-access.md#share-an-objects-artifacts), the visitor follows it live and
comments as a guest, with nothing to edit.

`useSharedGuest()` returns the visitor of a shared link, `{ grantId, destinationPath, id, name? }`,
or `null` for anyone else. Use it to leave out what a visitor cannot open, such as your navigation:

```tsx
import { useSharedGuest } from "@sixb/app"

const guest = useSharedGuest()
if (guest) return <main>{children}</main>
```

### Show its preview

`ArtifactPreview` shows an artifact's picture, as its card in the gallery does, on a card, a row or a
header of your own. Give it the id and a box with a width and a height; it fills the box, from a
thumbnail to the width of a page:

```tsx
import { ArtifactPreview } from "@sixb/app"

const plan = contract.properties.onboardingPlan

{plan ? (
  <a href={`/artifacts/${plan.id}`} className="block w-64 overflow-hidden rounded-xl border">
    <div className="h-32">
      <ArtifactPreview artifactId={plan.id} />
    </div>
    <p className="p-3 text-sm">{contract.properties.name}</p>
  </a>
) : null}
```

It shows every kind of artifact at its latest version: a canvas's boards, the start of a document, a
sheet's first chart or rows, the first slide, the top of a page, a video's poster, or a file's image,
rows or text. A file with no picture, such as a PDF, shows its format, name and size.

The preview is decorative: it takes no clicks or focus, and screen readers skip it. Put it in a link
of your own, with a name beside it. It loads once it nears the screen, so a long list is fine, and
shows a small icon for an artifact that is gone or that the person cannot open. It works the same
through a [shared link](../auth/shared-access.md#share-an-objects-artifacts).

## Choose who sees the Console

The Console is for the people who build and run the project. Grant it with
`can.observe(project.console)` in a [role](../auth/authorization.md):

File: `security/roles/developers.ts`

```ts
import { can, defineRole, every, project } from "@sixb/core"
import { developers } from "../groups/developers"

export const developerAccess = defineRole("developer.access", {
  grantedTo: [developers],
  grants: [can.observe(project.console), can.observe(project.logs), can.run(every.workflow())],
})
```

The grant only opens the Console. Each of its pages shows what the person's other grants allow,
such as `can.observe(project.logs)` for Logs and `can.manage(project.source)` for Branches. Someone without it doesn't see the Console in the
user menu, and its pages say they need access. Object pages stay open either way.

With authentication off nobody is signed in, and the Console is open.

## Add styles

Put app-wide styles in `app/globals.css`. Use plain CSS or your preferred components.

To use the optional `@sixb/ui` components and theme, install Tailwind in your project:

```bash
bun add tailwindcss @tailwindcss/cli
```

Then include the UI stylesheet and your app's source files:

File: `app/globals.css`

```css
@import "@sixb/ui/globals.css";
@source "./**/*.{ts,tsx}";
```

Override theme variables such as `--background`, `--foreground`, and `--primary` after the import.
`--canvas` is what a canvas artifact's boards lie on: by default a step back from `--background`
in light and dark mode. Set it in `:root` and `.dark` to give your canvases their own color.
For agent chat interfaces, use the agent components from `@sixb/app`.

## Add assets

Place images, fonts, and other static files in `app/public/`. Reference them from the root:
`app/public/logo.svg` is available at `/logo.svg`.

## Embed another site

A page frames only what the API serves, where artifacts open. To show another site in an
`<iframe>`, such as a video player or a document viewer, list its origin on the server that serves the app:

File: `.env`

```dotenv
SIXB_APP_FRAME_ORIGINS=https://www.youtube-nocookie.com,https://contoso.sharepoint.com
```

- Give each site's exact origin: scheme, host, and optional port. A wildcard, a path, or a
  scheme alone stops the server at startup.
- List every site the frame loads, including those it redirects to.
- An artifact's frame may navigate to the sites listed here, so list only sites you trust with
  your data.
- Set it wherever `sixb dev` or `sixb serve web` runs, then restart it. A frame
  of a site the list leaves out stays blank, and the browser console names the variable.

Continue with [Querying data](querying-data.md) and [Running actions](actions.md) to connect your
pages to the domain model. See [Deployment](../deployment/overview.md#start-services) when you are
ready to build and serve the app in production.
