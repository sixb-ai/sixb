import { type CSSProperties, type ReactNode, useId } from "react"
import {
  add,
  axis,
  extrude,
  hull,
  matrix,
  path,
  planes,
  type Point,
  project,
  type Solid,
  times,
} from "./camera"

// What the stack is made of. One light, from the upper left, falls on all of it: a face is
// brightest on top, softer towards the viewer and in shade at the right-hand end.

/** Paper is the stack, blue the model on it; tiles are connectors, plaster objects, screens apps. */
export type Material = "paper" | "blue" | "tile" | "plaster" | "screen"

export const FILTERS = { contact: "stack-contact", cast: "stack-cast", float: "stack-float" }
export const TOP = "stack-top"

const tone = (material: Material, side: "near" | "glint" | "far"): CSSProperties => ({
  stopColor: `var(--stack-${material}-${side})`,
})

function Body({ solid, material }: { solid: Solid; material: Material }) {
  const id = useId().replace(/\W/g, "")
  const { from, to, stops } = solid.shade
  const [, near, far] = stops
  return (
    <>
      <linearGradient
        id={id}
        gradientUnits="userSpaceOnUse"
        x1={from[0].toFixed(2)}
        y1={from[1].toFixed(2)}
        x2={to[0].toFixed(2)}
        y2={to[1].toFixed(2)}
      >
        <stop offset={near.toFixed(4)} style={tone(material, "near")} />
        {/* The rounded corner turns through the light. */}
        <stop offset={(near + (far - near) * 0.42).toFixed(4)} style={tone(material, "glint")} />
        <stop offset={far.toFixed(4)} style={tone(material, "far")} />
      </linearGradient>
      <path d={solid.body} fill={`url(#${id})`} />
    </>
  )
}

/** A block lying down: a slab of the stack, a table, the walls of a building. */
export function Slab({
  x,
  y,
  z = 0,
  w,
  d,
  h,
  r,
  material = "paper",
  children,
}: {
  /** The front-left corner, and the height of the underside. */
  x: number
  y: number
  z?: number
  w: number
  d: number
  h: number
  r: number
  material?: Material
  /** Drawn flat on the top face, from its back-left corner. */
  children?: ReactNode
}) {
  const origin = project(x, y + d, z + h)
  const solid = extrude(planes.top, origin, w, d, r, times(axis.z, -h))
  return (
    <g className={`stack-solid stack-${material}`}>
      <Body solid={solid} material={material} />
      <path className="stack-face" d={solid.face} />
      {children && <g transform={matrix(planes.top, origin)}>{children}</g>}
      <path className="stack-rim" d={solid.rim} />
    </g>
  )
}

/** A sheet standing up and facing the viewer: a screen, a document, a connector. */
export function Sheet({
  x,
  y,
  z = 0,
  w,
  h,
  d,
  r,
  material = "paper",
  children,
}: {
  /** The bottom-left corner of the face. */
  x: number
  y: number
  z?: number
  w: number
  h: number
  /** How thick the sheet is. */
  d: number
  r: number
  material?: Material
  /** Drawn on the face, from its top-left corner. */
  children?: ReactNode
}) {
  const origin = project(x, y, z + h)
  const solid = extrude(planes.front, origin, w, h, r, times(axis.y, d))
  return (
    <g className={`stack-solid stack-${material}`}>
      <Body solid={solid} material={material} />
      <path className="stack-face" d={solid.face} />
      <path className="stack-rim" d={solid.rim} />
      {children && <g transform={matrix(planes.front, origin)}>{children}</g>}
    </g>
  )
}

/** The round foot of an object on the model. */
export function Disc({ x, y, radius, h }: { x: number; y: number; radius: number; h: number }) {
  const size = radius * 2
  return (
    <Slab x={x - radius} y={y - radius} w={size} d={size} h={h} r={radius} material="plaster" />
  )
}

/** Writing on the front edge of a slab, under the thing it names. */
export function EdgeLabel({ x, children }: { x: number; children: string }) {
  return (
    <text className="stack-label" transform={matrix(planes.front, project(x, 0, -15.2))}>
      {children}
    </text>
  )
}

/** What lies on a slab's top face stops at its edge. */
export function Ground({ children }: { children: ReactNode }) {
  return <g clipPath={`url(#${TOP})`}>{children}</g>
}

/**
 * What a standing thing does to the ground: a dark line where the two touch, and a long soft
 * shadow falling away from the light.
 */
export function Shadow({
  x,
  y,
  z = 0,
  w,
  d,
  height,
  circle = false,
}: {
  x: number
  y: number
  z?: number
  w: number
  d: number
  height: number
  circle?: boolean
}) {
  const foot: Point[] = circle
    ? Array.from({ length: 24 }, (_, i) => {
        const angle = (i / 24) * Math.PI * 2
        return [x + (w / 2) * (1 + Math.cos(angle)), y + (d / 2) * (1 + Math.sin(angle))]
      })
    : [
        [x, y],
        [x + w, y],
        [x + w, y + d],
        [x, y + d],
      ]
  const cast = (length: number) =>
    foot.map(([px, py]) => project(px + length * 0.42, py - length * 0.16, z))
  return (
    <g className="stack-shadow">
      <path
        className="stack-cast"
        d={path(hull([...cast(0), ...cast(height)]))}
        filter={`url(#${FILTERS.cast})`}
      />
      <path
        className="stack-contact"
        d={path(hull(cast(0).map((p) => add(p, [0.4, 1]))))}
        filter={`url(#${FILTERS.contact})`}
      />
    </g>
  )
}
