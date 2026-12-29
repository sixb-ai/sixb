import type { Canvas, CanvasItem } from "@sixb/core/artifacts"
import type { ArtifactThemeAttributes } from "../../theme"
import { TONE_COLORS } from "../../tones"
import { approximateBox, type Box, canvasExtent } from "./layout"

/**
 * A canvas drawn small, as a card previews it: boards, embeds, notes, and shapes as their shapes,
 * texts and sections' headings as lines, arrows between what they join, in the app's colors but
 * for the boards and embeds, which take the artifact's own as they do on the canvas. Plain SVG, so
 * a card never loads the board. A board with a picture shows it, up to
 * {@link MAX_PICTURED_BOARDS}: past them, each is a few pixels on a card, and drawn as its shape.
 */
export function CanvasThumbnail({
  canvas,
  pictures = NO_PICTURES,
  theme = NO_THEME,
  weight = 1,
}: {
  readonly canvas: Canvas
  /** Each board's small picture, by board id, for those that have one. */
  readonly pictures?: ReadonlyMap<string, string>
  /** The artifact's own theme, for its boards and embeds alone. */
  readonly theme?: ArtifactThemeAttributes
  /** How much heavier its lines are than on a card, for one drawn smaller than that. */
  readonly weight?: number
}) {
  const view = thumbnailView(canvas)
  const boxes = new Map(
    canvas.items.flatMap((item): [string, Box][] => {
      const box = approximateBox(item)
      return box ? [[item.id, box]] : []
    })
  )
  const stroke = (Math.max(view.width, view.height) / 400) * weight
  const boards = canvas.items.filter((item) => item.type === "board").length
  const pictured = boards <= MAX_PICTURED_BOARDS ? pictures : NO_PICTURES

  return (
    <svg
      viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`}
      preserveAspectRatio="xMidYMid meet"
      className="absolute inset-0 size-full bg-canvas"
      aria-hidden="true"
    >
      {canvas.items.map((item) => (
        <Shape
          key={item.id}
          item={item}
          boxes={boxes}
          stroke={stroke}
          picture={pictured.get(item.id)}
          theme={theme}
        />
      ))}
    </svg>
  )
}

/** What a thumbnail shows of a canvas: all of it, in a margin of a twentieth of its larger side. */
function thumbnailView(canvas: Canvas): Box {
  const extent = canvasExtent(canvas)
  const margin = Math.max(extent.width, extent.height) / 20
  return {
    x: extent.x - margin,
    y: extent.y - margin,
    width: extent.width + margin * 2,
    height: extent.height + margin * 2,
  }
}

/** The space a thumbnail is drawn in, in CSS pixels. */
export interface PaneSize {
  readonly width: number
  readonly height: number
}

/** How large a thumbnail draws a canvas in a pane, against the canvas's own pixels. */
export function thumbnailScale(canvas: Canvas, pane: PaneSize): number {
  const view = thumbnailView(canvas)
  return Math.min(pane.width / view.width, pane.height / view.height)
}

/** The most boards a card draws as their pictures: a hundred would fetch a hundred pictures. */
const MAX_PICTURED_BOARDS = 24

const NO_PICTURES: ReadonlyMap<string, string> = new Map()

const NO_THEME: ArtifactThemeAttributes = {}

function Shape({
  item,
  boxes,
  stroke,
  picture,
  theme,
}: {
  readonly item: CanvasItem
  readonly boxes: ReadonlyMap<string, Box>
  readonly stroke: number
  readonly picture: string | undefined
  readonly theme: ArtifactThemeAttributes
}) {
  const box = boxes.get(item.id)
  const line = "color-mix(in oklab, var(--foreground) 30%, transparent)"
  switch (item.type) {
    case "arrow": {
      const center = (end: typeof item.from) => {
        if (typeof end !== "string") return end
        const target = boxes.get(end)
        return target ? { x: target.x + target.width / 2, y: target.y + target.height / 2 } : null
      }
      const from = center(item.from)
      const to = center(item.to)
      return from && to ? (
        <line
          x1={from.x}
          y1={from.y}
          x2={to.x}
          y2={to.y}
          style={{ stroke: line }}
          strokeWidth={stroke * 1.5}
          strokeDasharray={item.dashed ? `${stroke * 4} ${stroke * 4}` : undefined}
        />
      ) : null
    }
    case "section": {
      // A heading, as the board draws it: a line of its title's length at the top left.
      const height = stroke * 7
      return box && item.title ? (
        <rect
          x={box.x}
          y={box.y}
          width={Math.min(box.width, item.title.length * height * 0.55)}
          height={height}
          rx={height / 2}
          style={{ fill: "color-mix(in oklab, var(--foreground) 55%, transparent)" }}
        />
      ) : null
    }
    case "board":
    case "embed": {
      if (!box) return null

      const edge = "color-mix(in oklab, var(--foreground) 14%, transparent)"
      if (!picture) {
        return (
          <rect
            {...rect(box)}
            rx={stroke * 2}
            className={theme.className}
            style={{ ...theme.style, fill: "var(--card)", stroke: edge }}
            strokeWidth={stroke}
          />
        )
      }

      // The picture from the top at the board's width, as its tile shows it, edged on top.
      return (
        <g className={theme.className} style={theme.style}>
          <rect {...rect(box)} rx={stroke * 2} style={{ fill: "var(--card)" }} />
          <image {...rect(box)} href={picture} preserveAspectRatio="xMidYMin meet" />
          <rect
            {...rect(box)}
            rx={stroke * 2}
            style={{ fill: "none", stroke: edge }}
            strokeWidth={stroke}
          />
        </g>
      )
    }
    case "note":
      // A neutral note is plain paper, edged as a board is.
      return box ? (
        <rect
          {...rect(box)}
          rx={stroke * 3}
          style={
            item.tone === "neutral"
              ? {
                  fill: "var(--card)",
                  stroke: "color-mix(in oklab, var(--foreground) 14%, transparent)",
                }
              : {
                  fill: `color-mix(in oklab, ${TONE_COLORS[item.tone ?? "warning"]} 32%, var(--card))`,
                }
          }
          strokeWidth={item.tone === "neutral" ? stroke : undefined}
        />
      ) : null
    case "shape":
      return box ? (
        <rect
          {...rect(box)}
          rx={item.shape === "rect" ? stroke * 6 : Math.min(box.width, box.height) / 2}
          style={{ fill: "var(--card)", stroke: line }}
          strokeWidth={stroke * 1.2}
        />
      ) : null
    case "text":
      return box ? (
        <rect
          x={box.x}
          y={box.y + box.height * 0.2}
          width={box.width}
          height={box.height * 0.6}
          rx={box.height * 0.3}
          style={{ fill: "color-mix(in oklab, var(--foreground) 55%, transparent)" }}
        />
      ) : null
  }
}

function rect(box: Box) {
  return { x: box.x, y: box.y, width: box.width, height: box.height }
}
