import type { ActionRunSimulation } from "../../storage"
/**
 * ObjectSet provides a type-safe collection API for objects of a given type.
 * Created via `sixb.objects(MyType)`, it exposes upsert, query, and telemetry batch operations
 * while preserving compile-time property types inferred from the ontology definition.
 */

import type { ActionDefinition } from "../../actions"
import { shareActionRunExecutor } from "../../actions/run/executor"
import { shareCallerArtifacts } from "../../artifacts/caller"
import type { AuthorizationContext } from "../../authorization"
import type { BlobStorage } from "../../blob-storage"
import { shareSixbErrorReporter } from "../../error-reporting/capability"
import type { ExecutionContext } from "../../execution"
import { assertAuthorizedObjectReaderBinding } from "../../execution/authorized-object-reader"
import { explainLink } from "../../lineage/link"
import { explainObject } from "../../lineage/object"
import type { LineageDependencies } from "../../lineage/projections"
import { OntologyValidationError } from "../../ontology/errors"
import type { ObjectTypeWithPropertyTokens, PropertyToken } from "../../ontology/tokens"
import {
  assertLinkTargetType,
  assertPropertyTokenBelongsToObjectType,
} from "../../ontology/validation"
import { shareOntologyMutationRuntime } from "../../runtime/ontology-mutations"
import type {
  ObjectSet,
  ObjectSetListInput,
  SixbRuntimeContext,
  TwinObject,
} from "../../runtime/types"
import { requestAction as requestActionLeaf } from "../action"
import type { ObjectSetContext, ResolvedLinkContext } from "../context"
import { requireLinkDefinition } from "../context"
import { removeLink as removeLinkLeaf, upsertLink as upsertLinkLeaf } from "../link"
import { upsertObject as upsertObjectLeaf } from "../object"
import { appendTelemetryBatch as appendTelemetryBatchLeaf } from "../telemetry"
import { createObjectByIdHandle } from "./object-handle"
import { createObjectQueryBuilder } from "./query-builder"
import { createRuntimeQueryExecutor } from "./runtime-query-executor"

