import { useDesktop } from "@sixb/client/hooks"
import { useState } from "react"
import type { CustomAppRuntimeConfig, DesktopPlatform } from "../runtime"
import { readDocumentIdentity } from "./brand"

/**
 * What people download, where the deployment serves it on the app's own origin: `sixb desktop
 * release` publishes it there.
 */
const INSTALLERS: Readonly<
  Record<DesktopPlatform, { readonly path: string; readonly extension: string }>
> = {
  darwin: { path: "/__sixb/desktop/darwin/install.dmg", extension: "dmg" },
}

/** The desktop app to offer: `<a href={download.href} download={download.fileName}>`. */
export interface DesktopDownload {
  /** The system it runs on: `"darwin"` is macOS. */
  readonly platform: DesktopPlatform
  readonly href: string
  /** What the browser saves it as: the app's name, such as `Acme Orders.dmg`. */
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
 * The desktop app to offer this browser, for a download button of your own: null until one is
 * released for its system, and inside the desktop app itself. `UserMenu` offers it already.
 */
export function useDesktopDownload(): DesktopDownload | null {
  const desktop = useDesktop()
  // The desktop app takes the name the build wrote into the document, as the brand does.
  const [appName] = useState(() => readDocumentIdentity().title)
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

/** The app's server writes into each page which systems it serves a release for. */
function releasedPlatforms(): readonly DesktopPlatform[] {
  if (typeof window === "undefined") return []
  const runtime = (window as Window & { __SIXB_RUNTIME__?: Partial<CustomAppRuntimeConfig> })
    .__SIXB_RUNTIME__
  return runtime?.desktop?.platforms ?? []
}
