import { useEffect, useRef, useState } from "react"

export type ScenarioPhase =
  | "idle"
  | "ingest"
  | "prepare"
  | "model"
  | "ready"
  | "publishing"
  | "created"

interface ScenarioStep {
  next: ScenarioPhase
  duration: number
  /** When the block on this step's thread sets off, and how long it takes. */
  carrier: { duration: number; delay?: number }
}

// The illustration is a local demonstration; no source-system action is invoked here.
export const scenario = {
  // The page has just opened: the finished picture, still settling into place.
  idle: { next: "ready", duration: 1500, carrier: { duration: 0 } },
  ingest: { next: "prepare", duration: 1500, carrier: { duration: 1500 } },
  prepare: { next: "model", duration: 1300, carrier: { duration: 1300 } },
  model: { next: "ready", duration: 1950, carrier: { duration: 900 } },
  ready: { next: "publishing", duration: 2200, carrier: { duration: 700 } },
  publishing: { next: "created", duration: 3000, carrier: { duration: 1000 } },
  created: { next: "ingest", duration: 2600, carrier: { duration: 0 } },
} satisfies Record<ScenarioPhase, ScenarioStep>

export function useStackScenario() {
  const visual = useRef<HTMLDivElement>(null)
  const remaining = useRef<{ phase: ScenarioPhase; ms: number } | null>(null)
  const [phase, setPhase] = useState<ScenarioPhase>("idle")
  const [inView, setInView] = useState(false)
  const [tabVisible, setTabVisible] = useState(true)
  const [reducedMotion, setReducedMotion] = useState(false)

  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)")
    function updateMotion() {
      setReducedMotion(media.matches)
      if (media.matches) {
        setPhase((current) => {
          if (current === "created") return current
          return current === "publishing" ? "created" : "ready"
        })
      }
    }
    const updateVisibility = () => setTabVisible(!document.hidden)
    updateMotion()
    updateVisibility()
    media.addEventListener("change", updateMotion)
    document.addEventListener("visibilitychange", updateVisibility)
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry?.isIntersecting ?? false),
      { threshold: 0.15 }
    )
    if (visual.current) observer.observe(visual.current)
    return () => {
      observer.disconnect()
      media.removeEventListener("change", updateMotion)
      document.removeEventListener("visibilitychange", updateVisibility)
    }
  }, [])

  const playing = inView && tabVisible && !reducedMotion
  useEffect(() => {
    if (!playing) return
    const transition = scenario[phase]
    // Preserve elapsed time when scrolling away or switching tabs, just as CSS pauses the block on
    // the thread.
    const started = performance.now()
    const timer = setTimeout(
      () => {
        remaining.current = null
        setPhase(transition.next)
      },
      remaining.current?.phase === phase ? remaining.current.ms : transition.duration
    )
    return () => {
      clearTimeout(timer)
      const duration =
        remaining.current?.phase === phase ? remaining.current.ms : transition.duration
      remaining.current = { phase, ms: Math.max(0, duration - (performance.now() - started)) }
    }
  }, [phase, playing])

  // The page opens on the finished picture: the quote is one approval away from being sent.
  const approvable = phase === "ready" || phase === "idle"
  function approve() {
    if (!approvable) return
    remaining.current = null
    setPhase(reducedMotion ? "created" : "publishing")
  }

  return { visual, phase, playing, approvable, approve }
}
