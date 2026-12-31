/**
 * The way data takes through a project: connector, sync, dataset, pipeline, dataset, projection,
 * object type. Plain functions over what the API lists. Where the way splits, it follows the first
 * branch and counts the others; of several that write a dataset, the first that fails.
 */
import type {
  ListPipelinesResponse,
  ListProjectionsResponse,
  ListSyncsResponse,
} from "@sixb/client"

type Sync = ListSyncsResponse[number]
type Pipeline = ListPipelinesResponse[number]
export type Projection =
  | ListProjectionsResponse["objectProjections"][number]
  | ListProjectionsResponse["linkProjections"][number]
  | ListProjectionsResponse["telemetryProjections"][number]

/** Everything data passes through that this person may read. */
export interface DataFlow {
  readonly syncs: readonly Sync[]
  readonly pipelines: readonly Pipeline[]
  readonly projections: readonly Projection[]
}

export type ChainStepKind =
  "connector" | "sync" | "dataset" | "pipeline" | "projection" | "objectType"

/** How a step's latest run went, `undefined` for a step that does not run. */
export type ChainStepState =
  "never" | NonNullable<Sync["latestRun"] | Projection["latestRun"]>["status"]

export interface ChainStep {
  readonly kind: ChainStepKind
  readonly id: string
  readonly state?: ChainStepState
  /** How many more are at the same place, such as whatever else writes a dataset. */
  readonly others: number
}

/**
 * The whole way through one sync, dataset, pipeline or projection. `writerId` picks which of the
 * syncs and pipelines that write a dataset it comes from.
 */
export function chainThrough(
  flow: DataFlow,
  kind: "sync" | "dataset" | "pipeline" | "projection",
  id: string,
  writerId?: string
): readonly ChainStep[] {
  if (kind === "dataset") {
    return once([...above(flow, id, new Set(), { writerId }), ...below(flow, id, new Set())])
  }

  if (kind === "pipeline") {
    const pipeline = flow.pipelines.find((candidate) => candidate.id === id)
    if (!pipeline) return []
    const steps = stepsOf(pipeline)
    const results = [...new Set(steps.map(({ output }) => output.id))].filter(
      (output) => !steps.some(({ inputs }) => inputs.some(({ dataset }) => dataset.id === output))
    )
    // What something reads says more than what nothing does.
    const result =
      results.find((output) => below(flow, output, new Set()).length > 0) ??
      results[0] ??
      steps.at(-1)?.output.id
    if (result === undefined) return [step("pipeline", id, { run: pipeline.latestRun })]
    return once([
      ...throughPipeline(flow, pipeline, result, new Set([result])),
      step("dataset", result),
      ...below(flow, result, new Set()),
    ])
  }

  if (kind === "sync") {
    const sync = flow.syncs.find((candidate) => candidate.id === id)
    if (!sync) return []
    const { dataset } = sync.target
    return once([
      ...syncSteps(sync),
      step("dataset", dataset.id),
      ...below(flow, dataset.id, new Set()),
    ])
  }

  const projection = flow.projections.find((candidate) => candidate.id === id)
  if (!projection) return []
  return once([...above(flow, projection.datasetId, new Set()), ...projectionSteps(projection)])
}

/** The way to an object type, ending at the first of the projections that write its objects. */
export function chainToObjectType(
  flow: DataFlow,
  objectTypeId: string
): { readonly steps: readonly ChainStep[]; readonly moreProjections: number } {
  const [first, ...rest] = flow.projections.filter(
    (projection) =>
      projection._tag === "ObjectProjectionDefinition" && projection.objectTypeId === objectTypeId
  )
  if (!first) return { steps: [], moreProjections: 0 }
  return {
    steps: chainThrough(flow, "projection", first.id).slice(0, -1),
    moreProjections: rest.length,
  }
}

/** Names each step once: a dataset between two steps of a pipeline has it on both sides. */
function once(steps: readonly ChainStep[]): readonly ChainStep[] {
  return steps.filter(
    (step, index) =>
      index === steps.findIndex((other) => other.kind === step.kind && other.id === step.id)
  )
}

/** Everything that leads to a dataset, and the dataset. `seen` ends a loop between pipelines. */
function above(
  flow: DataFlow,
  datasetId: string,
  seen: Set<string>,
  { others = 0, writerId }: { readonly others?: number; readonly writerId?: string } = {}
): ChainStep[] {
  if (seen.has(datasetId)) return []
  seen.add(datasetId)

  const writers = writersOf(flow, datasetId)
  const writer =
    writers.find(({ id }) => id === writerId) ??
    writers.find(({ state }) => state === "failed") ??
    writers[0]
  return [
    ...(writer?.steps(writers.length - 1, seen) ?? []),
    step("dataset", datasetId, { others }),
  ]
}

interface Writer {
  readonly id: string
  readonly state: ChainStepState
  /** The way to it, and itself, with how many others write the same dataset. */
  readonly steps: (others: number, seen: Set<string>) => ChainStep[]
}

