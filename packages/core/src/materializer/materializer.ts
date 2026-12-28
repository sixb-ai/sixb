import type { RuleProperties } from "../events/rule-properties"
import type { ExecutionScope } from "../execution"
import type {
  EditCommitResult,
  OntologyEditCommit,
  ProjectionCommitResult,
  ProjectionRunFinishInput,
  ProjectionSourceRef,
  ProjectionSourceReplacement,
  TelemetryAppend,
  TelemetryCommitResult,
} from "../materialization/model"
import type { OntologyRegistry } from "../ontology"
import type { GroupCatalog } from "../ontology/group-ref"
import type { ProjectionRegistry } from "../projections/registry"
import type { ProjectionRunRecord } from "../storage"
import type { OntologySourceRecord } from "../storage/ontology"
import {
  createMaterializerContext,
  type MaterializerContext,
  type MaterializerStorage,
  type OntologyMaterializerDependencies,
} from "./context"
import { commitEdits } from "./edits/commit"
import { finishProjectionRun } from "./projections/finish-run"
import { replaceProjection } from "./projections/replace"
import { appendTelemetry } from "./telemetry/append"

export type { MaterializerStorage, OntologyMaterializerDependencies } from "./context"

export interface MaterializerCommand<TInput> {
  readonly scope: ExecutionScope
  readonly input: TInput
}

export interface OntologyMaterializerContract {
  withScope(scope: ExecutionScope): BoundOntologyMaterializer
  readonly edits: {
    commit(input: MaterializerCommand<OntologyEditCommit>): Promise<EditCommitResult>
  }
  readonly projections: {
    getActive(source: ProjectionSourceRef): Promise<OntologySourceRecord | null>
    replace(
      input: MaterializerCommand<ProjectionSourceReplacement>
    ): Promise<ProjectionCommitResult>
    finishRun(input: MaterializerCommand<ProjectionRunFinishInput>): Promise<ProjectionRunRecord>
  }
  readonly telemetry: {
    append(input: MaterializerCommand<TelemetryAppend>): Promise<TelemetryCommitResult>
  }
}

/** Materializer facade closed over one explicit execution scope. */
export interface BoundOntologyMaterializer {
  readonly edits: {
    commit(input: OntologyEditCommit): Promise<EditCommitResult>
  }
  readonly projections: {
    getActive(source: ProjectionSourceRef): Promise<OntologySourceRecord | null>
    replace(input: ProjectionSourceReplacement): Promise<ProjectionCommitResult>
    finishRun(input: ProjectionRunFinishInput): Promise<ProjectionRunRecord>
  }
  readonly telemetry: {
    append(input: TelemetryAppend): Promise<TelemetryCommitResult>
  }
}

export class OntologyMaterializer implements OntologyMaterializerContract {
  readonly edits = {
    commit: (command: MaterializerCommand<OntologyEditCommit>) =>
      commitEdits(this.context, command),
  }
  readonly projections = {
    getActive: (source: ProjectionSourceRef) =>
      this.context.storage.ontology.sources.getActive({
        projectId: this.context.projectId,
        source,
      }),
    replace: (command: MaterializerCommand<ProjectionSourceReplacement>) =>
      replaceProjection(this.context, command),
    finishRun: (command: MaterializerCommand<ProjectionRunFinishInput>) =>
      finishProjectionRun(this.context, command),
  }
  readonly telemetry = {
    append: (command: MaterializerCommand<TelemetryAppend>) =>
      appendTelemetry(this.context, command),
  }

  withScope(scope: ExecutionScope): BoundOntologyMaterializer {
    return Object.freeze({
      edits: Object.freeze({
        commit: (input: OntologyEditCommit) => this.edits.commit({ scope, input }),
      }),
      projections: Object.freeze({
        getActive: (source: ProjectionSourceRef) => this.projections.getActive(source),
        replace: (input: ProjectionSourceReplacement) => this.projections.replace({ scope, input }),
        finishRun: (input: ProjectionRunFinishInput) =>
          this.projections.finishRun({ scope, input }),
      }),
      telemetry: Object.freeze({
        append: (input: TelemetryAppend) => this.telemetry.append({ scope, input }),
      }),
    })
  }

  private readonly context: MaterializerContext

  constructor(context: MaterializerContext) {
    this.context = context
  }
}

export function createOntologyMaterializer(input: {
  readonly projectId: string
  readonly ontology: OntologyRegistry
  readonly projections: ProjectionRegistry
  readonly storage: MaterializerStorage
  /** The groups the project defines, the only ones an edit may make an object reference. */
  readonly groups?: GroupCatalog
  /** What the project's rules read, which object and link events store. None by default. */
  readonly ruleProperties?: RuleProperties
  readonly dependencies?: OntologyMaterializerDependencies
}): OntologyMaterializer {
  return new OntologyMaterializer(createMaterializerContext(input))
}
