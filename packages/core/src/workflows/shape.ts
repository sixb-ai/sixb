import { createHash } from "node:crypto"
import { stableJsonStringify } from "../json"
import type { LanguageModelTier } from "../models/catalog"
import type { ModelReasoning } from "../models/language-model"
import type { ObjectFieldSchema, PrimitiveSchema, SchemaOrRef } from "../ontology"
import type { Predicate } from "../predicates"
import { workflowConditionShape } from "./conditions"
import { resolveStepRetryPolicy } from "./retry"
import type {
  AgentStepDefinition,
  InterventionDefinition,
  WorkflowDefinition,
  WorkflowNodeDefinition,
  WorkflowStepRetryPolicy,
} from "./types"
import { interventionResponseFieldSchema, isInterventionResponseFieldRequired } from "./validation"

/**
 * A definition a workflow uses but doesn't own, by kind and id: changing it changes its own
 * shape, never the shape of every workflow that names it.
 */
export interface WorkflowDefinitionRef<TKind extends string = string> {
  readonly kind: TKind
  readonly id: string
}

/** A schema as declared, with value types and object types named by id. */
export type WorkflowSchemaShape =
  | PrimitiveSchema
  | { readonly type: "enum"; readonly valueType: "string"; readonly values: readonly string[] }
  | { readonly type: "enum"; readonly valueType: "integer"; readonly values: readonly number[] }
  | { readonly type: "array"; readonly items: WorkflowSchemaShape }
  | {
      readonly type: "map"
      readonly keySchema: "string"
      readonly valueSchema: WorkflowSchemaShape
    }
  | {
      readonly type: "object"
      readonly properties: Readonly<Record<string, WorkflowFieldShape>>
    }
  | { readonly type: "valueTypeRef"; readonly valueTypeId: string }
  | { readonly type: "objectRef"; readonly objectTypeId: string }

export interface WorkflowFieldShape {
  readonly schema: WorkflowSchemaShape
  readonly required?: boolean
  readonly nullable?: boolean
  readonly semanticType?: string
  readonly description?: string
}

export type WorkflowContractShape = Readonly<Record<string, WorkflowSchemaShape>>

/** A node's shape, with the condition it runs on, if any: a predicate, as data. */
export type WorkflowNodeShape = WorkflowNodeKindShape & { readonly condition?: Predicate }

type WorkflowNodeKindShape =
  | {
      readonly type: "step"
      readonly id: string
      readonly key: string
      readonly input: WorkflowContractShape
      readonly output: WorkflowContractShape
      /** The policy the step runs with, defaults filled in. */
      readonly retry: Required<WorkflowStepRetryPolicy>
      readonly timeoutMs?: number
    }
  | {
      readonly type: "sleep"
      readonly id: string
      readonly key: string
      /** How long it sleeps, or `"computed"` for a time its function reads from the run. */
      readonly durationMs: number | "computed"
    }
  | {
      readonly type: "action"
      readonly id: string
      readonly key: string
      readonly action: WorkflowDefinitionRef<"action">
    }
  | {
      readonly type: "intervention"
      readonly id: string
      readonly key: string
      readonly description?: string
      readonly input: WorkflowContractShape
      readonly response: Readonly<Record<string, WorkflowFieldShape>>
    }
  | {
      readonly type: "agent"
      readonly id: string
      readonly key: string
      readonly input: WorkflowContractShape
      readonly output: WorkflowContractShape
      readonly instructions: string
      readonly model?:
        | { readonly tier: LanguageModelTier }
        | { readonly providerId: string; readonly modelId: string }
      readonly reasoning?: ModelReasoning
      readonly maxSteps?: number
      readonly groups: readonly WorkflowDefinitionRef<"group">[]
      readonly tools: readonly WorkflowDefinitionRef<"tool">[]
      readonly skills: readonly WorkflowDefinitionRef<"skill">[]
      /** The step brings its own sandbox. Its recipe, credentials included, is never read. */
      readonly sandbox?: true
    }
  | {
      readonly type: "end"
      readonly id: string
      readonly key: string
      /** What the run ends with: its mapper's output, or the current one. */
      readonly output: "mapped" | "current"
    }
  | {
      readonly type: "workflow"
      readonly id: string
      readonly key: string
      readonly workflow: WorkflowDefinitionRef<"workflow">
    }
  | {
      readonly type: "forEach"
      readonly id: string
      readonly key: string
      readonly workflow: WorkflowDefinitionRef<"workflow">
      readonly concurrency: number
      readonly results: boolean
      readonly allowFailures: boolean
    }

