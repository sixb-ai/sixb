import { cn } from "@sixb/ui/lib/utils"
import type { ReactNode } from "react"

/** What an action of the header came to, as a line right under it, over the artifact. */
export function HeaderStatus({
  failed = false,
  className,
  children,
}: {
  readonly failed?: boolean
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span
      role="status"
      className={cn(
        "absolute inset-x-0 top-full z-10 border-b border-border/60 bg-background px-4 py-2 text-[13px] animate-in fade-in-0 duration-200",
        failed ? "text-destructive" : "text-muted-foreground",
        className
      )}
    >
      {children}
    </span>
  )
}
