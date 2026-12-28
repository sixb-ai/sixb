// The camera the stack is seen through. It is orthographic, so every flat face is an exact affine
// picture of itself: text, logos and rounded corners are drawn flat and placed with one matrix.
//
// World axes: x runs along a slab's long edge, y runs away from the viewer, z is up. One unit is
// one unit of the SVG's viewBox along an axis seen square on.

export type Point = readonly [x: number, y: number]

const yaw = (24 * Math.PI) / 180
const pitch = (29 * Math.PI) / 180

export const axis = {
  x: [Math.cos(yaw), Math.sin(yaw) * Math.sin(pitch)],
  y: [Math.sin(yaw), -Math.cos(yaw) * Math.sin(pitch)],
  z: [0, -Math.cos(pitch)],
} as const satisfies Record<string, Point>

export const add = (a: Point, b: Point): Point => [a[0] + b[0], a[1] + b[1]]
export const times = (a: Point, k: number): Point => [a[0] * k, a[1] * k]
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1]
export const round = (n: number) => Math.round(n * 100) / 100

/** Where a point of the world lands in the picture. */
export function project(x: number, y: number, z = 0): Point {
  return [
    x * axis.x[0] + y * axis.y[0] + z * axis.z[0],
    x * axis.x[1] + y * axis.y[1] + z * axis.z[1],
  ]
}

/** A flat face: its local u and v directions as they appear in the picture. */
export interface Plane {
  u: Point
  v: Point
}
export const planes = {
  /** Lying down, v towards the viewer. */
  top: { u: axis.x, v: times(axis.y, -1) },
  /** Standing, facing the viewer, v down. */
  front: { u: axis.x, v: times(axis.z, -1) },
  /** Standing, the right-hand end, u away from the viewer and v down. */
  side: { u: axis.y, v: times(axis.z, -1) },
} as const satisfies Record<string, Plane>

/** The SVG transform that lays a flat drawing on a face whose corner sits at `origin`. */
export function matrix({ u, v }: Plane, origin: Point) {
  const values = [u[0], u[1], v[0], v[1], origin[0], origin[1]]
  return `matrix(${values.map((n) => Math.round(n * 1e4) / 1e4).join(" ")})`
}

export const path = (points: readonly Point[], close = true) =>
  `M${points.map((p) => p.map(round).join(" ")).join("L")}${close ? "Z" : ""}`

const KAPPA = 0.5522847498
/**
 * How far short of where a solid turns away its lit edge stops, in radians. The line is centred on
 * the edge, so it stops where half its width still lies on the solid: sooner on a tighter corner.
 */
const ease = (r: number) => Math.acos(1 - Math.min(0.55 / r, 0.5))

/** A rounded rectangle on a face, as one closed path in picture coordinates. */
function roundedRect({ u, v }: Plane, origin: Point, w: number, h: number, r: number) {
  const at = (x: number, y: number) =>
    add(origin, add(times(u, x), times(v, y)))
      .map(round)
      .join(" ")
  const k = r * (1 - KAPPA)
  return [
    `M${at(r, 0)}L${at(w - r, 0)}`,
    `C${at(w - k, 0)} ${at(w, k)} ${at(w, r)}L${at(w, h - r)}`,
    `C${at(w, h - k)} ${at(w - k, h)} ${at(w - r, h)}L${at(r, h)}`,
    `C${at(k, h)} ${at(0, h - k)} ${at(0, h - r)}L${at(0, r)}`,
    `C${at(0, k)} ${at(k, 0)} ${at(r, 0)}Z`,
  ].join("")
}

export interface Solid {
  /** The face the viewer sees square on. */
  face: string
  /** Everything the solid covers. Its shading is a plain linear gradient, see `shade`. */
  body: string
  /** The edge between the face and the sides, where it catches the light. */
  rim: string
  shade: { from: Point; to: Point; stops: [first: number, firstEnd: number, last: number] }
}

/**
 * A rounded rectangle pushed straight back by `depth`.
 *
 * Every line along `depth` has the same normal, so it has the same brightness: the shading of the
 * sides, corners included, is exactly a linear gradient across that direction. `stops` are where
 * the first side begins and ends and where the second one begins; the rounded corner is between.
 */
