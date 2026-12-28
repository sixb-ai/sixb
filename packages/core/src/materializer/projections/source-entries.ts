import { createHash } from "node:crypto"
import { assertJsonValue, compareStrings, stableJsonStringify } from "../../json"
import { MaterializationValidationError } from "../../materialization/errors"
import type {
  OntologyObjectRef,
  ProjectionEntityRef,
  ProjectionSourceAssertion,
  ProjectionSourceDeletion,
  ProjectionSourceEntry,
  ProjectionSourceRef,
} from "../../materialization/model"
import { projectionEntityKey } from "../../materialization/refs"
import { isFactProperty } from "../../ontology/validation"
import type { ProjectionRegistry } from "../../projections/registry"
import { sourceEntityFromKey } from "../../storage/ontology/provider"
import type { MaterializerContext } from "../context"
import { throwIfAborted } from "../shared/abort"
import { normalizeProjectionEntity, normalizeProjectionSourceEntry } from "../shared/normalize"
import { createProjectionEntryValidator, validateProjectionRootRef } from "./entry-validator"
import { LiveRoots } from "./live-roots"

/** One root a run changes. What the source already holds never becomes an entry. */
export type SourceEntry = AssertedRoot | DeletedRoot | WithdrawnObject

interface EntryBase {
  readonly root: ProjectionEntityRef
  readonly rootKey: string
  /** What the entry weighs in a chunk. */
  readonly bytes: number
}

export interface AssertedRoot extends EntryBase {
  readonly kind: "assert"
  readonly assertions: readonly ProjectionSourceAssertion[]
  readonly assertionsHash: string
  /**
   * What the read could tell of the root in the source: that it holds none, that it holds other
   * assertions, or nothing, when only the dataset's changes were read.
   */
  readonly live: "new" | "changed" | "unknown"
  /**
   * The object lacks a property every object must hold: it is checked even where the source
   * already asserts the same, since an earlier definition may not have required the property.
   */
  readonly lacksRequired: boolean
}

export interface DeletedRoot extends EntryBase {
  readonly kind: "delete"
}

/** An object no source asserts, which an edit created and a later read of the dataset misses. */
export interface WithdrawnObject extends EntryBase {
  readonly kind: "withdraw"
  readonly root: Extract<ProjectionEntityRef, { readonly kind: "object" }>
}

export function withdrawnObject(ref: OntologyObjectRef): WithdrawnObject {
  const root = { kind: "object", ref } as const
  const rootKey = projectionEntityKey(root)
  return { kind: "withdraw", root, rootKey, bytes: rootKey.length }
}

export function deletedRoot(
  rootKey: string,
  root: ProjectionEntityRef = sourceEntityFromKey(rootKey)
): DeletedRoot {
  return { kind: "delete", root, rootKey, bytes: rootKey.length }
}

/**
 * What every assertion of a root hashes to, in whatever order the projection made them, and the
 * bytes it was computed from.
 *
 * A migration that rewrites a root's stored rows clears its hash: a later definition that maps a
 * removed property back would make assertions that hash as the old ones did, and the root, which
 * lost the property, would be left out.
 */
function weighAssertions(assertions: readonly ProjectionSourceAssertion[]): {
  readonly assertionsHash: string
  readonly bytes: number
} {
  const sorted = [...assertions]
    .map((assertion) => ({ key: projectionEntityKey(assertion), assertion }))
    .sort((left, right) => compareStrings(left.key, right.key))
    .map(({ assertion }) => assertion)
  assertJsonValue(sorted, "Canonical hash input")

  const canonical = Buffer.from(stableJsonStringify(sorted))
  return {
    assertionsHash: createHash("sha256").update(canonical).digest("hex"),
    bytes: canonical.byteLength,
  }
}

/**
 * What a run reads, compared with what its source held when it started.
 *
 * A read of the whole version names every root once: one whose assertions hash as its live root's
 * did is left out, and a live root the read never names is one the dataset no longer holds. A read
 * of the dataset's changes says so itself, with deletions. Their order is the lake's: a root both
 * deleted and asserted is asserted, whichever came first.
 */
export class SourceReading {
  private readonly live: LiveRoots
  /** The roots the dataset's changes delete, until an assertion or a chunk takes them back. */
  private readonly deletions = new Map<string, ProjectionEntityRef>()
  private complete = false

  private constructor(
    private readonly context: MaterializerContext,
    private readonly input: SourceReadingInput,
    /** Whether the entries are the dataset's changes since the version the source holds. */
    private readonly changesOnly: boolean
  ) {
    this.live = new LiveRoots(context.batching.projectionSpillBytes)
  }

  /** A reading to close once the run ends, however it ends. */
  static async open(
    context: MaterializerContext,
    input: SourceReadingInput,
    options: { readonly changesOnly: boolean; readonly sourceExists: boolean }
  ): Promise<SourceReading> {
    const reading = new SourceReading(context, input, options.changesOnly)
    if (options.changesOnly || !options.sourceExists) return reading

    try {
      for await (const page of reading.liveRootPages()) {
        for (const root of page) reading.live.add(root.rootKey, root.assertionsHash)
      }
    } catch (error) {
      reading.close()
      throw error
    }
    return reading
  }

  /** Gives back what the reading holds of the source: its live roots may fill a file. */
  close(): void {
    this.live.close()
  }

