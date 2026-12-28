import type { ConnectorAdapter, OAuthConnectorAdapter } from "@sixb/core"
import type {
  ProcorePage,
  ProcorePageOptions,
  ProcoreRequestOptions,
  ProcoreSyncResult,
} from "./common"
import type { ProcoreCompany, ProcoreListCompaniesOptions } from "./companies"
import type {
  ProcoreCreateProjectRoleInput,
  ProcoreListProjectRolesOptions,
  ProcoreProjectRole,
} from "./project-roles"
import type {
  ProcoreCreateProjectStageInput,
  ProcoreListProjectStagesOptions,
  ProcoreProjectStage,
  ProcoreUpdateProjectStageInput,
} from "./project-stages"
import type {
  ProcoreCreateProjectInput,
  ProcoreGetProjectOptions,
  ProcoreListProjectIdsOptions,
  ProcoreListProjectsOptions,
  ProcoreProject,
  ProcoreProjectFilterList,
  ProcoreProjectFiltersOptions,
  ProcoreProjectFilterValue,
  ProcoreProjectLogoInput,
  ProcoreSyncProjectInput,
  ProcoreUpdateProjectInput,
  ProcoreWriteProjectOptions,
} from "./projects"
import type {
  ProcoreBulkRemoveUsersResult,
  ProcoreBulkUsersResponse,
  ProcoreBulkUsersResult,
  ProcoreBulkUsersStatus,
  ProcoreCompanyUser,
  ProcoreCreateCompanyUserInput,
  ProcoreListCompanyUserIdsOptions,
  ProcoreListCompanyUsersOptions,
  ProcoreProjectAssignment,
  ProcoreProjectMembership,
  ProcoreSyncCompanyUserInput,
  ProcoreUpdateCompanyUserInput,
  ProcoreWriteCompanyUserOptions,
} from "./users"
import type {
  ProcoreCreateWebhookHookInput,
  ProcoreDeleteWebhookTriggersResult,
  ProcoreEnsureWebhookHookInput,
  ProcoreEnsureWebhookHookResult,
  ProcoreListWebhookDeliveriesOptions,
  ProcoreListWebhookHooksOptions,
  ProcoreListWebhookResourcesOptions,
  ProcoreUpdateWebhookHookInput,
  ProcoreWebhookDelivery,
  ProcoreWebhookHook,
  ProcoreWebhookResource,
  ProcoreWebhookTrigger,
  ProcoreWebhookTriggerFailure,
  ProcoreWebhookTriggerInput,
} from "./webhooks"

/**
 * The Procore REST API. Every resource but the list of companies belongs to a company: open it
 * with `company(id)`, which sends the `Procore-Company-Id` header Procore requires on each request.
 */
export interface ProcoreClient {
  companies: {
    /** List Companies: those the connected user, or the service account, can reach. */
    list(options?: ProcoreListCompaniesOptions): Promise<ProcorePage<ProcoreCompany>>
    listAll(options?: ProcoreListCompaniesOptions): AsyncIterable<ProcoreCompany>
  }

  /** The resources of one company. */
  company(companyId: number): ProcoreCompanyClient
}

export interface ProcoreCompanyClient {
  readonly companyId: number
  projects: ProcoreProjectsResource
  projectStages: ProcoreProjectStagesResource
  projectRoles: ProcoreProjectRolesResource
  /** The company directory: its users. */
  users: ProcoreCompanyUsersResource
  /** Company webhooks: company events, and project events of every project. */
  webhooks: ProcoreWebhooksResource
  /** Project webhooks: the events of one project. */
  projectWebhooks(projectId: number): ProcoreWebhooksResource
}

