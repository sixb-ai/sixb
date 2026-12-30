/**
 * How the Map arranges a project's object types, as plain functions over what the API lists: an
 * area for each folder, each type under the one it belongs to, names without the words around them
 * already say, and areas that link to each other close by. The same project always gets the same map.
 */
import { humanize } from "../../../section-ui"

/** What the arrangement reads of an object type. */
export interface MapType {
  readonly id: string
  readonly name: string
  readonly folder?: string
  readonly extends?: string
  readonly links: readonly {
    readonly id: string
    readonly name: string
    readonly targetObjectTypeId: string | readonly string[]
    readonly cardinality?: "one" | "many"
  }[]
}

/** One link between two types. A link that may reach several types has an edge for each. */
export interface MapEdge {
  readonly from: string
  /** `undefined` when the link may reach any type. */
  readonly to: string | undefined
  /** The link's name, as words. */
  readonly label: string
  readonly many: boolean
}

/** A type in its area, with the types that belong to it. */
export interface MapNode {
  readonly id: string
  /** The name without what its area and the type above it already say. */
  readonly label: string
  readonly children: readonly MapNode[]
}

/** The types of one folder. */
export interface MapArea {
  /** The folder's own name, or `""` for the types in none. */
  readonly folder: string
  readonly roots: readonly MapNode[]
  /** Types without a link in either direction, listed apart. */
  readonly alone: readonly MapNode[]
  /** Its height on screen, about, to share the areas between columns. */
  readonly height: number
}

export interface OntologyMap {
  readonly areas: readonly MapArea[]
  readonly edges: readonly MapEdge[]
}

// The sizes the map draws at, for an area's height before it is on screen.
const ROW = 27
const AREA_FRAME = 54
const AREA_GAP = 14

/** The type's name as its project wrote it, or its id as words. */
export function mapTypeName(type: Pick<MapType, "id" | "name">): string {
  return type.name && type.name !== type.id ? type.name : humanize(type.id)
}

/** The folder a type's area is named after: the first of its path. */
export function mapFolder(type: Pick<MapType, "folder">): string {
  return type.folder?.split("/")[0] ?? ""
}

export function buildOntologyMap(types: readonly MapType[]): OntologyMap {
  const byId = new Map(types.map((type) => [type.id, type]))
  const edges = edgesOf(types, byId)
  const degree = new Map<string, number>()
  for (const edge of edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1)
    if (edge.to && edge.to !== edge.from) degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1)
  }
  const degreeOf = (id: string) => degree.get(id) ?? 0
  const parents = parentsOf(types, byId, edges, degreeOf)

  const byFolder = new Map<string, MapType[]>()
  for (const type of types) {
    const folder = mapFolder(type)
    const area = byFolder.get(folder)
    if (area) area.push(type)
    else byFolder.set(folder, [type])
  }

  const areas = [...byFolder]
    .map(([folder, members]) => areaOf(folder, members, byId, parents, degreeOf))
    .sort((a, b) => b.size - a.size || compare(a.area.folder, b.area.folder))
    .map(({ area }) => area)
  return { areas, edges }
}

function edgesOf(types: readonly MapType[], byId: ReadonlyMap<string, MapType>): MapEdge[] {
  return types.flatMap((type) =>
    type.links.flatMap((link) => {
      const targets = [link.targetObjectTypeId].flat()
      const label = link.name && link.name !== link.id ? link.name : humanize(link.id)
      const edge = { from: type.id, label, many: link.cardinality === "many" }
      if (targets.includes("*")) return [{ ...edge, to: undefined }]
      return [...new Set(targets)].filter((id) => byId.has(id)).map((to) => ({ ...edge, to }))
    })
  )
}

/**
 * The type each type sits under, in its own area: the one it extends, or else the first it links to
 * one of. A type that neither explains sits under the one that links to it and starts its name, as
 * `ContractVersion` under `Contract`.
 */