  /** The roots to assert, as they are read. */
  async *asserted(): AsyncIterable<AssertedRoot> {
    const { resolved, signal } = this.input
    const validate = createProjectionEntryValidator(this.context.ontology, resolved)
    const lacksRequired = requiredPropertyCheck(this.context.ontology)

    for await (const raw of this.input.entries) {
      throwIfAborted(signal)
      if ("deleted" in raw) {
        this.readDeletion(raw)
        continue
      }

      const { root, assertions } = validate(normalizeProjectionSourceEntry(raw))
      const rootKey = projectionEntityKey(root)
      const weighed = weighAssertions(assertions)
      const match = this.live.see(rootKey, weighed.assertionsHash)
      if (match === "repeated") {
        throw new MaterializationValidationError(`Source materialization repeats root ${rootKey}.`)
      }
      this.deletions.delete(rootKey)

      const lacking = lacksRequired(assertions)
      if (match === "unchanged" && !lacking) continue
      yield {
        kind: "assert",
        root,
        rootKey,
        assertions,
        ...weighed,
        live: this.changesOnly ? "unknown" : match === "new" ? "new" : "changed",
        lacksRequired: lacking,
      }
    }
    throwIfAborted(signal)
    this.complete = true
  }

  /** How many roots are left to delete, once everything is read. */
  get deletionCount(): number {
    return this.changesOnly ? this.deletions.size : this.live.unseenCount
  }

  /** The roots left to delete once everything is read, without those a chunk already took. */
  async *deleted(): AsyncIterable<DeletedRoot> {
    if (this.changesOnly) {
      for (const [rootKey, root] of this.deletions) {
        this.deletions.delete(rootKey)
        yield deletedRoot(rootKey, root)
      }
      return
    }
    if (this.live.unseenCount === 0) return

    // They are the source's own, so they go even where the definition no longer owns them: a link
    // projection's ownership leaves out the target type, which a release may change.
    for await (const page of this.liveRootPages()) {
      throwIfAborted(this.input.signal)
      for (const { rootKey } of page) {
        const deleted = this.displace(rootKey)
        if (deleted) yield deleted
      }
    }
  }

  /** Whether the run is past the root: it read it, or the version does not hold it. */
  isRead(rootKey: string): boolean {
    return this.complete || this.live.seen(rootKey)
  }

  /** Whether the dataset version holds the root, as far as it is read. */
  holds(rootKey: string): boolean {
    return this.live.seen(rootKey)
  }

  /**
   * Takes a root the run is to delete, for the chunk of another that needs what it holds. Null
   * when the version holds the root, may still name it, or another chunk took it.
   */
  takeDeletion(rootKey: string): DeletedRoot | null {
    return this.complete ? this.displace(rootKey) : null
  }

  /**
   * Takes the root that held a link's place, now that the version gives the place to another.
   * A place holds one link, so the version cannot hold both: if the read names the root after all,
   * it comes as a changed root and the two conflict.
   */
  displace(rootKey: string): DeletedRoot | null {
    if (this.changesOnly) {
      const root = this.deletions.get(rootKey)
      this.deletions.delete(rootKey)
      return root ? deletedRoot(rootKey, root) : null
    }
    if (!this.live.isUnseen(rootKey)) return null

    this.live.displace(rootKey)
    return deletedRoot(rootKey)
  }

  private readDeletion(raw: ProjectionSourceDeletion): void {
    if (!this.changesOnly || raw.deleted !== true) {
      throw new MaterializationValidationError(
        "A read of the whole version deletes what it does not hold; it has no deletions."
      )
    }
    const root = normalizeProjectionEntity(raw.root)
    validateProjectionRootRef(this.input.resolved, root)
    const rootKey = projectionEntityKey(root)
    if (!this.live.seen(rootKey)) this.deletions.set(rootKey, root)
  }

  private liveRootPages() {
    return this.context.storage.ontology.sources.readLiveRoots({
      projectId: this.context.projectId,
      source: this.input.source,
      pageRows: LIVE_ROOT_PAGE_ROWS,
    })
  }
}

export interface SourceReadingInput {
  readonly source: ProjectionSourceRef
  readonly resolved: ReturnType<ProjectionRegistry["resolveSource"]>
  readonly entries: AsyncIterable<ProjectionSourceEntry | ProjectionSourceDeletion>
  readonly signal?: AbortSignal
}

/** A root is a key and a hash, so a page of them stays small. */
const LIVE_ROOT_PAGE_ROWS = 5_000

function requiredPropertyCheck(
  ontology: MaterializerContext["ontology"]
): (assertions: readonly ProjectionSourceAssertion[]) => boolean {
  const required = new Map<string, readonly string[]>()
  const requiredOf = (objectTypeId: string): readonly string[] => {
    const known = required.get(objectTypeId)
    if (known) return known

    const primaryId = ontology.getPrimaryPropertyId(objectTypeId)
    const ids = ontology
      .resolveObjectType(objectTypeId)
      .properties.filter(
        (property) => property.required && isFactProperty(property) && property.id !== primaryId
      )
      .map((property) => property.id)
    required.set(objectTypeId, ids)
    return ids
  }

  return (assertions) =>
    assertions.some(
      (assertion) =>
        assertion.kind === "object" &&
        requiredOf(assertion.ref.objectTypeId).some(
          (propertyId) => !Object.hasOwn(assertion.properties, propertyId)
        )
    )
}
