import type { AgentReasoning, AgentSkillDefinition } from "@sixb/core"
import type {
  AgentContextTokenRateSample,
  AgentRunPlan,
  AgentRunWebPlan,
  AgentToolSpec,
  SandboxModel,
} from "@sixb/core/internal/agents"
import type { RenderedOntologyDocs } from "@sixb/core/internal/ontology"
import type { LanguageModel } from "@sixb/core/models"
import { withBuiltInSkills } from "./skills/built-in"

/**
 * Fully resolved inputs shared by the agent execution engines.
 *
 * This internal runtime value is neither a durable run nor a public API contract. Source-specific
 * adapters resolve it before entering the shared execution path.
 */
export interface ResolvedAgentExecutionPlan {
  readonly model: LanguageModel
  /**
   * The same model as the run's session records each call, without the context budget `model`
   * may add: a tool's side call (`web_fetch`'s question) is admitted and accounted with the run's
   * calls, but never weighs on the run's context, nor measures its tokenizer.
   */
  readonly recordedModel: LanguageModel
  readonly reasoning?: AgentReasoning
  readonly instructions?: string
  /** The project tools it offers, as the model is offered them; they run where the project is. */
  readonly tools: readonly AgentToolSpec[]
  /** Agent Skills installed in the sandbox and listed in the prompt. */
  readonly skills: readonly AgentSkillDefinition[]
  /** The requester's time zone and locale, when the run captured them. */
  readonly timeZone?: string
  readonly locale?: string
  /** Models the sandbox CLI can call beside the agent's own, listed in the prompt. */
  readonly sandboxModels?: readonly SandboxModel[]
  /** Reference docs for the object types the run's requester can see, from their own view. */
  readonly ontologyDocs: RenderedOntologyDocs
  /** What the project's runs measured of the model's tokenizer lately, newest first. */
  readonly tokenRates?: readonly AgentContextTokenRateSample[]
  /** At most this many model calls. Absent: it runs until its model answers. */
  readonly maxSteps?: number
  /** Its web tools. Absent: it has none. */
  readonly web?: AgentRunWebPlan
  /** Its `sixb` searches its requester's earlier conversations, which the prompt says. */
  readonly conversationSearch?: boolean
  /** The branch the project runs as, which the prompt names. Absent in production. */
  readonly branch?: string
}

/**
 * A turn's or a child's plan, with the session's model, which records each call itself, and the
 * harness's skills added. Its project tools run through the session. `recordedModel` is the same
 * model, its calls kept out of the run's tokenizer measure; absent, `model`.
 */
export function resolveRunPlan(
  plan: AgentRunPlan,
  resolved: { readonly model: LanguageModel; readonly recordedModel?: LanguageModel }
): ResolvedAgentExecutionPlan {
  const {
    reasoning,
    instructions,
    timeZone,
    locale,
    sandboxModels,
    ontologyDocs,
    tools,
    maxSteps,
    web,
    conversationSearch,
    branch,
  } = plan
  return Object.freeze({
    model: resolved.model,
    recordedModel: resolved.recordedModel ?? resolved.model,
    ontologyDocs,
    tokenRates: plan.tokenRates,
    ...(instructions === undefined ? {} : { instructions }),
    tools,
    skills: withBuiltInSkills(plan.skills),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(timeZone === undefined ? {} : { timeZone }),
    ...(locale === undefined ? {} : { locale }),
    ...(sandboxModels.length ? { sandboxModels } : {}),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(web === undefined ? {} : { web }),
    ...(conversationSearch ? { conversationSearch } : {}),
    ...(branch === undefined ? {} : { branch }),
  })
}
