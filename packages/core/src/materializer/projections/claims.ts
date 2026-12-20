import {
  MaterializationValidationError,
  UniqueValueViolationError,
} from "../../materialization/errors"
import type { OntologyLinkRef, OntologyObjectRef } from "../../materialization/model"
import { linkScopeKey, projectionEntityKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type { UniqueValueRef } from "../../storage/ontology"
import { sourceEntityFromKey } from "../../storage/ontology/provider"

/**
 * What only one root may hold at a time: a unique value, or the place of a cardinality-one link.
 * A chunk may hold both the root that gives one up and the root that takes it, or only one of them.
 */
export interface Claim {
  readonly key: string
  /** Set for a unique value, whose holder storage looks up by it. */
  readonly value?: UniqueValueRef
  /** The error that names both roots, once no chunk of the run can free what is claimed. */
  readonly conflict: (holderRootKey: string) => Error
}

/** What an entry left out of its chunk claims, and another root held when the chunk began. */
export interface BlockedEntry<TEntry> {
  readonly entry: TEntry
  readonly claim: Claim
  readonly holderRootKey: string
}

/** One root of a chunk, with what it takes and what it gives up. */
export interface ClaimingRoot<TEntry> {
  readonly entry: TEntry & { readonly rootKey: string }
  readonly claims: readonly Claim[]
  readonly releases: ReadonlySet<string>
}

export function uniqueValueClaim(value: UniqueValueRef, claimant: OntologyObjectRef): Claim {
  return {
    key: uniqueValueClaimKey(value),
    value,
    conflict: (holderRootKey) => {
      const holder = sourceEntityFromKey(holderRootKey)
      return new UniqueValueViolationError(
        value.objectTypeId,
        value.propertyId,
        holder.kind === "object" ? holder.ref.primaryId : holderRootKey,
        claimant.primaryId
      )
    },
  }
}

export function uniqueValueClaimKey(value: UniqueValueRef): string {
  return JSON.stringify([value.objectTypeId, value.propertyId, value.valueKey])
}

export function linkPlaceClaim(ref: OntologyLinkRef): Claim {
  return {
    key: linkPlaceClaimKey(ref),
    conflict: (holderRootKey) => {
      const holder = sourceEntityFromKey(holderRootKey)
      const targets = holder.kind === "link" ? [holder.ref.target, ref.target] : [ref.target]
      return linkPlaceConflict(ref, targets)
    },
  }
}

export function linkPlaceConflict(
  { source, linkId }: Pick<OntologyLinkRef, "source" | "linkId">,
  targets: readonly OntologyObjectRef[]
): MaterializationValidationError {
  return new MaterializationValidationError(
    `Link '${source.objectTypeId}.${linkId}' has cardinality one, but object ` +
      `'${source.primaryId}' links to ` +
      `${targets.map((target) => `'${target.primaryId}'`).join(" and ")}.`
  )
}

export function linkPlaceClaimKey(ref: Pick<OntologyLinkRef, "source" | "linkId">): string {
  return linkScopeKey(ref.source, ref.linkId)
}

export function isCardinalityOne(
  ontology: OntologyRegistry,
  ref: Pick<OntologyLinkRef, "source" | "linkId">
): boolean {
  const link = ontology
    .resolveObjectType(ref.source.objectTypeId)
    .links.find((candidate) => candidate.id === ref.linkId)
  return link?.cardinality === "one"
}

export function objectRootKey(ref: OntologyObjectRef): string {
  return projectionEntityKey({ kind: "object", ref })
}

/**
 * Keeps the roots of a chunk that can commit together: each takes only what no one holds, what it
 * holds already, or what another of them gives up. Of two that take the same, the first one stays.
 * Leaving a root out keeps what it would have given up, which may block another in turn.
 *
 * A root left out waits for every holder of what it claims, those that were to give it up here
 * included: they may be left out in turn, and the run needs each of them to see a circle whole.
 */
export function settleClaims<TRoot extends ClaimingRoot<unknown>>(
  roots: readonly TRoot[],
  holders: ReadonlyMap<string, string>
): {
  readonly applied: readonly TRoot[]
  readonly blocked: readonly BlockedEntry<TRoot["entry"]>[]
} {
  const blocked: BlockedEntry<TRoot["entry"]>[] = []
  let applied = roots

  while (true) {
    const releases = new Map(applied.map((root) => [root.entry.rootKey, root.releases]))
    const taken = new Map<string, string>()
    const kept: TRoot[] = []

    for (const root of applied) {
      const { entry, claims } = root
      let free = true
      const waits = claims.flatMap((claim) => {
        const holder = holders.get(claim.key)
        const other = holder === entry.rootKey ? undefined : holder
        const givenUp = other !== undefined && releases.get(other)?.has(claim.key)
        const first = taken.get(claim.key)
        if ((other !== undefined && !givenUp) || first !== undefined) free = false

        const holderRootKey = givenUp ? (first ?? other) : (other ?? first)
        return holderRootKey === undefined ? [] : [{ entry, claim, holderRootKey }]
      })

      if (!free) {
        blocked.push(...waits)
        continue
      }
      for (const { key } of claims) taken.set(key, entry.rootKey)
      kept.push(root)
    }

    if (kept.length === applied.length) return { applied, blocked }
    applied = kept
  }
}