/** Projects of the company. Methods take a project id where Procore's routes do. */
export interface ProcoreProjectsResource {
  /** List Projects (v1.1). At most 300 a page; 100 by default. */
  list(options?: ProcoreListProjectsOptions): Promise<ProcorePage<ProcoreProject>>
  listAll(options?: ProcoreListProjectsOptions): AsyncIterable<ProcoreProject>
  /** List Projects with `view: "ids"`: every matching id, in pages of 200,000. */
  listIds(options?: ProcoreListProjectIdsOptions): Promise<number[]>
  /** Show Project. */
  get(projectId: number, options?: ProcoreGetProjectOptions): Promise<ProcoreProject>
  /** Create Project. */
  create(
    input: ProcoreCreateProjectInput,
    options?: ProcoreWriteProjectOptions
  ): Promise<ProcoreProject>
  /** Update Project. */
  update(
    projectId: number,
    input: ProcoreUpdateProjectInput,
    options?: ProcoreWriteProjectOptions
  ): Promise<ProcoreProject>
  /** Sync Projects: creates or updates up to 1,000 projects. */
  sync(
    updates: ProcoreSyncProjectInput[],
    options?: ProcoreWriteProjectOptions
  ): Promise<ProcoreSyncResult<ProcoreProject, ProcoreSyncProjectInput>>
  /** List Filters: the filters a tool's tab offers on the project. */
  filters(
    projectId: number,
    options: ProcoreProjectFiltersOptions
  ): Promise<ProcoreProjectFilterList>
  /** List Possible Tool Filter Values. */
  filterValues(
    projectId: number,
    filterName: string,
    options: ProcoreProjectFiltersOptions
  ): Promise<ProcoreProjectFilterValue[]>
  /** Create a Project Logo, from a completed upload. */
  createLogo(
    projectId: number,
    input: ProcoreProjectLogoInput,
    options?: ProcoreRequestOptions
  ): Promise<ProcoreProject>
  /** Delete the Project Logo. */
  deleteLogo(projectId: number, options?: ProcoreRequestOptions): Promise<ProcoreProject>
}

/** The stages the company's projects move through. */
export interface ProcoreProjectStagesResource {
  list(options?: ProcoreListProjectStagesOptions): Promise<ProcorePage<ProcoreProjectStage>>
  listAll(options?: ProcoreListProjectStagesOptions): AsyncIterable<ProcoreProjectStage>
  get(stageId: number, options?: ProcoreRequestOptions): Promise<ProcoreProjectStage>
  create(
    input: ProcoreCreateProjectStageInput,
    options?: ProcoreRequestOptions
  ): Promise<ProcoreProjectStage>
  update(
    stageId: number,
    input: ProcoreUpdateProjectStageInput,
    options?: ProcoreRequestOptions
  ): Promise<ProcoreProjectStage>
  delete(stageId: number, options?: ProcoreRequestOptions): Promise<void>
}

/** The roles held on a project, by people and vendors of its directory. */
export interface ProcoreProjectRolesResource {
  list(
    projectId: number,
    options?: ProcoreListProjectRolesOptions
  ): Promise<ProcorePage<ProcoreProjectRole>>
  listAll(
    projectId: number,
    options?: ProcoreListProjectRolesOptions
  ): AsyncIterable<ProcoreProjectRole>
  /** Gives the role to a contact of the project's directory. */
  create(
    projectId: number,
    input: ProcoreCreateProjectRoleInput,
    options?: ProcoreRequestOptions
  ): Promise<ProcoreProjectRole>
  /** Takes the role back: `roleId` is the membership's `id`. */
  delete(projectId: number, roleId: number, options?: ProcoreRequestOptions): Promise<void>
}

/** The company's directory users (v1.3), and the bulk endpoints of v2.0. */
export interface ProcoreCompanyUsersResource {
  /** List Company Users: the active ones. */
  list(options?: ProcoreListCompanyUsersOptions): Promise<ProcorePage<ProcoreCompanyUser>>
  listAll(options?: ProcoreListCompanyUsersOptions): AsyncIterable<ProcoreCompanyUser>
  /** List Company Users with `view: "ids_only"`: every matching id, page after page. */
  listIds(options?: ProcoreListCompanyUserIdsOptions): Promise<number[]>
  /** Show Company User: `userId` is the user's login id. */
  get(userId: number, options?: ProcoreRequestOptions): Promise<ProcoreCompanyUser>
  /** Show Current Company User: the connected user, or the service account. */
  me(options?: ProcoreRequestOptions): Promise<ProcoreCompanyUser>
  create(
    input: ProcoreCreateCompanyUserInput,
    options?: ProcoreWriteCompanyUserOptions
  ): Promise<ProcoreCompanyUser>
  update(
    userId: number,
    input: ProcoreUpdateCompanyUserInput,
    options?: ProcoreWriteCompanyUserOptions
  ): Promise<ProcoreCompanyUser>
  /** Sync Company Users: creates or updates up to 1,000 users. */
  sync(
    updates: ProcoreSyncCompanyUserInput[],
    options?: ProcoreRequestOptions
  ): Promise<ProcoreSyncResult<ProcoreCompanyUser, ProcoreSyncCompanyUserInput>>
  /** Send Invite: emails the user an invitation to Procore. */
  invite(userId: number, options?: ProcoreRequestOptions): Promise<void>