function parentsOf(
  types: readonly MapType[],
  byId: ReadonlyMap<string, MapType>,
  edges: readonly MapEdge[],
  degreeOf: (id: string) => number
): ReadonlyMap<string, string> {
  const parents = new Map<string, string>()
  const isUnder = (id: string, ancestor: string) => {
    for (let at: string | undefined = id; at; at = parents.get(at)) if (at === ancestor) return true
    return false
  }

  // The least connected first, so that of two types linking to each other the smaller sits under.
  const ordered = [...types].sort((a, b) => degreeOf(a.id) - degreeOf(b.id) || compare(a.id, b.id))
  for (const type of ordered) {
    const fits = (id: string | undefined): id is string => {
      const other = id === undefined ? undefined : byId.get(id)
      return !!other && mapFolder(other) === mapFolder(type) && !isUnder(other.id, type.id)
    }
    const own = type.links
      .filter((link) => link.cardinality === "one")
      .flatMap((link) => link.targetObjectTypeId)
    const parent =
      [type.extends, ...own].find(fits) ??
      edges.find((edge) => edge.to === type.id && type.id.startsWith(edge.from) && fits(edge.from))
        ?.from
    if (parent) parents.set(type.id, parent)
  }
  return parents
}

function areaOf(
  folder: string,
  members: readonly MapType[],
  byId: ReadonlyMap<string, MapType>,
  parents: ReadonlyMap<string, string>,
  degreeOf: (id: string) => number
): { readonly area: MapArea; readonly size: number } {
  const children = new Map<string, MapType[]>()
  for (const type of members) {
    const parent = parents.get(type.id)
    if (parent) children.set(parent, [...(children.get(parent) ?? []), type])
  }

  const nodeOf = (type: MapType): MapNode => ({
    id: type.id,
    label: members.length === 1 ? mapTypeName(type) : shortName(type, byId, parents),
    children: ordered(children.get(type.id) ?? []),
  })
  // The largest trees first, then the most connected.
  const ordered = (types: readonly MapType[]): MapNode[] =>
    types
      .map(nodeOf)
      .sort(
        (a, b) =>
          sizeOf(b) - sizeOf(a) || degreeOf(b.id) - degreeOf(a.id) || compare(a.label, b.label)
      )

  const tops = ordered(members.filter((type) => !parents.has(type.id)))
  const isAlone = (node: MapNode) =>
    members.length > 1 && degreeOf(node.id) === 0 && node.children.length === 0
  const alone = tops.filter(isAlone)
  const roots = tops.filter((node) => !isAlone(node))

  const rows = members.length - alone.length
  const aloneWidth = alone.reduce((width, node) => width + node.label.length * 6.3 + 14, 0)
  const height =
    members.length === 1
      ? ROW + AREA_GAP
      : AREA_FRAME + rows * ROW + (alone.length > 0 ? 16 + Math.ceil(aloneWidth / 225) * 22 : 0)
  return { area: { folder, roots, alone, height }, size: members.length }
}

function sizeOf(node: MapNode): number {
  return node.children.reduce((size, child) => size + sizeOf(child), 1)
}

/** `Contract Signature Request` as `Signature Request`, under `Contract` or in `contracts`. */
function shortName(
  type: MapType,
  byId: ReadonlyMap<string, MapType>,
  parents: ReadonlyMap<string, string>
): string {
  const words = mapTypeName(type).split(" ")
  const parent = byId.get(parents.get(type.id) ?? "")
  const above = parent ? mapTypeName(parent).split(" ") : []
  const area = mapFolder(type).split(/[-_ ]/).map(singular)

  let skipped = commonStart(words, above)
  // An area's name goes only as a whole, and never leaves part of itself: in `voice-notes`, Voice
  // Note Request is Request, while Voice Note and Voice Call keep their names.
  if (area.length < words.length && commonStart(words, area) === area.length) {
    skipped = Math.max(skipped, area.length)
  }
  const rest = words.slice(Math.min(skipped, words.length - 1)).join(" ")
  return rest.charAt(0).toUpperCase() + rest.slice(1)
}

function commonStart(words: readonly string[], others: readonly string[]): number {
  let count = 0
  while (
    count < words.length &&
    count < others.length &&
    words[count]?.toLowerCase() === others[count]?.toLowerCase()
  ) {
    count++
  }
  return count
}

function singular(word: string): string {
  return word.replace(/ies$/, "y").replace(/s$/, "")
}

/** Whether a link's name says more than the type it reaches: `Person` to Person does not. */
export function linkNameSaysMore(label: string, target: string): boolean {
  const name = label.toLowerCase().replaceAll("-", " ")
  const type = target.toLowerCase().replaceAll("-", " ")
  return name !== type && name !== `${type}s` && !type.endsWith(` ${name}`)
}

