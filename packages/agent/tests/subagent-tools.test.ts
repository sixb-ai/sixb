import { describe, expect, test } from "bun:test"
import { readAgentRunDelegation } from "@sixb/core/internal/agents"
import type { LanguageModelCatalog } from "@sixb/core/models"
import { createModelCatalog } from "@sixb/core/models"
import type { ConversationAgentRunRecord } from "@sixb/core/storage"
import { renderSubagentModelGuide, SubagentCoordinator } from "../src/subagent-tools"
import { WorkerTestModel } from "./worker-model-fixture"

/** The models a turn's plan offers its children, from the project's catalog. */
function delegationOf(language: LanguageModelCatalog | undefined) {
  if (!language) throw new Error("Expected a language model catalog.")
  return readAgentRunDelegation(language)
}

describe("subagent model guidance", () => {
  test("reads each model's configured definition and never its provider catalog", () => {
    // Removal proof: render from `await entry.model.resolve()` again; the bad catalog body fails
    // the guide, so it would fail every turn.
    const model = new WorkerTestModel({
      definition: {
        kind: "language",
        providerId: "gateway",
        modelId: "openai/gpt-5.5",
        name: "GPT",
        capabilities: { localTools: true },
      },
    })
    let resolutions = 0
    const catalog = createModelCatalog({
      language: [
        {
          ...model,
          stream: (request) => model.stream(request),
          resolve: async () => {
            resolutions += 1
            throw new Error("Gateway returned an invalid model catalog body.")
          },
        },
      ],
    })

    expect(renderSubagentModelGuide(delegationOf(catalog.language))).toBe(
      [
        "Available models (provider-declared metadata when available):",
        '- {"provider":"gateway","modelId":"openai/gpt-5.5"} GPT (default; tools)',
      ].join("\n")
    )
    expect(resolutions).toBe(0)
  })

  test("lists each model by its exact reference with provider-declared metadata only", () => {
    // The default declares nothing; the other model's slash-joined label would equal its own.
    const catalog = createModelCatalog({
      language: [
        new WorkerTestModel({
          definition: {
            kind: "language",
            providerId: "gateway/private",
            modelId: "specialist",
            capabilities: {},
          },
        }),
        new WorkerTestModel({
          definition: {
            kind: "language",
            providerId: "gateway",
            modelId: "private/specialist",
            contextWindow: 400_000,
            capabilities: { reasoning: { efforts: ["high"] }, localTools: true },
          },
        }),
      ],
    })
    expect(renderSubagentModelGuide(delegationOf(catalog.language))).toBe(
      [
        "Available models (provider-declared metadata when available):",
        '- {"provider":"gateway/private","modelId":"specialist"} (default; metadata unavailable)',
        '- {"provider":"gateway","modelId":"private/specialist"} (context 400k tokens; reasoning; tools)',
      ].join("\n")
    )
  })

  test("gives each model its name and description on one line", () => {
    // Removal proof: drop the name and description from the model's line.
    const catalog = createModelCatalog({
      language: [
        new WorkerTestModel({
          definition: {
            kind: "language",
            providerId: "gateway",
            modelId: "openai/gpt-5.5",
            name: "GPT",
            description: "A second opinion,\nuseful to compare an analysis.",
            capabilities: { localTools: true },
          },
        }),
      ],
    })

    expect(renderSubagentModelGuide(delegationOf(catalog.language))).toBe(
      [
        "Available models (provider-declared metadata when available):",
        '- {"provider":"gateway","modelId":"openai/gpt-5.5"} GPT (default; tools): A second opinion, useful to compare an analysis.',
      ].join("\n")
    )
  })

  test("groups tiered models by tier and says how to choose between them", () => {
    // Removal proof: render a tiered entry as a list line, or keep the list's heading and advice.
    const model = (modelId: string, name: string, description?: string) =>
      new WorkerTestModel({
        definition: {
          kind: "language",
          providerId: "gateway",
          modelId,
          name,
          ...(description === undefined ? {} : { description }),
          capabilities: { reasoning: { efforts: ["high"] } },
        },
      })
    const catalog = createModelCatalog({
      language: {
        heavy: [
          model("anthropic/claude-opus-5.5", "Claude Opus 5.5"),
          model("openai/gpt-5.5", "GPT", "A second opinion, useful to compare an analysis."),
        ],
        standard: model("anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5"),
        light: model("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
      },
    })

    expect(renderSubagentModelGuide(delegationOf(catalog.language))).toBe(
      [
        "Models you can delegate to:",
        'light     {"provider":"gateway","modelId":"deepseek/deepseek-v4.1-flash"} DeepSeek V4.1 Flash (reasoning)',
        'standard  {"provider":"gateway","modelId":"anthropic/claude-sonnet-5.5"} Claude Sonnet 5.5 (default; reasoning)',
        'heavy     {"provider":"gateway","modelId":"anthropic/claude-opus-5.5"} Claude Opus 5.5 (reasoning)',
        'heavy     {"provider":"gateway","modelId":"openai/gpt-5.5"} GPT (reasoning): A second opinion, useful to compare an analysis.',
        "Tiers rank cost and strength: light is the cheapest and fastest, heavy the strongest.",
        'Use a tier by default (model: "light" | "standard" | "heavy"). Use a specific model when its description fits the task.',
      ].join("\n")
    )
  })
})

describe("spawn_agent capability shaping", () => {
  const catalog = createModelCatalog({
    language: [
      new WorkerTestModel({
        definition: {
          kind: "language",
          providerId: "gateway",
          modelId: "openai/gpt-5.5",
          name: "GPT",
          capabilities: { localTools: true },
        },
      }),
    ],
  })

  function coordinator(language = catalog.language) {
    return new SubagentCoordinator(
      { models: delegationOf(language), toolNames: [] },
      { subagentConcurrencyPerRun: 4 } as never,
      { id: "run_parent", projectId: "proj_1", threadId: "thr_1" } as ConversationAgentRunRecord,
      {} as never,
      () => {}
    )
  }

  test("omits files from spawn_agent schema and description when lending the workspace", async () => {
    // Removal proof: ignore lendsWorkspace in SubagentCoordinator.createTools; spawn_agent then
    // advertises files and out/ in shared workspaces, contradicting the workspace rule.
    const [spawn] = await coordinator().createTools({ lendsWorkspace: true })
    const properties = Object.keys(
      (spawn?.inputSchema as { readonly properties?: Record<string, unknown> })?.properties ?? {}
    )

    expect(spawn?.description).toContain("Start a child agent in this workspace")
    expect(spawn?.description).toContain("no out/")
    expect(spawn?.description).not.toContain("Pass files to copy")
    expect(properties).not.toContain("files")
    expect(properties).toContain("readOnly")
  })

  test("includes files and the run context directory when spawning isolated children", async () => {
    const [spawn] = await coordinator().createTools({
      lendsWorkspace: false,
      contextDirectory: "/tmp/sixb-agent/run_1",
    })
    const properties = Object.keys(
      (spawn?.inputSchema as { readonly properties?: Record<string, unknown> })?.properties ?? {}
    )

    expect(spawn?.description).toContain("Start an isolated child agent")
    expect(spawn?.description).toContain("/tmp/sixb-agent/run_1/children/<key>/")
    expect(properties).toContain("files")
  })

  test("says when to delegate, and how to brief a child that does not see the conversation", async () => {
    const [spawn] = await coordinator().createTools()
    const task = (
      spawn?.inputSchema as { readonly properties: Record<string, { description?: string }> }
    ).properties.task

    expect(spawn?.description).toContain(
      "Use it only for independent, heavier work that can run in parallel, never a simple lookup or a quick generation."
    )
    expect(task?.description).toContain("since it does not see this conversation")
  })
  // Removal proof: return true from choosesModel; the one-model half then lists the model and
  // offers a model parameter with nothing to choose between.
  test("offers a model choice only when there is one to make", async () => {
    const schemaOf = (spawn: { readonly inputSchema?: unknown } | undefined) =>
      Object.keys(
        (spawn?.inputSchema as { readonly properties?: Record<string, unknown> })?.properties ?? {}
      )
    const [one] = await coordinator().createTools()
    expect(one?.description).not.toContain("Available models")
    expect(one?.description).not.toContain("Omit model")
    expect(schemaOf(one)).not.toContain("model")
    expect(schemaOf(one)).toContain("reasoning")

    const two = createModelCatalog({
      language: ["openai/gpt-5.5", "anthropic/claude-sonnet-5.5"].map(
        (modelId) =>
          new WorkerTestModel({
            definition: {
              kind: "language",
              providerId: "gateway",
              modelId,
              capabilities: { localTools: true },
            },
          })
      ),
    })
    const [spawn] = await coordinator(two.language).createTools()
    expect(spawn?.description).toContain("Available models")
    expect(schemaOf(spawn)).toContain("model")
  })
})