/**
 * What a workflow declares, as data: its input, its triggers and its nodes in order. Code
 * (handlers, mappers, prompts, defaults) is left out, and so is everything a definition it embeds
 * declares: those are {@link WorkflowDefinitionRef}s.
 */
export interface WorkflowShape {
  readonly id: string
  readonly input: WorkflowContractShape
  /** What a run returns, when the workflow declares it. */
  readonly output?: WorkflowContractShape
  readonly triggers: readonly { readonly schedule: WorkflowDefinitionRef<"schedule"> }[]
  /** Its concurrency policy: whether runs have a key, not how it is computed. */
  readonly concurrency?: {
    readonly limit: number
    readonly join: boolean
    readonly keyed: boolean
  }
  readonly nodes: readonly WorkflowNodeShape[]
}

/**
 * The one serializer of a workflow's shape: runs record its hash, the Console draws it, and a
 * review compares it. It lists what it keeps, field by field, so nothing a definition carries
 * beside its declaration (a sandbox's credentials, a model's provider) can reach it by accident.
 */
export function workflowShape(workflow: WorkflowDefinition): WorkflowShape {
  return {
    id: workflow.id,
    input: contractShape(workflow.input),
    ...(workflow.output === undefined ? {} : { output: contractShape(workflow.output) }),
    triggers: workflow.triggers.map((trigger) => ({
      schedule: { kind: "schedule", id: trigger.scheduleId },
    })),
    ...(workflow.concurrency === undefined
      ? {}
      : {
          concurrency: {
            limit: workflow.concurrency.limit,
            join: workflow.concurrency.join,
            keyed: workflow.concurrency.key !== undefined,
          },
        }),
    nodes: workflow.nodes.map((node) => {
      const condition = workflowConditionShape(node)
      return condition === undefined ? nodeShape(node) : { ...nodeShape(node), condition }
    }),
  }
}

/** The shape's fingerprint: equal for equal shapes, whatever order their keys were written in. */
export function hashWorkflowShape(shape: WorkflowShape): string {
  return createHash("sha256").update(stableJsonStringify(shape)).digest("hex")
}

function nodeShape(node: WorkflowNodeDefinition): WorkflowNodeKindShape {
  switch (node.type) {
    case "step":
      return {
        type: "step",
        id: node.id,
        key: node.key,
        input: contractShape(node.step.input),
        output: contractShape(node.step.output),
        retry: resolveStepRetryPolicy(node.step),
        ...(node.step.timeoutMs === undefined ? {} : { timeoutMs: node.step.timeoutMs }),
      }

    case "sleep":
      return {
        type: "sleep",
        id: node.id,
        key: node.key,
        durationMs: node.durationMs ?? "computed",
      }

    case "action":
      return {
        type: "action",
        id: node.id,
        key: node.key,
        action: { kind: "action", id: node.action.id },
      }

    case "intervention":
      return interventionShape(node.id, node.key, node.intervention)

    case "agent":
      return agentShape(node.id, node.key, node.agentStep)

    case "end":
      return {
        type: "end",
        id: node.id,
        key: node.key,
        output: node.mapper === undefined ? "current" : "mapped",
      }

    // The child is named, never written in place: changing it changes its own shape only.
    case "workflow":
      return {
        type: "workflow",
        id: node.id,
        key: node.key,
        workflow: { kind: "workflow", id: node.workflow.id },
      }

    case "forEach":
      return {
        type: "forEach",
        id: node.id,
        key: node.key,
        workflow: { kind: "workflow", id: node.workflow.id },
        concurrency: node.concurrency,
        results: node.results,
        allowFailures: node.allowFailures,
      }
  }
}

