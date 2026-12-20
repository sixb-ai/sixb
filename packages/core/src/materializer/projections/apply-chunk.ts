import type {
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionCommitResult,
} from "../../materialization/model"
import { linkRefKey, objectRefKey, projectionEntityKey } from "../../materialization/refs"
import type {
  MaterializationLinkState,
  MaterializationSession,
  MaterializationStateRequestChunk,
  MaterializationWorkRecord,
  SourceScopeLink,
  StoredSourceRoot,
  WriteSourceChunkInput,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import { loadState, oneStateRequest } from "../effective/load-state"
import type { SourceLinkAssertion } from "../effective/resolve"
import { withSerializationRetry } from "../execution/commit-lifecycle"
import { projectionLocks } from "../execution/commit-locks"
import { applyStagedWork, stageWorkBounded } from "../execution/work-executor"
import { throwIfAborted } from "../shared/abort"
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
  type ChunkPlanInput,
  linkWork,
  objectWork,
  planLink,
  planLinkRoot,
  planObjectRoot,
  type RootPlan,
} from "./plan-chunk"
import type { DeletedRoot, SourceEntry } from "./source-entries"

/** One commit of a run: what `applyChunk` needs beside the entries. */
export interface ChunkCommit extends ChunkPlanInput {
  readonly sourceWrite: Omit<WriteSourceChunkInput, "writes" | "deletes">
  /** The commit that wrote the source last, which a chunk that writes its record replaces. */
  readonly expectedSourceCommitId: string | null
  readonly signal?: AbortSignal
  /** Locks the run and checks this process still holds it. */
  readonly fence: (storage: MaterializerStorage) => Promise<void>
  /** Takes the root that held a link's place, unless the dataset version may still hold it. */
  readonly displace: (rootKey: string) => DeletedRoot | null
  /** Gives back the roots taken for a chunk that did not commit. */
  readonly giveBack: (roots: readonly DeletedRoot[]) => void
  /** Whether the run can apply the chunk in two halves: a circle of claims only applies whole. */
  readonly divisible: boolean
}

export interface ChunkOutcome {
  /** Null when the chunk had nothing left to change, so it made no commit. */
  readonly result: ProjectionCommitResult | null
  /** Entries left out because another root holds what they claim. */
  readonly blocked: readonly BlockedEntry<SourceEntry>[]
}

/**
 * A chunk that found more links around the objects it creates or deletes than one commit should
 * hold. Its run applies it again in two halves.
 */
export class OversizedChunkError extends Error {
  constructor() {
    super("[Sixb] A projection chunk reaches too many links.")
  }
}

/** Ends a chunk's transaction with nothing written, and says what the chunk found. */
class RolledBackChunk extends Error {
  constructor(readonly outcome: ChunkOutcome) {
    super("[Sixb] A projection chunk changed nothing.")
  }
}

/**
 * Applies some roots of a dataset version in one commit: what the source asserts of them, the
 * objects and links that follow from it, and their events. It decides from the state it locked, so
 * a root that already is what the version says changes nothing: a run that starts over applies what
 * is left.
 *
 * A chunk that closes its run leaves nothing out: when an entry is blocked, it rolls back and the
 * run applies the rest first.
 */
export async function applyChunk(
  context: MaterializerContext,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[]
): Promise<ChunkOutcome> {
  // Roots taken from the reading stay this chunk's when its transaction runs again.
  const displaced = new Map<string, DeletedRoot>()
  const displace = (rootKey: string): DeletedRoot | null => {
    const root = displaced.get(rootKey) ?? chunk.displace(rootKey)
    if (root) displaced.set(rootKey, root)
    return root
  }

  try {
    return await withSerializationRetry(context, ({ alone }) => {
      throwIfAborted(chunk.signal)
      return context.storage.transaction(
        (storage) => applyInTransaction(context, storage, { ...chunk, displace }, entries, alone),
        { isolation: "readCommitted" }
      )
    })
  } catch (error) {
    chunk.giveBack([...displaced.values()])
    if (error instanceof RolledBackChunk) return error.outcome
    throw error
  }
}

