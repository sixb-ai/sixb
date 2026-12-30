/** The shapes of the Map's lines, over points already measured on screen. */

export type Point = readonly [x: number, y: number]

/** The lines between a type and the types it links with, ready to draw. */
export interface Wires {
  readonly lines: string
  readonly arrows: string
}

export const noWires: Wires = { lines: "", arrows: "" }

const CORNER = 7

/** A line through the points, its corners rounded. */
export function wirePath(points: readonly Point[]): string {
  const [first, ...rest] = points.filter(
    (point, index) => point[0] !== points[index - 1]?.[0] || point[1] !== points[index - 1]?.[1]
  )
  const last = rest.at(-1)
  if (!first || !last) return ""

  let path = `M${first[0]},${first[1]}`
  let before = first
  for (const [index, corner] of rest.entries()) {
    const after = rest[index + 1]
    if (!after) break
    const into = toward(corner, before)
    const out = toward(corner, after)
    path += `L${into[0]},${into[1]}Q${corner[0]},${corner[1]} ${out[0]},${out[1]}`
    before = corner
  }
  return `${path}L${last[0]},${last[1]}`
}

/** An arrow whose tip touches the point, pointing right or left. */
export function wireArrow([x, y]: Point, points: "right" | "left"): string {
  return `M${x},${y}l${points === "right" ? -6 : 6},-3.5v7z`
}

/** The point a corner starts at, on its way from `from` to `to`: half the way at most. */
function toward(from: Point, to: Point): Point {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1])
  const share = Math.min(CORNER, length / 2) / length
  return [from[0] + (to[0] - from[0]) * share, from[1] + (to[1] - from[1]) * share]
}
