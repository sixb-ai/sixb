import { useDesktop } from "@sixb/client/hooks"
import { useState } from "react"
import type { CustomAppRuntimeConfig, DesktopPlatform } from "../runtime"

/**
 * What people download, where the deployment serves it on the app's own origin: `sixb desktop
 * release` publishes it there.
 */
const INSTALLERS: Readonly<
  Record<DesktopPlatform, { readonly path: string; readonly extension: string }>
> = {
  darwin: { path: "/__sixb/desktop/darwin/install.dmg", extension: "dmg" },
}

export interface DesktopDownload {
  readonly platform: DesktopPlatform
  readonly href: string
  /** Named after the app, as the installed app is. */
  readonly fileName: string
}

interface NavigatorLike {
  readonly userAgent: string
  readonly maxTouchPoints?: number
  readonly userAgentData?: { readonly platform?: string }
}

/** The system this browser runs on, when the desktop app is released for it. */
export function desktopPlatformOf(navigator: NavigatorLike): DesktopPlatform | null {
  const hinted = navigator.userAgentData?.platform
  if (hinted) return hinted === "macOS" ? "darwin" : null
  // An iPad asks for sites as a Mac does, but has a touch screen.
  if (/Macintosh/.test(navigator.userAgent) && (navigator.maxTouchPoints ?? 0) <= 1) {
    return "darwin"
  }
  return null
}

/**
 * The desktop app to offer this browser: one released for its system, and not to someone already
 * in it. The app's server wrote into the page which systems it serves a release for.
 */
export function useDesktopDownload(appName: string): DesktopDownload | null {
  const desktop = useDesktop()
  const [platform] = useState(() =>
    typeof navigator === "undefined" ? null : desktopPlatformOf(navigator)
  )
  if (!platform || desktop || !releasedPlatforms().includes(platform)) return null
  const installer = INSTALLERS[platform]
  return {
    platform,
    href: installer.path,
    fileName: `${appName.replaceAll(/[\\/:*?"<>|]/g, "-").trim() || "Install"}.${installer.extension}`,
  }
}

function releasedPlatforms(): readonly DesktopPlatform[] {
  if (typeof window === "undefined") return []
  const runtime = (window as Window & { __SIXB_RUNTIME__?: Partial<CustomAppRuntimeConfig> })
    .__SIXB_RUNTIME__
  return runtime?.desktop?.platforms ?? []
}
