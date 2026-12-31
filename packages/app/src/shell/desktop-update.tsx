import { useDesktop } from "@sixb/client/hooks"
import { SidebarMenuButton, SidebarMenuItem } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { CircleArrowUp } from "lucide-react"
import { useEffect, useState } from "react"
import { useAppMessages } from "../locale"

/**
 * Restarts the desktop app into the update it downloaded. It shows only then, in the app's accent
 * color and with no way to dismiss it: an installed app keeps its bugs until it restarts.
 */
export function DesktopUpdateRow() {
  const messages = useAppMessages().userMenu
  const update = useDesktop()?.update
  const [ready, setReady] = useState(false)
  const [restarting, setRestarting] = useState(false)

  useEffect(() => {
    if (!update) return
    let shown = true
    update.ready().then(
      () => {
        if (shown) setReady(true)
      },
      (error: unknown) => console.error("[SixbApp] Could not learn of an update:", error)
    )
    return () => {
      shown = false
    }
  }, [update])

  if (!update || !ready) return null

  // The row comes back when the person lets the agent finish first, or stays with unsaved changes.
  const restart = () => {
    setRestarting(true)
    update
      .restart()
      .catch((error: unknown) => console.error("[SixbApp] Could not restart to update:", error))
      .finally(() => setRestarting(false))
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        tooltip={messages.restartToUpdate}
        disabled={restarting}
        onClick={restart}
        className={cn(
          "h-10 bg-primary/12 pr-1.5 pl-2.5 font-medium text-sidebar-accent-foreground hover:bg-primary/20 active:bg-primary/20 [&>svg]:text-primary",
          // Among icons it's the solid one.
          "group-data-[collapsible=icon]:bg-primary group-data-[collapsible=icon]:hover:bg-primary/90 group-data-[collapsible=icon]:active:bg-primary/90 group-data-[collapsible=icon]:[&>svg]:text-primary-foreground"
        )}
      >
        <CircleArrowUp />
        <span className="truncate">{messages.updateReady}</span>
        <span className="ml-auto shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs leading-5 font-semibold text-primary-foreground group-data-[collapsible=icon]:hidden">
          {messages.restart}
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}
