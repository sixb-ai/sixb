import { axis, type Point, planes, project, round } from "./camera"

// One thread runs through the whole stack: it strings the connectors together, rises into the raw
// dataset, crosses the pipeline, rises from the finished row to the quote it becomes, rises again
// to what people use, and goes back down to the system the quote is sent from.

/** A slab of the stack. Its top face is at height 0. */
export const SLAB = { w: 400, d: 200, h: 22, r: 14 }
/** How far apart the layers are, in the picture. */
export const STEP = 178

export type StackLayer = "build" | "model" | "prepare" | "connect"
export const LEVELS: Record<StackLayer, number> = { build: 0, model: 1, prepare: 2, connect: 3 }

/** What the picture shows of the world: from the return thread to the slabs' right corners. */
export const VIEW = { x: -24, y: -128, w: 480, h: 776 }
/** How far the lowest slab's shadow falls below that. */
export const SHADOW = 40

/** Where a rectangle on the first screen falls in the picture's box, for the HTML laid over it. */
export const SCREEN = { x: 16, y: 66, w: 134, h: 108 }
export const APPROVE = { x: 65, y: 82, w: 62, h: 19 }

const percent = (value: number, size: number) => `${round((value / size) * 100)}%`

/** The Approve button, grown to a comfortable size to press. */
export function approveTarget() {
  const [grow, { x, y, w, h }] = [4, APPROVE]
  const [left, top] = project(SCREEN.x + x - grow, SCREEN.y, SCREEN.h - y + grow)
  const { u, v } = planes.front
  return {
    left: percent(left - VIEW.x, VIEW.w),
    top: percent(top - VIEW.y, VIEW.h),
    width: percent((w + grow * 2) * u[0], VIEW.w),
    height: percent((h + grow * 2) * v[1], VIEW.h),
    transform: `skewY(${round((Math.atan2(u[1], u[0]) * 180) / Math.PI)}deg)`,
  }
}

/** A layer and what stands on it, as a CSS polygon over the picture's box. */
export function layerShape(layer: StackLayer) {
  const { w, d, h } = SLAB
  const tall = 44
  const corners = [
    project(0, 0, -h),
    project(0, 0),
    project(0, d, tall),
    project(w, d, tall / 4),
    project(w, d, -h),
    project(w, 0, -h),
  ]
  const level = LEVELS[layer] * STEP
  return `polygon(${corners
    .map(([x, y]) => `${percent(x - VIEW.x, VIEW.w)} ${percent(y + level - VIEW.y, VIEW.h)}`)
    .join(", ")})`
}

/** The height of a slab's right-hand corner, where its name begins. */
export const layerTop = (layer: StackLayer) =>
  percent(project(SLAB.w, SLAB.d)[1] + LEVELS[layer] * STEP - VIEW.y, VIEW.h)

const to = (p: Point) => p.map(round).join(" ")
/**
 * Up to the slab above, ending just behind its front edge: far enough to be hidden, and no
 * further, because a slab that has stepped back is see-through.
 */
const rise = (from: Point) => {
  const along = from[0] / axis.x[0]
  const underside = project(along, 0, -SLAB.h)[1] - STEP
  return `V${round(underside - 13)}`
}

const riser = (x: number, y: number, z = 0) => {
  const from = project(x, y, z)
  return `M${to(from)}${rise(from)}`
}

const BEND = 14
const OUT = -46 // clear of the slabs' left corners
const LANE = 70 // the depth the connectors and the screens stand at
/** The gap after the first cell of the quote's row, on top of the finished dataset. */
export const ROW = { x: 266, y: 99, z: 9 }
const SYNC = 83 // between the first two connectors

const [turnX, turnY] = project(OUT, LANE)
const drop = STEP * 3

const lane = (x: number) => project(x, LANE)
const lower = ([x, y]: Point): Point => [x, y + drop]

export const threads = {
  sync: [
    `M${to(lane(308))}L${to(lane(SYNC + BEND))}`,
    `Q${to(lane(SYNC))} ${to(project(SYNC, LANE, BEND))}${rise(lane(SYNC))}`,
  ].join(""),
  pipeline: `M${to(project(138, ROW.y))}L${to(project(228, ROW.y))}`,
  projection: riser(ROW.x, ROW.y, ROW.z),
  use: riser(250, 150),
  surfaces: `M${to(lane(330))}L${to(lane(16))}`,
  // From the first screen, over the edge of the top slab and down to the first connector.
  writeBack: [
    `M${to(lane(15))}L${to(lane(OUT + BEND))}`,
    `Q${to([turnX, turnY])} ${to([turnX, turnY + BEND])}`,
    `V${round(turnY + drop - BEND)}`,
    `Q${to([turnX, turnY + drop])} ${to(lower(lane(OUT + BEND)))}`,
    `L${to(lower(lane(8)))}`,
  ].join(""),
}

/** Where the name of each step sits, beside its thread. */
export const stepNames = {
  sync: { x: lane(SYNC)[0] + 9, y: -101 },
  projection: { x: project(ROW.x, ROW.y)[0] + 9, y: -70 },
  action: { x: turnX, y: turnY + drop / 2 },
}