/** What writes a dataset, its syncs first. */
function writersOf(flow: DataFlow, datasetId: string): readonly Writer[] {
  const syncs = flow.syncs.filter(({ target }) => target.dataset.id === datasetId)
  const pipelines = flow.pipelines.filter((pipeline) =>
    stepsOf(pipeline).some(({ output }) => output.id === datasetId)
  )

  return [
    ...syncs.map((sync) => ({
      id: sync.id,
      state: syncState(sync),
      steps: (others: number) => syncSteps(sync, others),
    })),
    ...pipelines.map((pipeline) => ({
      id: pipeline.id,
      state: pipeline.latestRun?.status ?? ("never" as const),
      steps: (others: number, seen: Set<string>) =>
        throughPipeline(flow, pipeline, datasetId, seen, others),
    })),
  ]
}

/** What leads to a pipeline that writes a dataset, and the pipeline. */
function throughPipeline(
  flow: DataFlow,
  pipeline: Pipeline,
  datasetId: string,
  seen: Set<string>,
  others = 0
): ChainStep[] {
  const [input, ...moreInputs] = inputsOf(pipeline, datasetId)
  return [
    ...(input === undefined ? [] : above(flow, input, seen, { others: moreInputs.length })),
    step("pipeline", pipeline.id, { run: pipeline.latestRun, others }),
  ]
}

/** What a dataset leads to: the objects a projection fills, or else what a pipeline makes of it. */
function below(flow: DataFlow, datasetId: string, seen: Set<string>): ChainStep[] {
  if (seen.has(datasetId)) return []
  seen.add(datasetId)

  const [projection, ...moreProjections] = flow.projections.filter(
    (candidate) => candidate.datasetId === datasetId
  )
  if (projection) return projectionSteps(projection, moreProjections.length)

  const [pipeline, ...morePipelines] = flow.pipelines.filter((candidate) =>
    readsDataset(candidate, datasetId)
  )
  if (!pipeline) return []
  const outputs = outputsOf(pipeline, datasetId)
  // An output something reads says more than one where the way ends.
  const output = outputs.find((id) => !seen.has(id) && isRead(flow, id)) ?? outputs[0]
  return [
    step("pipeline", pipeline.id, { run: pipeline.latestRun, others: morePipelines.length }),
    ...(output === undefined
      ? []
      : [step("dataset", output, { others: outputs.length - 1 }), ...below(flow, output, seen)]),
  ]
}

function readsDataset(pipeline: Pipeline, datasetId: string): boolean {
  return stepsOf(pipeline).some(({ inputs }) =>
    inputs.some(({ dataset }) => dataset.id === datasetId)
  )
}

function isRead(flow: DataFlow, datasetId: string): boolean {
  return (
    flow.projections.some((projection) => projection.datasetId === datasetId) ||
    flow.pipelines.some((pipeline) => readsDataset(pipeline, datasetId))
  )
}

function step(
  kind: ChainStepKind,
  id: string,
  options: {
    readonly run?: { readonly status: Exclude<ChainStepState, "never"> } | null
    readonly others?: number
  } = {}
): ChainStep {
  return {
    kind,
    id,
    ...(options.run === undefined ? {} : { state: options.run?.status ?? "never" }),
    others: options.others ?? 0,
  }
}

function syncSteps(sync: Sync, others = 0): ChainStep[] {
  return [
    step("connector", sync.connector.id),
    { ...step("sync", sync.id, { others }), state: syncState(sync) },
  ]
}

/** On an OAuth connector the latest run is one account's: all of them say how the sync does. */
function syncState({ accounts, latestRun }: Sync): ChainStepState {
  if (!accounts) return latestRun?.status ?? "never"
  if (accounts.failing > 0 || accounts.needsReconnecting > 0) return "failed"
  if (accounts.running > 0) return "running"
  return accounts.synced > 0 ? "succeeded" : "never"
}

function projectionSteps(projection: Projection, others = 0): ChainStep[] {
  const type =
    projection._tag === "LinkProjectionDefinition"
      ? projection.sourceObjectTypeId
      : projection.objectTypeId
  return [
    step("projection", projection.id, { run: projection.latestRun, others }),
    step("objectType", type),
  ]
}

function stepsOf(pipeline: Pipeline) {
  return pipeline.graph.nodes.map((node) => node.step)
}

/** The datasets a pipeline reads from elsewhere to write one of its own, through all its steps. */
function inputsOf(pipeline: Pipeline, output: string): string[] {
  const steps = stepsOf(pipeline)
  const found = reach(output, (id) =>
    steps
      .filter((candidate) => candidate.output.id === id)
      .flatMap((candidate) => candidate.inputs.map(({ dataset }) => dataset.id))
  )
  return found.filter((id) => !steps.some((candidate) => candidate.output.id === id))
}

/** The datasets a pipeline ends up writing from one it reads, without those between its steps. */
function outputsOf(pipeline: Pipeline, input: string): string[] {
  const steps = stepsOf(pipeline)
  const readers = (id: string) =>
    steps.filter((candidate) => candidate.inputs.some(({ dataset }) => dataset.id === id))
  const found = reach(input, (id) => readers(id).map((candidate) => candidate.output.id))
  return found.filter((id) => readers(id).length === 0)
}

/** Every id that `next` leads to from `start`, nearest first. */
function reach(start: string, next: (id: string) => readonly string[]): string[] {
  const found = new Set([start])
  for (const id of found) for (const following of next(id)) found.add(following)
  found.delete(start)
  return [...found]
}
