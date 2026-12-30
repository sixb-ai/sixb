/**
 * A project's definitions in the folders their files sit in, with names short enough to read down
 * a list: a row leaves out what its kind and its folders already say.
 */
export interface TreeFolder<TItem> {
  /** The folder's own name, such as `gmail`. */
  readonly name: string
  /** Its full path, such as `google/gmail`. */
  readonly path: string
  /** Everything inside it, in subfolders too, in the order the list draws it. */
  readonly all: readonly TreeRow<TItem>[]
  readonly folders: readonly TreeFolder<TItem>[]
  readonly rows: readonly TreeRow<TItem>[]
}

export interface TreeRow<TItem> {
  readonly item: TItem
  readonly name: string
  /** The folder it is alone in, which gets no row of its own: `frankfurter` in front of `usd-rates`. */
  readonly within?: string
}

interface Definition {
  readonly id: string
  readonly folder?: string
}

type Branch<TItem> = Pick<TreeFolder<TItem>, "folders" | "rows">

export function definitionTree<TItem extends Definition>(
  items: readonly TItem[],
  kind: string
): Branch<TItem> {
  return branchOf(items, kind, undefined)
}

function branchOf<TItem extends Definition>(
  items: readonly TItem[],
  kind: string,
  parent: string | undefined
): Branch<TItem> {
  const folders: TreeFolder<TItem>[] = []
  const rows: TreeRow<TItem>[] = []
  const below = new Map<string, TItem[]>()

  for (const item of items) {
    const name = segmentsBelow(item.folder, parent)[0]
    if (name === undefined) {
      rows.push({ item, name: shortName(item, kind) })
      continue
    }
    const inside = below.get(name)
    if (inside) inside.push(item)
    else below.set(name, [item])
  }

  for (const [name, inside] of below) {
    const [only] = inside
    if (inside.length === 1 && only) {
      rows.push(rowAlone(only, kind, parent))
      continue
    }
    const path = parent === undefined ? name : `${parent}/${name}`
    const branch = branchOf(inside, kind, path)
    folders.push({ name, path, ...branch, all: rowsOf(branch) })
  }

  return {
    folders: folders.sort((a, b) => compareNames(a.name, b.name)),
    rows: rows.sort((a, b) => compareNames(fullName(a), fullName(b))),
  }
}

function rowsOf<TItem>(branch: Branch<TItem>): readonly TreeRow<TItem>[] {
  return [...branch.folders.flatMap((folder) => folder.all), ...branch.rows]
}

/** A row outside any folder's, with the folders it is in below `parent` before its name. */
export function rowAlone<TItem extends Definition>(
  item: TItem,
  kind: string,
  parent?: string
): TreeRow<TItem> {
  const name = shortName(item, kind)
  const folders = segmentsBelow(item.folder, parent)
  // `digest/digest.ts` is `digest`, not `digest / digest`.
  const within = folders.filter((folder) => folder !== name).join(" / ")
  return within ? { item, name, within } : { item, name }
}

/** The folders a row sits in below `parent`, for a row shown away from them. */
export function folderPath<TItem extends Definition>(
  row: TreeRow<TItem>,
  parent: string | undefined
): string {
  return segmentsBelow(row.item.folder, parent)
    .filter((folder) => folder !== row.name)
    .join(" / ")
}

/**
 * `sync-github-labels` in `github` is `labels`: its kind and its folders are on the page already. A
 * word of a folder is enough: `business-quotes` in `business-system` is `quotes`.
 */
export function shortName({ id, folder }: Definition, kind: string): string {
  return segmentsBelow(folder, undefined).reduce(
    (name, segment) => withoutPrefix(name, [segment, ...segment.split(/[-._]/)]),
    withoutPrefix(id, [kind])
  )
}

/**
 * `name` without the first of these it starts with, unless that is all it says: `dunning-notice` in
 * a folder `dunning-notice` keeps both words.
 */
function withoutPrefix(name: string, prefixes: readonly string[]): string {
  if (prefixes.includes(name)) return name
  const said = prefixes.find(
    (prefix) => prefix && name.startsWith(prefix) && /^[-._]./.test(name.slice(prefix.length))
  )
  return said === undefined ? name : name.slice(said.length + 1)
}

function segmentsBelow(folder: string | undefined, parent: string | undefined): readonly string[] {
  if (folder === undefined || folder === parent) return []
  return (parent === undefined ? folder : folder.slice(parent.length + 1)).split("/")
}

function fullName(row: TreeRow<unknown>): string {
  return row.within === undefined ? row.name : `${row.within} / ${row.name}`
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

function compareNames(left: string, right: string): number {
  return collator.compare(left, right)
}
