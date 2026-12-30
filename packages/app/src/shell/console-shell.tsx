import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { ChevronLeft, PanelLeft } from "lucide-react"
import { type CSSProperties, type ReactNode, useEffect, useState } from "react"
import { Link, useLocation } from "react-router-dom"
import { useAppMessages } from "../locale"
import { consoleCameFrom } from "../sections/console-address"
import { useSectionPages } from "../sections/counts"
import { useRegisterSectionNav } from "../sections/sections"
import { AgentDock, AgentDockButton } from "./agent-dock"
import { AppShellProvider } from "./app-shell"
import { NavItems } from "./nav-items"
import { appName } from "./page-title"
import { PhoneTopBar } from "./phone/top-bar"
import { SearchCommand } from "./search-command"
import { UserMenu } from "./user-menu"

/** From this width the sidebar shows its labels; under it, its icons. */
const WIDE_QUERY = "(min-width: 1200px)"

/**
 * The Console's own frame, around every page under `/console` in place of the project's layout:
 * the same in every project, with nothing to add. Its sidebar is always there, as icons in a
 * smaller window, and on a phone as a drawer opened from the top bar.
 */
export function ConsoleShell({ children }: { readonly children: ReactNode }) {
  // The sidebar lists the pages, so they leave out their own tabs.
  useRegisterSectionNav()
  useThemeRestored()
  const [open, setOpen] = useWideSidebar()

  return (
    <AppShellProvider
      open={open}
      onOpenChange={setOpen}
      style={{ "--sidebar-width": "14.5rem" } as CSSProperties}
    >
      <ConsoleFrame>{children}</ConsoleFrame>
    </AppShellProvider>
  )
}

// Inside the provider, to know whether this is a phone.
function ConsoleFrame({ children }: { readonly children: ReactNode }) {
  const { isMobile } = useSidebar()

  return (
    <>
      <ConsoleSidebar />
      <SidebarInset
        data-console-page=""
        className={cn(
          "min-h-0 overflow-hidden [&_[data-agent-launcher]]:hidden",
          isMobile && "phone-shell"
        )}
        // A phone's way around is the drawer, so the page runs to the bottom of the screen.
        data-tab-bar={isMobile ? "hidden" : undefined}
      >
        <PhoneTopBar
          title="always"
          leading={<MenuButton />}
          trailing={
            <>
              <SearchCommand placement="toolbar" />
              <AgentDockButton placement="toolbar" />
            </>
          }
        />
        <div className="relative flex min-h-0 flex-1">
          <div data-app-scroll className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            {children}
          </div>
          <AgentDock />
        </div>
      </SidebarInset>
    </>
  )
}

function ConsoleSidebar() {
  const { isMobile, setOpenMobile } = useSidebar()
  const { pathname } = useLocation()
  const label = useAppMessages().sections.console.label
  const pages = useSectionPages("console")

  // biome-ignore lint/correctness/useExhaustiveDependencies: opening a page closes the drawer.
  useEffect(() => setOpenMobile(false), [pathname, setOpenMobile])

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <WayBack />
        <div className="flex items-center pl-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:pl-0">
          <span className="mr-auto truncate text-[0.9375rem] leading-8 font-semibold tracking-[-0.01em] group-data-[collapsible=icon]:hidden">
            {label}
          </span>
          {isMobile ? null : (
            <>
              <SearchCommand placement="compact" />
              <AgentDockButton placement="sidebar" />
            </>
          )}
        </div>
      </SidebarHeader>
      <SidebarContent
        className={cn(
          "[&_[data-slot=sidebar-menu-badge]]:font-normal [&_[data-slot=sidebar-menu-badge]]:opacity-60",
          // Rows a thumb can hit.
          isMobile &&
            "[&_[data-slot=sidebar-menu-badge]]:top-2.5 [&_[data-slot=sidebar-menu-button]]:h-10"
        )}
      >
        <NavItems items={pages} />
      </SidebarContent>
      <SidebarFooter>
        <UserMenu />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

/** Back to the app, at the page the person left it on. */
function WayBack() {
  const messages = useAppMessages().sections
  // The frame mounts when the Console opens, and nothing changes where that was from.
  const [href] = useState(consoleCameFrom)
  const label = appName() || messages.back

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton asChild tooltip={label} className="text-sidebar-foreground/70">
          <Link to={href}>
            <ChevronLeft />
            <span>{label}</span>
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

function MenuButton() {
  const { setOpenMobile } = useSidebar()
  const label = useAppMessages().sections.menu
  return (
    <button
      type="button"
      onClick={() => setOpenMobile(true)}
      aria-label={label}
      className="phone-back phone-glass"
    >
      <PanelLeft aria-hidden="true" strokeWidth={1.9} className="ml-0! size-5!" />
    </button>
  )
}

/**
 * The Console follows the person's theme, and a project may have none. Leaving puts back the theme
 * class the document had; a project with a theme then sets its own.
 */
function useThemeRestored() {
  const [wasDark] = useState(() => document.documentElement.classList.contains("dark"))

  useEffect(() => {
    return () => {
      document.documentElement.classList.toggle("dark", wasDark)
    }
  }, [wasDark])
}

/** Open on a wide window, icons on a smaller one, until the person says otherwise. */
function useWideSidebar() {
  const [open, setOpen] = useState(() => window.matchMedia(WIDE_QUERY).matches)

  useEffect(() => {
    const query = window.matchMedia(WIDE_QUERY)
    const follow = () => setOpen(query.matches)
    query.addEventListener("change", follow)
    return () => query.removeEventListener("change", follow)
  }, [])

  return [open, setOpen] as const
}