/**
 * The areas in `count` columns, those that link to each other close together: a short search from an
 * even split, over how far the links between areas travel and how tall the columns get.
 */
export function arrangeAreas(
  map: OntologyMap,
  types: readonly MapType[],
  count: number
): readonly (readonly MapArea[])[] {
  const { areas } = map
  const areaIndex = new Map(areas.map((area, index) => [area.folder, index]))
  const areaOfType = new Map(types.map((type) => [type.id, areaIndex.get(mapFolder(type)) ?? 0]))

  const between = new Map<string, { a: number; b: number; links: number }>()
  const pull = areas.map(() => 0)
  for (const edge of map.edges) {
    const from = areaOfType.get(edge.from)
    const to = edge.to === undefined ? undefined : areaOfType.get(edge.to)
    if (from === undefined || to === undefined || from === to) continue
    pull[from] = (pull[from] ?? 0) + 1
    pull[to] = (pull[to] ?? 0) + 1
    const [a, b] = from < to ? [from, to] : [to, from]
    const pair = between.get(`${a}:${b}`)
    if (pair) pair.links++
    else between.set(`${a}:${b}`, { a, b, links: 1 })
  }
  const pairs = [...between.values()]
  const heightOf = (area: number) => (areas[area]?.height ?? 0) + AREA_GAP

  const costOf = (columns: readonly (readonly number[])[]): number => {
    const x: number[] = []
    const y: number[] = []
    const heights = columns.map((column, index) => {
      let height = 0
      for (const area of column) {
        x[area] = index
        y[area] = height + heightOf(area) / 2
        height += heightOf(area)
      }
      return height
    })
    const tallest = Math.max(...heights)
    let cost = tallest * 14 + (tallest - Math.min(...heights)) * 3
    for (const { a, b, links } of pairs) {
      const across = Math.abs((x[a] ?? 0) - (x[b] ?? 0))
      const down = Math.abs((y[a] ?? 0) - (y[b] ?? 0))
      cost += links * (across * 260 + down * 0.5)
    }
    return cost
  }

  let columns: number[][] = Array.from({ length: Math.max(1, count) }, () => [])
  const tallestFirst = areas.map((_, index) => index).sort((a, b) => heightOf(b) - heightOf(a))
  const filled = columns.map(() => 0)
  for (const area of tallestFirst) {
    const shortest = filled.indexOf(Math.min(...filled))
    columns[shortest]?.push(area)
    filled[shortest] = (filled[shortest] ?? 0) + heightOf(area)
  }

  let best = columns
  if (columns.length > 1 && areas.length > 1) {
    const random = seededRandom()
    let cost = costOf(columns)
    let bestCost = cost
    for (let step = 0; step < SEARCH_STEPS; step++) {
      const next = columns.map((column) => [...column])
      const from = next[random(next.length)]
      const to = next[random(next.length)]
      if (!from?.length || !to) continue
      const moved = from.splice(random(from.length), 1)
      // Either move an area, or swap it with one of the other column's.
      const swapped = random(2) && to.length ? to.splice(random(to.length), 1) : []
      to.splice(random(to.length + 1), 0, ...moved)
      from.splice(random(from.length + 1), 0, ...swapped)

      const nextCost = costOf(next)
      const warmth = 900 * (1 - step / SEARCH_STEPS) + 1
      if (nextCost < cost || random(1000) < 1000 * Math.exp((cost - nextCost) / warmth)) {
        columns = next
        cost = nextCost
        if (cost < bestCost) {
          best = next
          bestCost = cost
        }
      }
    }
  }

  // The most connected area opens its column.
  return best.map((column) =>
    [...column]
      .sort((a, b) => (pull[b] ?? 0) - (pull[a] ?? 0) || a - b)
      .flatMap((area) => areas[area] ?? [])
  )
}

const SEARCH_STEPS = 9000

/** The same sequence every time, so a project's map never moves between two visits. */
function seededRandom(): (below: number) => number {
  let seed = 20261230
  return (below) => {
    seed = (seed * 48271) % 2147483647
    return seed % below
  }
}

// By code unit, so the map does not depend on the reader's language.
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
