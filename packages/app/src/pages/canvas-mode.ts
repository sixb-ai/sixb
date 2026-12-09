import { useOptionalTheme } from "@sixb/ui/hooks"

/**
 * The mode a built-in canvas draws in: the app's. React Flow marks its root `.light` by default,
 * and the app's light tokens answer to that class, so a canvas left at it draws light in dark mode.
 */
export function useCanvasColorMode(): "light" | "dark" {
  const app = useOptionalTheme()?.resolvedTheme
  if (app) return app

  return typeof document !== "undefined" && document.documentElement.classList.contains("dark")
    ? "dark"
    : "light"
}