async function applyInTransaction(
  context: MaterializerContext,
  storage: MaterializerStorage,
  chunk: ChunkCommit,
  entries: readonly SourceEntry[],
  alone: boolean
): Promise<ChunkOutcome> {
  const { ontology } = storage
  const { commit, sourceWrite } = chunk
  const closes = sourceWrite.step.kind === "closes"
  const header = {
    commit,
    expected: {
      sources:
        sourceWrite.step.kind === "continues"
          ? []
          : [{ source: sourceWrite.source, lastCommitId: chunk.expectedSourceCommitId }],
      objects: [],
      links: [],
      linkScopes: [],
      points: [],
    },
  }

  await together([
    chunk.fence(storage),
    ontology.materializations.lock({
      header,
      ...projectionLocks(
        context.ontology,
        {
          asserted: entries.filter((entry) => entry.kind === "assert"),
          deleted: entries.filter((entry) => entry.kind !== "assert").map((entry) => entry.root),
        },
        alone
      ),
    }),
  ])

  const [session, stored, places] = await together([
    ontology.materializations.begin(header),
    readStoredRoots(context, storage, chunk, entries),
    readPlaces(context, storage, entries),
  ])
  const changed = entries.filter((entry) => changesSource(entry, stored.get(entry.rootKey)))
  if (changed.length === 0 && !closes) throw new RolledBackChunk({ result: null, blocked: [] })
  const placeHolders = ownPlaceHolders(context, chunk, changed, places)

  const { applied, blocked, states } = await planRoots(context, storage, session, chunk, {
    entries: [...changed, ...displacedRoots(chunk, changed, placeHolders)],
    stored,
    placeHolders,
  })
  if (blocked.length > 0 && (closes || applied.length === 0)) {
    throw new RolledBackChunk({ result: null, blocked })
  }

  const links = await planLinks(context, storage, session, chunk, { applied, stored, states })
  const work = [
    ...applied.flatMap(({ object }) => (object ? objectWork(context, object) : [])),
    ...links,
  ]
  const written = applied.map(({ entry }) => entry)
  const writes = written.filter(
    (entry) =>
      entry.kind === "assert" && stored.get(entry.rootKey)?.assertionsHash !== entry.assertionsHash
  )
  const deletes = written.filter((entry) => entry.kind === "delete")
  if (work.length + writes.length + deletes.length === 0 && !closes) {
    throw new RolledBackChunk({ result: null, blocked })
  }

  await together([
    ontology.sources.writeChunk({
      ...sourceWrite,
      writes: writes.filter((entry) => entry.kind === "assert"),
      deletes: deletes.map((entry) => entry.root),
    }),
    stageWorkBounded(context, ontology.materializations, session, work),
  ])
  const eventCount = await applyStagedWork(context, storage, session, {
    projection: true,
    readUniqueValues: true,
    ...(chunk.signal ? { signal: chunk.signal } : {}),
  })
  throwIfAborted(chunk.signal)

  const result: ProjectionCommitResult = {
    kind: "projection",
    commitId: commit.id,
    created: true,
    eventCount,
    committedAt: commit.committedAt,
  }
  await ontology.materializations.finalize({
    session,
    result,
  })
  return { result, blocked }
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

/**
 * The links that change with the applied roots: those a root asserted or asserts now, and every
 * link of an object that appears or disappears, whoever made it.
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
  }
): Promise<MaterializationWorkRecord[]> {
  const { applied, stored, states } = input
  const asserted = new Map<string, SourceLinkAssertion | null>()
  for (const { entry } of applied) {
    for (const ref of linksOf(entry, stored.get(entry.rootKey))) asserted.set(linkRefKey(ref), null)
    for (const [key, assertion] of assertedLinks(entry)) asserted.set(key, assertion)
  }

  const flipped = applied.flatMap(({ object }) =>
    object && object.exists !== (object.state.effective !== null) ? [object.state.ref] : []
  )
  const incident = await readIncidentLinks(context, storage, session, {
    objects: flipped,
    limit:
      chunk.divisible && applied.length > 1
        ? context.batching.projectionChunkLinks
        : Number.POSITIVE_INFINITY,
  })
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

async function readIncidentLinks(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  { objects, limit }: { readonly objects: readonly OntologyObjectRef[]; readonly limit: number }
): Promise<MaterializationLinkState[]> {
  if (objects.length === 0) return []

  const links: MaterializationLinkState[] = []
  for await (const page of storage.ontology.materializations.streamState({
    session,
    requests: oneStateRequest({ ...NO_STATE, incidentObjects: objects }),
    pageRows: context.batching.statePageRows,
  })) {
    links.push(...page.links)
    if (links.length > limit) throw new OversizedChunkError()
  }
  return links
}

/** Whether the far ends of the links exist, where the chunk did not read them yet. */
async function readMissingExistence(
  context: MaterializerContext,
  storage: MaterializerStorage,
  session: MaterializationSession,
  links: readonly MaterializationLinkState[],
  exists: Map<string, boolean>
): Promise<void> {
  const missing = distinctBy(
    links.flatMap(({ ref }) => [ref.source, ref.target]),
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
  incidentObjects: [],
  points: [],
}

function distinctBy<T>(values: readonly T[], keyOf: (value: T) => string): T[] {
  return [...new Map(values.map((value) => [keyOf(value), value])).values()]
}
