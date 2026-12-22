import type {
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionCommitResult,
} from "../../materialization/model"
import { linkRefKey, objectRefKey, projectionEntityKey } from "../../materialization/refs"
import type {
  IncidentLinkKind,
  MaterializationLinkState,
  MaterializationSession,
  MaterializationStateRequestChunk,
  MaterializationWorkRecord,
  SourceScopeLink,
  StoredSourceRoot,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import { loadState } from "../effective/load-state"
import type { SourceLinkAssertion } from "../effective/resolve"
import { projectionLocks } from "../execution/commit-locks"
import { together } from "../shared/together"
import {
  type BlockedEntry,
  isCardinalityOne,
  linkPlaceClaimKey,
  objectRootKey,
  settleClaims,
  uniqueValueClaimKey,
} from "./claims"
import {
  assertedLinks,
  assertedUniqueValues,
  assertOwnSource,
  linkWork,
  objectWork,
  planLink,
  planLinkRoot,
  planObjectRoot,
  type RootPlan,
} from "./plan-chunk"
import {
  finishSourceCommit,
  lockSourceCommit,
  RolledBackCommit,
  runSourceCommit,
  type SourceCommit,
} from "./source-commit"
import type { DeletedRoot, SourceEntry } from "./source-entries"

/** The commit of some entries. */
export interface ChunkCommit extends SourceCommit {
  /** Takes the root that held a link's place, unless the dataset version may still hold it. */
  readonly displace: (rootKey: string) => DeletedRoot | null
}

export interface ChunkOutcome {
  /** Null when the chunk made no commit: it had nothing left to change, or could not yet. */
  readonly result: ProjectionCommitResult | null
  /** Entries left out because another root holds what they claim. */
  readonly blocked: readonly BlockedEntry<SourceEntry>[]
  /**
   * The objects the chunk takes away, when they have more links than one commit should hold: it
   * applies once those links went (`applyLinks`).
   */
  readonly leaving: readonly OntologyObjectRef[]
  /** How many links went or appeared with their objects. */
  readonly links: number
}

const NOTHING: ChunkOutcome = { result: null, blocked: [], leaving: [], links: 0 }

/**
 * Applies some roots of a dataset version in one commit: what the source asserts of them, the
 * objects and links that follow from it, and their events. It decides from the state it locked, so
 * a root that already is what the version says changes nothing: a run that starts over applies what
 * is left.
 *
 * An object that appears brings the links around it, whoever asserts them, as far as one commit
 * should hold. The others have their links pending, which later commits show.
 *
 * A chunk that closes its run leaves nothing out: when an entry is blocked, or a link has to wait,
 * it rolls back and the run applies the rest first.
 */
export async function applyChunk(
  context: MaterializerContext,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[]
): Promise<ChunkOutcome> {
  // Roots taken from the reading stay this chunk's when its transaction runs again. A chunk that
  // takes one commits: the deletion claims nothing, so nothing can leave it out.
  const displaced = new Map<string, DeletedRoot>()
  const displace = (rootKey: string): DeletedRoot | null => {
    const root = displaced.get(rootKey) ?? chunk.displace(rootKey)
    if (root) displaced.set(rootKey, root)
    return root
  }

  return runSourceCommit(context, chunk, (storage, alone) =>
    applyInTransaction(context, storage, { ...chunk, displace }, entries, alone)
  )
}

async function applyInTransaction(
  context: MaterializerContext,
  storage: MaterializerStorage,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[],
  alone: boolean
): Promise<ChunkOutcome> {
  const { ontology } = storage
  const closes = chunk.sourceWrite.step.kind === "closes"
  const header = await lockSourceCommit(
    storage,
    chunk,
    projectionLocks(
      context.ontology,
      {
        asserted: entries.filter((entry) => entry.kind === "assert"),
        deleted: entries.filter((entry) => entry.kind !== "assert").map((entry) => entry.root),
      },
      alone
    )
  )

  const [session, stored, places] = await together([
    ontology.materializations.begin(header),
    readStoredRoots(context, storage, chunk, entries),
    readPlaces(context, storage, entries),
  ])
  const changed = entries.filter((entry) => changesSource(entry, stored.get(entry.rootKey)))
  if (changed.length === 0 && !closes) throw new RolledBackCommit(NOTHING)
  const placeHolders = ownPlaceHolders(context, chunk, changed, places)

  const { applied, blocked, states } = await planRoots(context, storage, session, chunk, {
    entries: [...changed, ...displacedRoots(chunk, changed, placeHolders)],
    stored,
    placeHolders,
  })
  if (blocked.length > 0 && (closes || applied.length === 0)) {
    throw new RolledBackCommit<ChunkOutcome>({ ...NOTHING, blocked })
  }
  await holdMissingTargets(context, storage, session, { applied, blocked, states })

  const { appearing, leaving } = existenceChanges(applied)
  const incident = await readIncidentLinks(context, storage, session, {
    appearing,
    leaving,
    most: chunk.mostLinks,
  })
  if (!incident) throw new RolledBackCommit<ChunkOutcome>({ ...NOTHING, leaving })
  if (incident.pending.length > 0 && closes) throw new RolledBackCommit(NOTHING)

  const links = await planLinks(context, storage, session, chunk, {
    applied,
    stored,
    states,
    incident: incident.links,
  })
  const work = [
    ...applied.flatMap(({ object }) => (object ? objectWork(context, object) : [])),
    ...links,
  ]
  const written = applied.map(({ entry }) => entry)
  const writes = written
    .filter((entry) => entry.kind === "assert")
    .filter((entry) => stored.get(entry.rootKey)?.assertionsHash !== entry.assertionsHash)
  const deletes = written.filter((entry) => entry.kind === "delete").map((entry) => entry.root)
  if (work.length + writes.length + deletes.length === 0 && !closes) {
    throw new RolledBackCommit<ChunkOutcome>({ ...NOTHING, blocked })
  }

  const linksPending = { added: incident.pending, settled: leaving }
  const result = await finishSourceCommit(context, storage, session, chunk, {
    write: { writes, deletes, linksPending },
    work,
  })
  return { ...NOTHING, result, blocked, links: incident.links.length }
}

/**
 * The live roots among the entries', which the read could not compare or whose links go. A root
 * the source never held needs no reading.
 */
async function readStoredRoots(
  context: MaterializerContext,
  storage: MaterializerStorage,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[]
): Promise<ReadonlyMap<string, StoredSourceRoot>> {
  const roots = entries
    .filter((entry) => entry.kind === "delete" || (entry.kind === "assert" && entry.live !== "new"))
    .map((entry) => entry.root)
  if (roots.length === 0) return new Map()

  const stored = await storage.ontology.sources.readRoots({
    projectId: context.projectId,
    source: chunk.sourceWrite.source,
    roots,
  })
  return new Map(stored.map((root) => [root.rootKey, root]))
}

function changesSource(entry: SourceEntry, stored: StoredSourceRoot | undefined): boolean {
  switch (entry.kind) {
    case "withdraw":
      return true
    case "delete":
      return stored !== undefined
    case "assert":
      return entry.lacksRequired || stored?.assertionsHash !== entry.assertionsHash
  }
}

interface PlannedRoots {
  readonly applied: readonly RootPlan[]
  readonly blocked: readonly BlockedEntry<SourceEntry>[]
  readonly states: ChunkStates
}

/** Committed state the chunk read. */
interface ChunkStates {
  readonly links: readonly MaterializationLinkState[]
  /** Whether each object read exists once the chunk applied, by object key. */
  readonly exists: Map<string, boolean>
}

/** Reads the objects and links the entries decide, and settles which entries apply together. */
async function planRoots(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  chunk: ChunkCommit,
  input: {
    readonly entries: readonly SourceEntry[]
    readonly stored: ReadonlyMap<string, StoredSourceRoot>
    readonly placeHolders: ReadonlyMap<string, string>
  }
): Promise<PlannedRoots> {
  const { entries, stored, placeHolders } = input
  const links = entries.flatMap((entry) => linksOf(entry, stored.get(entry.rootKey)))
  const roots = entries.flatMap(({ root }) => (root.kind === "object" ? [root.ref] : []))
  const rootKeys = new Set(roots.map(objectRefKey))
  const endpoints = distinctBy(
    links.flatMap(({ source, target }) => [source, target]),
    objectRefKey
  ).filter((ref) => !rootKeys.has(objectRefKey(ref)))
  const uniqueValues = distinctBy(
    entries.flatMap((entry) => assertedUniqueValues(context.ontology, entry)),
    uniqueValueClaimKey
  )

  const state = await loadState(context, storage.ontology.materializations, session, {
    ...NO_STATE,
    objects: [...roots, ...endpoints],
    existenceOnly: endpoints,
    links: distinctBy(links, linkRefKey),
    uniqueValues,
  })
  const objects = new Map(state.objects.map((object) => [objectRefKey(object.ref), object]))
  const plans = entries.map((entry) =>
    entry.root.kind === "object"
      ? planObjectRoot(context, chunk, entry, objects.get(objectRefKey(entry.root.ref))!)
      : planLinkRoot(context, entry)
  )

  // A value an edit gives the object shows only once the object is resolved.
  const read = new Set(uniqueValues.map(uniqueValueClaimKey))
  const edited = plans
    .flatMap((plan) => plan.claims)
    .flatMap(({ key, value }) => (value && !read.has(key) ? [value] : []))
  const { uniqueHolders } =
    edited.length === 0
      ? { uniqueHolders: [] }
      : await loadState(context, storage.ontology.materializations, session, {
          ...NO_STATE,
          uniqueValues: edited,
        })

  const valueHolders = [...state.uniqueHolders, ...uniqueHolders].map(
    (holder) => [uniqueValueClaimKey(holder), objectRootKey(holder)] as const
  )
  const { applied, blocked } = settleClaims(plans, new Map([...placeHolders, ...valueHolders]))

  const exists = new Map(
    state.objects.map((object) => [objectRefKey(object.ref), object.effective !== null])
  )
  for (const { object } of applied) {
    if (object) exists.set(objectRefKey(object.state.ref), object.exists)
  }
  return { applied, blocked, states: { links: state.links, exists } }
}

/**
 * A root left out may be the target of a link the chunk asserts, and not exist: the link then waits
 * for whoever creates it. The chunk reads it once more, as the end of a link, so that no commit
 * creates it before the link is there to be found.
 */
async function holdMissingTargets(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  { applied, blocked, states }: PlannedRoots
): Promise<void> {
  const targets = new Set(
    applied
      .flatMap(({ entry }) => [...assertedLinks(entry).values()])
      .flatMap(({ assertion }) => (assertion.kind === "link" ? [assertion.ref.target] : []))
      .map(objectRefKey)
  )
  const missing = blocked
    .flatMap(({ entry: { root } }) => (root.kind === "object" ? [root.ref] : []))
    .filter((ref) => targets.has(objectRefKey(ref)) && !states.exists.get(objectRefKey(ref)))
  if (missing.length === 0) return

  await loadState(context, storage.ontology.materializations, session, {
    ...NO_STATE,
    objects: missing,
    existenceOnly: missing,
  })
}

/** What sources assert in the places the entries' cardinality-one links take. */
async function readPlaces(
  context: MaterializerContext,
  storage: MaterializerStorage,
  entries: readonly SourceEntry[]
): Promise<readonly SourceScopeLink[]> {
  const places = entries.flatMap((entry) => assertedPlaces(context, entry))
  if (places.length === 0) return []

  return storage.ontology.sources.listScopeLinks({
    projectId: context.projectId,
    scopes: distinctBy(places, linkPlaceClaimKey),
  })
}

/** The roots of this source that hold a place the entries take, by claim. */
function ownPlaceHolders(
  context: MaterializerContext,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[],
  places: readonly SourceScopeLink[]
): ReadonlyMap<string, string> {
  if (places.length === 0) return new Map()

  const taken = new Set(
    entries.flatMap((entry) => assertedPlaces(context, entry)).map(linkPlaceClaimKey)
  )
  for (const { source, ref } of places) {
    if (taken.has(linkPlaceClaimKey(ref)))
      assertOwnSource(chunk.source, source, { kind: "link", ref })
  }

  // An object's root holds its own links: only the root of a link gives its place to another.
  if (chunk.sourceWrite.projectionKind !== "link") return new Map()
  return new Map(
    places.map(({ ref }) => [linkPlaceClaimKey(ref), projectionEntityKey({ kind: "link", ref })])
  )
}

function assertedPlaces(context: MaterializerContext, entry: SourceEntry): OntologyLinkRef[] {
  return [...assertedLinks(entry).values()].flatMap(({ assertion }) =>
    assertion.kind === "link" && isCardinalityOne(context.ontology, assertion.ref)
      ? [assertion.ref]
      : []
  )
}

/** The links that give their place to one the entries assert, and that the version cannot keep. */
function displacedRoots(
  chunk: ChunkCommit,
  entries: readonly SourceEntry[],
  placeHolders: ReadonlyMap<string, string>
): DeletedRoot[] {
  const named = new Set(entries.map((entry) => entry.rootKey))
  return [...new Set(placeHolders.values())].flatMap((rootKey) => {
    const root = named.has(rootKey) ? null : chunk.displace(rootKey)
    return root ? [root] : []
  })
}

/** The objects the applied roots bring into existence, and those they take out of it. */
function existenceChanges(applied: readonly RootPlan[]) {
  const objects = applied.flatMap(({ object }) => (object ? [object] : []))
  const refsOf = (exists: boolean) =>
    objects
      .filter((object) => object.exists === exists && (object.state.effective !== null) !== exists)
      .map((object) => object.state.ref)

  return { appearing: refsOf(true), leaving: refsOf(false) }
}

/**
 * The links that appear and go with their objects, whoever asserts them. Null when those that go
 * are more than one commit should hold. Of the objects that appear, the last ones wait for theirs
 * when they do not all fit.
 */
async function readIncidentLinks(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  {
    appearing,
    leaving,
    most,
  }: {
    readonly appearing: readonly OntologyObjectRef[]
    readonly leaving: readonly OntologyObjectRef[]
    readonly most: number
  }
): Promise<{
  readonly links: readonly MaterializationLinkState[]
  readonly pending: readonly OntologyObjectRef[]
} | null> {
  const { materializations } = storage.ontology
  const list = (kind: IncidentLinkKind, objects: readonly OntologyObjectRef[], limit: number) =>
    objects.length === 0
      ? { links: [], next: null }
      : materializations.listIncidentLinks({ session, kind, objects, limit })

  const gone = await list("effective", leaving, most)
  if (gone.next) return null
  const shown = await list("asserted", appearing, Math.max(1, most - gone.links.length))

  const refs = [...gone.links, ...shown.links]
  const { links } =
    refs.length === 0
      ? { links: [] }
      : await loadState(context, materializations, session, { ...NO_STATE, incidentLinks: refs })
  return { links, pending: shown.next ? appearing.slice(shown.next.object) : [] }
}

/**
 * The links that change with the applied roots: those a root asserted or asserts now, and those
 * around the objects that appear or go.
 */
async function planLinks(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  chunk: ChunkCommit,
  input: {
    readonly applied: readonly RootPlan[]
    readonly stored: ReadonlyMap<string, StoredSourceRoot>
    readonly states: ChunkStates
    readonly incident: readonly MaterializationLinkState[]
  }
): Promise<MaterializationWorkRecord[]> {
  const { applied, stored, states, incident } = input
  const asserted = new Map<string, SourceLinkAssertion | null>()
  for (const { entry } of applied) {
    for (const ref of linksOf(entry, stored.get(entry.rootKey))) asserted.set(linkRefKey(ref), null)
    for (const [key, assertion] of assertedLinks(entry)) asserted.set(key, assertion)
  }

  const links = new Map(
    [...states.links, ...incident].map((state) => [linkRefKey(state.ref), state])
  )
  const incidentKeys = new Set(incident.map((state) => linkRefKey(state.ref)))
  await readMissingExistence(context, storage, session, incident, states.exists)

  return [...links].flatMap(([key, state]) => {
    if (!asserted.has(key) && !incidentKeys.has(key)) return []

    const asserts = asserted.get(key)
    if (asserts && state.source) {
      assertOwnSource(chunk.source, state.source.source, { kind: "link", ref: state.ref })
    }

    // What this source asserted of the link goes with its root; what another asserts stays.
    const own = state.source?.source.projectionId === chunk.source.projectionId
    const source = asserts ?? (asserted.has(key) && own ? null : state.source)
    const change = planLink(
      context,
      chunk,
      state,
      source,
      (objectKey) => states.exists.get(objectKey) ?? false
    )
    return change ? linkWork(context, change) : []
  })
}

/**
 * Whether the far ends of the links exist, where the chunk did not read them yet. A link that goes
 * with one end goes whatever the other is.
 */
async function readMissingExistence(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  links: readonly MaterializationLinkState[],
  exists: Map<string, boolean>
): Promise<void> {
  const missing = distinctBy(
    links
      .map(({ ref }) => [ref.source, ref.target])
      .filter((ends) => ends.every((end) => exists.get(objectRefKey(end)) !== false))
      .flat(),
    objectRefKey
  ).filter((ref) => !exists.has(objectRefKey(ref)))
  if (missing.length === 0) return

  const state = await loadState(context, storage.ontology.materializations, session, {
    ...NO_STATE,
    objects: missing,
    existenceOnly: missing,
  })
  for (const { ref, effective } of state.objects) exists.set(objectRefKey(ref), effective !== null)
}

/** The links an entry changes: those its root asserted, and those it asserts now. */
function linksOf(entry: SourceEntry, stored: StoredSourceRoot | undefined): OntologyLinkRef[] {
  const asserted = [...assertedLinks(entry).values()].flatMap(({ assertion }) =>
    assertion.kind === "link" ? [assertion.ref] : []
  )
  const own = entry.root.kind === "link" ? [entry.root.ref] : []
  return distinctBy([...own, ...asserted, ...(stored?.links ?? [])], linkRefKey)
}

const NO_STATE: MaterializationStateRequestChunk = {
  objects: [],
  links: [],
  linkScopes: [],
  points: [],
}

function distinctBy<T>(values: readonly T[], keyOf: (value: T) => string): T[] {
  return [...new Map(values.map((value) => [keyOf(value), value])).values()]
}