export function extrude(
  plane: Plane,
  origin: Point,
  w: number,
  h: number,
  r: number,
  depth: Point
): Solid {
  const back = add(origin, depth)
  const length = Math.hypot(...depth)
  // Across the push, pointing right.
  const sign = depth[1] > 0 ? 1 : -1
  const across: Point = [(sign * depth[1]) / length, (-sign * depth[0]) / length]
  const g: Point = [dot(across, plane.u), dot(across, plane.v)]
  const norm = Math.hypot(...g)
  const reach: Point = [(g[0] / norm) * r, (g[1] / norm) * r]
  const at = (from: Point, x: number, y: number) =>
    add(from, add(times(plane.u, x), times(plane.v, y)))
  // The two points where the outline turns away from the viewer.
  const [lowY, highY] = g[1] < 0 ? [h - r, r] : [r, h - r]
  const start = (from: Point) => at(from, r - reach[0], lowY - reach[1])
  const end = (from: Point) => at(from, w - r + reach[0], highY + reach[1])

  // The side seen first runs along the edge nearest the push, the second along the right edge.
  const edge = g[1] < 0 ? h : 0
  const corner = g[1] < 0 ? h - r : r
  const a = dot(start(origin), across)
  const span = dot(end(origin), across) - a
  const stop = (x: number, y: number) => (dot(at(origin, x, y), across) - a) / span

  // Quarter turns are measured from the plane's own axes, so a corner may be entered part-way.
  const facing = g[1] < 0 ? Math.PI / 2 : -Math.PI / 2
  const sweep = g[1] < 0 ? -ease(r) : ease(r)
  const from = Math.atan2(-reach[1], -reach[0]) + sweep
  const till = Math.atan2(reach[1], reach[0]) - sweep
  const arc = (cx: number, cy: number, a0: number, a1: number) => {
    const turn = Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0))
    const k = (4 / 3) * Math.tan(turn / 4) * r
    const on = (angle: number, off: number) =>
      at(
        origin,
        cx + Math.cos(angle) * r - Math.sin(angle) * off,
        cy + Math.sin(angle) * r + Math.cos(angle) * off
      )
        .map(round)
        .join(" ")
    return `L${on(a0, 0)}C${on(a0, k)} ${on(a1, -k)} ${on(a1, 0)}`
  }
  return {
    face: roundedRect(plane, origin, w, h, r),
    body: [
      roundedRect(plane, back, w, h, r),
      roundedRect(plane, origin, w, h, r),
      // Same winding as the outlines, so the three parts read as one shape.
      path(
        g[1] < 0
          ? [start(origin), end(origin), end(back), start(back)]
          : [start(back), end(back), end(origin), start(origin)]
      ),
    ].join(""),
    rim: [
      arc(r, lowY, from, facing).replace("L", "M"),
      arc(w - r, corner, facing, 0),
      arc(w - r, highY, 0, till),
    ].join(""),
    shade: {
      from: start(origin),
      to: add(start(origin), times(across, span)),
      stops: [stop(r, edge), stop(w - r, edge), stop(w, corner)],
    },
  }
}

/** The outline around a set of points. */
export function hull(points: readonly Point[]) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const half = (list: readonly Point[]) => {
    const chain: Point[] = []
    for (const p of list) {
      while (chain.length > 1) {
        const [a, b] = [chain.at(-2)!, chain.at(-1)!]
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break
        chain.pop()
      }
      chain.push(p)
    }
    return chain.slice(0, -1)
  }
  return [...half(sorted), ...half([...sorted].reverse())]
}

/** A path on the ground through the given corners, each one turned with radius `r`. */
export function route(points: readonly (readonly [number, number])[], r: number, z = 0) {
  const at = (p: Point) => project(p[0], p[1], z).map(round).join(" ")
  return points
    .map((p, i) => {
      const before = points[i - 1]
      const after = points[i + 1]
      if (!before) return `M${at(p)}`
      if (!after) return `L${at(p)}`
      const towards = (q: Point) => {
        const d = Math.hypot(q[0] - p[0], q[1] - p[1])
        const s = Math.min(r, d / 2) / d
        return (k: number): Point => [p[0] + (q[0] - p[0]) * s * k, p[1] + (q[1] - p[1]) * s * k]
      }
      const [from, to] = [towards(before), towards(after)]
      return `L${at(from(1))}C${at(from(1 - KAPPA))} ${at(to(1 - KAPPA))} ${at(to(1))}`
    })
    .join("")
}
