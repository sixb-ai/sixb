import type { ProcorePageOptions } from "./common"

/** A stage of the company's projects, such as "Course of Construction". */
export interface ProcoreProjectStage {
  id: number
  name?: string
  /** The Procore category the stage belongs to. */
  category?: ProcoreProjectStageCategory | null
  is_bidding_stage?: boolean
  is_concept_stage?: boolean
  /** One of Procore's built-in category stages. */
  readonly?: boolean
  /** A global default stage, which cannot be edited or deleted. */
  default_stage?: boolean
  /** Whether the stage can be hidden from the company. */
  hideable?: boolean
  /** Whether RFI headers of the company use the stage. */
  has_rfi_prefixes?: boolean
  project_stage_has_children?: boolean
}

export type ProcoreProjectStageCategory =
  | "pre_construction"
  | "course_of_construction"
  | "post_construction"
  | "completed"
  | "not_awarded"
  | "canceled"

export interface ProcoreListProjectStagesOptions extends ProcorePageOptions {
  /** A project whose permissions authorize the request. */
  project_id?: number
  /** Sent as `Accept-Language`: Procore names the stages in the closest language, as `fr-CA`. */
  language?: string
}

export interface ProcoreCreateProjectStageInput {
  name: string
  /** Defaults to false. */
  is_bidding_stage?: boolean
  category?: ProcoreProjectStageCategory
}

export type ProcoreUpdateProjectStageInput = Partial<ProcoreCreateProjectStageInput>