export function createObjectSet<TObjectType extends ObjectTypeWithPropertyTokens>(
  params: SixbRuntimeContext & {
    readonly execution: ExecutionContext
    readonly objectType: TObjectType
    readonly authorization?: AuthorizationContext
    readonly blobStorage: Pick<BlobStorage, "stat" | "open">
    readonly lineage: LineageDependencies
  }
): ObjectSet<TObjectType> {
  assertAuthorizedObjectReaderBinding({
    reader: params.objectReader,
    scope: { execution: params.execution, authorization: params.runtimeAuthorization },
  })
  const { objectType } = params
  const primaryProp = objectType.properties.find((p) => p.primary)
  if (!primaryProp) {
    throw new OntologyValidationError(`Object type '${objectType.id}' has no primary property`)
  }
  const primaryPropertyId = primaryProp.id

  const {
    projectId,
    broker,
    ontology,
    actionRegistry,
    events,
    storage,
    objectReader,
    runtimeAuthorization,
    authorization,
    execution,
  } = params
  const queryExecutor = createRuntimeQueryExecutor({
    ontology,
    objectReader,
  })

  const resolvedCtx: ObjectSetContext = {
    embeddingModels: params.embeddingModels,
    projectId,
    branch: params.branch,
    broker,
    ontology,
    groups: params.groups,
    actionRegistry,
    events,
    storage,
    objectReader,
    runtimeAuthorization,
    authorization,
    execution,
    blobStorage: params.blobStorage,
    objectType,
    primaryPropertyId,
  }
  shareOntologyMutationRuntime(params, resolvedCtx)
  shareSixbErrorReporter(params, resolvedCtx)
  shareActionRunExecutor(params, resolvedCtx)
  shareCallerArtifacts(params, resolvedCtx)

  const objectSet = {
    get: async (id: string) => {
      const row = await objectReader.getByPrimaryId({
        objectTypeId: objectType.id,
        primaryId: id,
      })
      return row ? (row as unknown as TwinObject<TObjectType>) : null
    },

    getBy: async (property: PropertyToken, value: unknown) => {
      assertPropertyTokenBelongsToObjectType(objectType, property)
      const row = await objectReader.getByUniqueValue({
        objectTypeId: objectType.id,
        propertyId: property.id,
        value,
      })
      return row ? (row as unknown as TwinObject<TObjectType>) : null
    },

    upsert: async (input: { properties: Record<string, unknown> }) => {
      const row = await upsertObjectLeaf(resolvedCtx, input.properties)
      return row as unknown as TwinObject<TObjectType>
    },

    query: () =>
      createObjectQueryBuilder<TObjectType>({
        query: { kind: "start", objectTypeId: objectType.id },
        executor: queryExecutor,
      }),

    byId: (id: string) => createObjectByIdHandle<TObjectType>(resolvedCtx, id),

    list: async (input?: ObjectSetListInput) => {
      const result = await objectReader.list({
        objectTypeId: objectType.id,
        primaryIdPrefix: input?.idPrefix,
        primaryIdSuffix: input?.idSuffix,
        updatedAfter: input?.updatedAfter,
        updatedBefore: input?.updatedBefore,
        createdAfter: input?.createdAfter,
        createdBefore: input?.createdBefore,
        limit: input?.limit,
        offset: input?.offset,
        orderBy: input?.orderBy,
        order: input?.order,
      })

      return {
        objects: result.objects.map((row) => row as unknown as TwinObject<TObjectType>),
        hasMore: result.hasMore,
        total: result.total ?? result.objects.length,
      }
    },

    appendTelemetryBatch: async (
      items: readonly {
        id: string
        properties: Record<string, unknown | { value: unknown; unit: string }>
        at?: Date
      }[]
    ) => {
      await appendTelemetryBatchLeaf(resolvedCtx, items)
    },

    requestAction: async (input: {
      id: string
      action?: ActionDefinition
      actionId?: string
      params?: Record<string, unknown>
      runId?: string
      simulate?: ActionRunSimulation
      signal?: AbortSignal
    }) => {
      const actionId = input.action?.id ?? input.actionId
      if (!actionId) {
        throw new OntologyValidationError(
          "[Sixb] requestAction requires either 'action' or 'actionId'"
        )
      }
      return requestActionLeaf(resolvedCtx, {
        primaryId: input.id,
        actionId,
        params: input.params,
        options: { runId: input.runId, simulate: input.simulate, signal: input.signal },
      })
    },

    upsertLink: async (input: {
      sourceId: string
      linkId: string
      targetTypeId: string
      targetId: string
      properties?: Record<string, unknown>
    }) => {
      const linkDefinition = requireLinkDefinition(objectType, input.linkId)
      const linkCtx: ResolvedLinkContext = { ...resolvedCtx, linkDefinition }

      await upsertLinkLeaf(linkCtx, {
        sourceId: input.sourceId,
        linkId: input.linkId,
        targetTypeId: input.targetTypeId,
        targetId: input.targetId,
        properties: input.properties,
      })
    },

    removeLink: async (input: {
      sourceId: string
      linkId: string
      targetTypeId: string
      targetId: string
    }) => {
      const linkDefinition = requireLinkDefinition(objectType, input.linkId)
      const linkCtx: ResolvedLinkContext = { ...resolvedCtx, linkDefinition }

      await removeLinkLeaf(linkCtx, {
        sourceId: input.sourceId,
        linkId: input.linkId,
        targetTypeId: input.targetTypeId,
        targetId: input.targetId,
      })
    },

    lineage: (id: string) =>
      explainObject(params, params.lineage, { objectTypeId: objectType.id, primaryId: id }),

    linkLineage: async (input: {
      sourceId: string
      linkId: string
      targetTypeId: string
      targetId: string
    }) => {
      const linkDefinition = requireLinkDefinition(objectType, input.linkId)
      assertLinkTargetType(
        objectType.id,
        input.linkId,
        linkDefinition,
        input.targetTypeId,
        (expected, actual) => ontology.isValidLinkTarget(expected, actual)
      )

      return explainLink(params, params.lineage, {
        source: { objectTypeId: objectType.id, primaryId: input.sourceId },
        linkId: input.linkId,
        target: { objectTypeId: input.targetTypeId, primaryId: input.targetId },
      })
    },
  }

  return objectSet as unknown as ObjectSet<TObjectType>
}