function interventionShape(
  id: string,
  key: string,
  intervention: InterventionDefinition
): WorkflowNodeKindShape {
  const response: Record<string, WorkflowFieldShape> = {}
  for (const [fieldId, field] of Object.entries(intervention.response)) {
    const description = typeof field === "object" && "schema" in field ? field.description : null

    response[fieldId] = {
      schema: schemaShape(interventionResponseFieldSchema(field)),
      required: isInterventionResponseFieldRequired(field),
      ...(description ? { description } : {}),
    }
  }

  return {
    type: "intervention",
    id,
    key,
    ...(intervention.description === undefined ? {} : { description: intervention.description }),
    input: contractShape(intervention.input),
    response,
  }
}

function agentShape(id: string, key: string, step: AgentStepDefinition): WorkflowNodeKindShape {
  return {
    type: "agent",
    id,
    key,
    input: contractShape(step.input),
    output: contractShape(step.output),
    instructions: step.instructions,
    ...(step.model === undefined
      ? {}
      : {
          model:
            typeof step.model === "string"
              ? { tier: step.model }
              : { providerId: step.model.providerId, modelId: step.model.modelId },
        }),
    ...(step.reasoning === undefined ? {} : { reasoning: step.reasoning }),
    ...(step.maxSteps === undefined ? {} : { maxSteps: step.maxSteps }),
    groups: step.groupIds.map((groupId) => ({ kind: "group", id: groupId })),
    tools: step.toolNames.map((name) => ({ kind: "tool", id: name })),
    skills: step.skillNames.map((name) => ({ kind: "skill", id: name })),
    ...(step.sandbox ? { sandbox: true as const } : {}),
  }
}

function contractShape(contract: Readonly<Record<string, unknown>>): WorkflowContractShape {
  const shape: Record<string, WorkflowSchemaShape> = {}
  for (const [fieldId, schema] of Object.entries(contract)) {
    shape[fieldId] = schemaShape(schema as SchemaOrRef)
  }

  return shape
}

function schemaShape(schema: SchemaOrRef): WorkflowSchemaShape {
  if (typeof schema === "string") return schema

  switch (schema.type) {
    case "enum":
      return schema.valueType === "string"
        ? { type: "enum", valueType: "string", values: [...schema.values] }
        : { type: "enum", valueType: "integer", values: [...schema.values] }

    case "array":
      return { type: "array", items: schemaShape(schema.items) }

    case "map":
      return { type: "map", keySchema: "string", valueSchema: schemaShape(schema.valueSchema) }

    case "object": {
      const properties: Record<string, WorkflowFieldShape> = {}
      for (const [fieldId, field] of Object.entries(schema.properties)) {
        properties[fieldId] = fieldShape(field)
      }

      return { type: "object", properties }
    }

    // A value type is a definition of its own: named here, never written in place.
    case "valueTypeRef":
      return { type: "valueTypeRef", valueTypeId: schema.valueTypeId }

    case "objectRef":
      return { type: "objectRef", objectTypeId: schema.objectTypeId }
  }
}

function fieldShape(field: ObjectFieldSchema): WorkflowFieldShape {
  return {
    schema: schemaShape(field.schema),
    ...(field.required === undefined ? {} : { required: field.required }),
    ...(field.nullable === undefined ? {} : { nullable: field.nullable }),
    ...(field.semanticType === undefined ? {} : { semanticType: field.semanticType }),
    ...(field.description === undefined ? {} : { description: field.description }),
  }
}
