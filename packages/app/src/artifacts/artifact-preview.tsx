import { cn } from "@sixb/ui/lib/utils"
import { Fragment, type ReactNode, useLayoutEffect, useRef, useState } from "react"
import { usePreviewTheme } from "./card-content"
import { CanvasPreview, CardPreview, SlideFace } from "./card-preview"
import { ArtifactFrame } from "./frame"
import { PROBLEM_ICONS, useLatestArtifact } from "./held-artifact"
import type { ArtifactKindName } from "./kind-icon"
import { useNearScreen } from "./near-screen"
import { type ArtifactVersion, useArtifactTheme } from "./queries"
import { PageScreen } from "./renderers/page"
import { artifactThemeAttributes } from "./theme"

export interface ArtifactPreviewProps {
  /** The artifact to show, at its latest version: `object.properties.plan.id`. */
  readonly artifactId: string
}

/**
 * An artifact's picture for a page of your own, as its card in the gallery shows it: a canvas's
 * boards, a document's opening, a sheet's first chart or rows, a deck's first slide, the top of a
 * page, a video's poster, or the file itself. It fills the box it is put in, which sizes, rounds
 * and frames it.
 *
 * It reads the artifact once the box nears the screen, and follows it live. One that is gone, or
 * that the reader cannot open, is a quiet mark. It is decorative: it takes no focus or clicks and
 * is not read out, so the link and the title around it say what it is.
 */
export function ArtifactPreview({ artifactId }: ArtifactPreviewProps) {
  const box = useRef<HTMLDivElement | null>(null)
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined")
  useNearScreen(box, "400px 0px", () => setNear(true), !near)
  const { version, problem, loading } = useLatestArtifact(artifactId, near)

  return (
    <div
      ref={box}
      aria-hidden="true"
      className="pointer-events-none relative size-full overflow-hidden bg-card text-left font-normal tracking-normal whitespace-normal text-card-foreground normal-case not-italic select-none"
    >
      {/* Keyed, so another artifact starts afresh: a poster the last one lacked is not its own. */}
      <Fragment key={artifactId}>
        {problem ? (
          <Unavailable problem={problem} />
        ) : version?.outline.kind === "canvas" ? (
          <SharpCanvas version={version} />
        ) : (
          <PreviewPane version={version} kind={version?.outline.kind ?? "file"} loading={loading} />
        )}
      </Fragment>
    </div>
  )
}

/** An artifact with nothing to show: why, as the mark its card has, without words. */
function Unavailable({ problem }: { readonly problem: keyof typeof PROBLEM_ICONS }) {
  const Icon = PROBLEM_ICONS[problem]
  return (
    <span className="absolute inset-0 grid place-items-center bg-muted/40 text-muted-foreground/70">
      <Icon className="size-4" />
    </span>
  )
}

/**
 * What the gallery's card shows of a version in its pane, at any size: a deck's first slide and a
 * page live, and the face of a conversation's card scaled to the pane for the rest.
 */
export function PreviewPane({
  version,
  kind,
  loading,
}: {
  readonly version: ArtifactVersion | undefined
  readonly kind: ArtifactKindName
  readonly loading: boolean
}) {
  if (kind === "slides" && version) return <FirstSlide version={version} />
  if (kind === "page" && version) return <PageScreen version={version} />
  return (
    <ScaledPreview>
      <CardPreview kind={kind} version={version} loading={loading} />
    </ScaledPreview>
  )
}

/**
 * The width a preview is laid out at before it is scaled to the pane: a little wider than a
 * conversation's card, so a gallery card shows a little more of the artifact at a calmer size.
 */
const PREVIEW_WIDTH = 300

/** A pane narrower than this is a thumbnail: laid out narrower, it shows less, at a size that reads. */
const THUMBNAIL_WIDTH = 150
const THUMBNAIL_PREVIEW_WIDTH = 180

/**
 * A preview laid out at a card's width, then scaled to fill the pane, so the gallery shows the
 * face a conversation's card shows, larger, rather than the same type lost in more space.
 */
function ScaledPreview({ children }: { readonly children: ReactNode }) {
  const box = useRef<HTMLDivElement | null>(null)
  const size = useBoxSize(box)
  const width = size && size.width < THUMBNAIL_WIDTH ? THUMBNAIL_PREVIEW_WIDTH : PREVIEW_WIDTH
  const scale = size ? Math.max(size.width, 1) / width : 1
  return (
    <div ref={box} aria-hidden="true" className="absolute inset-0">
      <div
        className="relative origin-top-left"
        style={{ width, height: `${100 / scale}%`, transform: `scale(${scale})` }}
      >
        {children}
      </div>
    </div>
  )
}

/**
 * A canvas with each board pictured as sharply as the pane needs: its small picture is enough on a
 * card, and blurs where one board fills a large pane.
 */
function SharpCanvas({ version }: { readonly version: ArtifactVersion }) {
  const theme = usePreviewTheme(version, "canvas")
  const box = useRef<HTMLDivElement | null>(null)
  const size = useBoxSize(box)
  return (
    <div ref={box} className="absolute inset-0">
      {size ? <CanvasPreview version={version} theme={theme} pane={size} /> : null}
    </div>
  )
}

/** An element's size as it is laid out, before any scaling around it; none until it is measured. */
function useBoxSize(box: { readonly current: HTMLElement | null }) {
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>()
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element
      setSize((last) =>
        last?.width === width && last.height === height ? last : { width, height }
      )
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [box])
  return size
}

/**
 * A deck's real first slide, live in a frame that fills it, on the ground a deck's card sets it
 * on, in the deck's own theme. It fades in over the slide's title, which stays if it never loads.
 * It is as wide as the pane allows, and whole in one that is wider than a gallery card.
 */
function FirstSlide({ version }: { readonly version: ArtifactVersion }) {
  const theme = artifactThemeAttributes(useArtifactTheme(version))
  return (
    <div
      className={cn(
        "absolute inset-0 flex items-center justify-center bg-muted/70 [container-type:size]",
        theme.className
      )}
      style={theme.style}
    >
      <div className="relative aspect-video w-[min(86cqw,156cqh)] overflow-hidden rounded-[5px] bg-background shadow-[0_1px_2px_rgb(0_0_0/0.08),0_6px_18px_rgb(0_0_0/0.08)] ring-1 ring-black/[0.05] dark:ring-white/10">
        <ArtifactFrame
          version={version}
          title={version.title}
          start={{ slide: 1, fill: true }}
          decorative
          fallback={<SlideFace version={version} />}
          className="absolute inset-0"
        />
      </div>
    </div>
  )
}