  /**
   * Beta. Adds users to projects with a permission template and roles. A user already on a project
   * keeps their template there.
   */
  bulkAdd(
    assignments: ProcoreProjectAssignment[],
    options?: ProcoreRequestOptions
  ): Promise<ProcoreBulkUsersResponse<ProcoreBulkUsersResult>>
  /** Beta. Removes users from projects. */
  bulkRemove(
    memberships: ProcoreProjectMembership[],
    options?: ProcoreRequestOptions
  ): Promise<ProcoreBulkUsersResponse<ProcoreBulkRemoveUsersResult>>
  /** Beta. Changes the template and roles of users already on projects. */
  bulkUpdateProjectDetails(
    assignments: ProcoreProjectAssignment[],
    options?: ProcoreRequestOptions
  ): Promise<ProcoreBulkUsersResponse<ProcoreBulkUsersResult>>
  /** Beta. Takes back the template and roles users hold on projects. */
  bulkRemoveProjectDetails(
    assignments: ProcoreProjectAssignment[],
    options?: ProcoreRequestOptions
  ): Promise<ProcoreBulkUsersResponse<ProcoreBulkUsersResult>>
  /** Beta. The state of a batch a bulk endpoint queued, by its `batch_id`. */
  bulkStatus(batchId: string, options?: ProcoreRequestOptions): Promise<ProcoreBulkUsersStatus>
}

/**
 * Procore's Webhooks API (v2.0), at the scope it was opened on. Hook, trigger and delivery ids are
 * strings. The app needs the Webhooks API permission at Standard.
 */
export interface ProcoreWebhooksResource {
  /** What a hook can deliver here, with the `event_type` values of each resource. */
  resources(
    options: ProcoreListWebhookResourcesOptions
  ): Promise<ProcorePage<ProcoreWebhookResource>>

  hooks: {
    list(options?: ProcoreListWebhookHooksOptions): Promise<ProcorePage<ProcoreWebhookHook>>
    listAll(options?: ProcoreListWebhookHooksOptions): AsyncIterable<ProcoreWebhookHook>
    get(hookId: string, options?: ProcoreRequestOptions): Promise<ProcoreWebhookHook>
    create(
      input: ProcoreCreateWebhookHookInput,
      options?: ProcoreRequestOptions
    ): Promise<ProcoreWebhookHook>
    update(
      hookId: string,
      input: ProcoreUpdateWebhookHookInput,
      options?: ProcoreRequestOptions
    ): Promise<ProcoreWebhookHook>
    /** Deletes the hook and its triggers. */
    delete(hookId: string, options?: ProcoreRequestOptions): Promise<void>
  }

  triggers: {
    list(hookId: string, options?: ProcorePageOptions): Promise<ProcorePage<ProcoreWebhookTrigger>>
    listAll(hookId: string, options?: ProcorePageOptions): AsyncIterable<ProcoreWebhookTrigger>
    create(
      hookId: string,
      input: ProcoreWebhookTriggerInput,
      options?: ProcoreRequestOptions
    ): Promise<ProcoreWebhookTrigger>
    /** Bulk Create: with HTTP 207, the triggers Procore refused are among the others. */
    createMany(
      hookId: string,
      inputs: ProcoreWebhookTriggerInput[],
      options?: ProcoreRequestOptions
    ): Promise<(ProcoreWebhookTrigger | ProcoreWebhookTriggerFailure)[]>
    delete(hookId: string, triggerId: string, options?: ProcoreRequestOptions): Promise<void>
    /** Bulk Delete. */
    deleteMany(
      hookId: string,
      triggerIds: string[],
      options?: ProcoreRequestOptions
    ): Promise<ProcoreDeleteWebhookTriggersResult>
  }

  deliveries: {
    list(
      hookId: string,
      options?: ProcoreListWebhookDeliveriesOptions
    ): Promise<ProcorePage<ProcoreWebhookDelivery>>
    listAll(
      hookId: string,
      options?: ProcoreListWebhookDeliveriesOptions
    ): AsyncIterable<ProcoreWebhookDelivery>
  }

  /**
   * Makes the namespace's hook for `destination_url` deliver v4.0 events with the secret, and its
   * triggers exactly `triggers`: creates what is missing, deletes the rest, and a second hook or
   * trigger left by two runs at once. Safe to repeat, such as on each deploy.
   */
  ensureHook(
    input: ProcoreEnsureWebhookHookInput,
    options?: ProcoreRequestOptions
  ): Promise<ProcoreEnsureWebhookHookResult>
}

/** Acts as the app's service account. */
export type ProcoreConnector = ConnectorAdapter<"procore", ProcoreClient>

/** Acts as each Procore user who connects their account. */
export type ProcoreOAuthConnector = OAuthConnectorAdapter<"procore", ProcoreClient>
