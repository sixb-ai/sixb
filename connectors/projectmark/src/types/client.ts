import type {
  ProjectMarkAddress,
  ProjectMarkAddressInput,
  ProjectMarkCustomField,
  ProjectMarkId,
  ProjectMarkListOptions,
} from "./common"
import type {
  ProjectMarkCompany,
  ProjectMarkCompanyCreateInput,
  ProjectMarkCompanyRoleInput,
  ProjectMarkCompanyUpdateInput,
  ProjectMarkLinkedCompany,
} from "./companies"
import type {
  ProjectMarkCompanyProject,
  ProjectMarkCompanyProjectCreateInput,
  ProjectMarkCompanyProjectUpdateInput,
} from "./company-projects"
import type {
  ProjectMarkContact,
  ProjectMarkContactCreateInput,
  ProjectMarkContactRoleInput,
  ProjectMarkContactUpdateInput,
  ProjectMarkLinkedContact,
} from "./contacts"
import type {
  ProjectMarkOpportunity,
  ProjectMarkOpportunityCreateInput,
  ProjectMarkOpportunityStage,
  ProjectMarkOpportunityUpdateInput,
} from "./opportunities"
import type {
  ProjectMarkProfessional,
  ProjectMarkProfessionalCreateInput,
  ProjectMarkProfessionalListOptions,
  ProjectMarkProfessionalUpdateInput,
} from "./professionals"
import type { ProjectMarkWebhook, ProjectMarkWebhookCreateInput } from "./webhooks"
import type {
  ProjectMarkWorkforceTeam,
  ProjectMarkWorkforceTeamCreateInput,
  ProjectMarkWorkforceTeamMember,
  ProjectMarkWorkforceTeamMemberCreateInput,
  ProjectMarkWorkforceTeamMemberUpdateInput,
  ProjectMarkWorkforceTeamUpdateInput,
} from "./workforce"

/**
 * The ProjectMark public API, grouped by resource. Each method names the route it calls, relative
 * to `https://app.projectmark.com/api/v2`.
 */
export interface ProjectMarkClient {
  opportunities: ProjectMarkOpportunitiesResource
  /** The stages of the opportunity pipeline. */
  opportunityStages: ProjectMarkOpportunityStagesResource
  companyProjects: ProjectMarkCompanyProjectsResource
  companies: ProjectMarkCompaniesResource
  contacts: ProjectMarkContactsResource
  professionals: ProjectMarkProfessionalsResource
  webhooks: ProjectMarkWebhooksResource
}

export interface ProjectMarkOpportunitiesResource {
  /** `GET /crm/opportunities`: one page. */
  list(options?: ProjectMarkListOptions): Promise<ProjectMarkOpportunity[]>
  /** Every opportunity, from `options.page` (or the first page) to the last, 500 a request. */
  listAll(options?: ProjectMarkListOptions): AsyncIterable<ProjectMarkOpportunity>
  /** `GET /crm/opportunities/{id}` */
  get(id: ProjectMarkId): Promise<ProjectMarkOpportunity>
  /** `POST /crm/opportunities` */
  create(input: ProjectMarkOpportunityCreateInput): Promise<ProjectMarkOpportunity>
  /** `PUT /crm/opportunities/{id}`. Pass `stageId` to move the opportunity to another stage. */
  update(
    id: ProjectMarkId,
    input: ProjectMarkOpportunityUpdateInput
  ): Promise<ProjectMarkOpportunity>
  /** `DELETE /crm/opportunities/{id}` */
  delete(id: ProjectMarkId): Promise<void>
  /**
   * `POST /crm/opportunities/{id}/identifier/assign`: has ProjectMark give the opportunity its next
   * business id, such as `OPP-0001`. Resolves with ProjectMark's answer as it came: its public
   * guides name the route without describing what it returns.
   */
  assignIdentifier(id: ProjectMarkId): Promise<unknown>
  /** `GET /crm/opportunities/custom-fields/all`: the custom fields opportunities have. */
  customFields(): Promise<ProjectMarkCustomField[]>

  /** `/crm/opportunities/{id}/addresses` */
  addresses: ProjectMarkAddressesResource
  /** `/crm/opportunities/{opportunityId}/contacts/{contactId}` */
  contacts: ProjectMarkContactLinksResource
  /** `/crm/opportunities/{opportunityId}/companies-involved/{companyInvolvedId}` */
  companies: ProjectMarkCompanyLinksResource
  /** `/crm/opportunities/{id}/workforces`: the opportunity's pursuit teams. */
  workforceTeams: ProjectMarkWorkforceTeamsResource
}

export interface ProjectMarkOpportunityStagesResource {
  /** `GET /crm/stages/opportunity` */
  list(): Promise<ProjectMarkOpportunityStage[]>
}

export interface ProjectMarkCompanyProjectsResource {
  /** `GET /crm/company-projects`: one page. */
  list(options?: ProjectMarkListOptions): Promise<ProjectMarkCompanyProject[]>
  /** Every project, from `options.page` (or the first page) to the last, 500 a request. */
  listAll(options?: ProjectMarkListOptions): AsyncIterable<ProjectMarkCompanyProject>
  /** `GET /crm/company-projects/{id}` */
  get(id: ProjectMarkId): Promise<ProjectMarkCompanyProject>
  /** `POST /crm/company-projects` */
  create(input: ProjectMarkCompanyProjectCreateInput): Promise<ProjectMarkCompanyProject>
  /** `PUT /crm/company-projects/{id}` */
  update(
    id: ProjectMarkId,
    input: ProjectMarkCompanyProjectUpdateInput
  ): Promise<ProjectMarkCompanyProject>
  /** `DELETE /crm/company-projects/{id}` */
  delete(id: ProjectMarkId): Promise<void>
  /**
   * `POST /crm/company-projects/{id}/identifier/assign`: has ProjectMark give the project its next
   * business id. Resolves with ProjectMark's answer as it came: its public guides name the route
   * without describing what it returns.
   */
  assignIdentifier(id: ProjectMarkId): Promise<unknown>
  /** `GET /crm/company-projects/custom-fields/all`: the custom fields projects have. */
  customFields(): Promise<ProjectMarkCustomField[]>

  /** `/crm/company-projects/{id}/addresses` */
  addresses: ProjectMarkAddressesResource
  /** `/crm/company-projects/{companyProjectId}/contacts/{contactId}` */
  contacts: ProjectMarkProjectContactLinksResource
  /** `/crm/company-projects/{companyProjectId}/companies-involved/{companyInvolvedId}` */
  companies: ProjectMarkCompanyLinksResource
  /** `/crm/company-projects/{id}/workforces`: the project's teams. */
  workforceTeams: ProjectMarkWorkforceTeamsResource
}

export interface ProjectMarkCompaniesResource {
  /** `GET /crm/companies-involved`: one page. */
  list(options?: ProjectMarkListOptions): Promise<ProjectMarkCompany[]>
  /** Every company, from `options.page` (or the first page) to the last, 500 a request. */
  listAll(options?: ProjectMarkListOptions): AsyncIterable<ProjectMarkCompany>
  /** `GET /crm/companies-involved/{companyInvolvedId}` */
  get(id: ProjectMarkId): Promise<ProjectMarkCompany>
  /** `POST /crm/companies-involved` */
  create(input: ProjectMarkCompanyCreateInput): Promise<ProjectMarkCompany>
  /** `PUT /crm/companies-involved/{companyInvolvedId}` */
  update(id: ProjectMarkId, input: ProjectMarkCompanyUpdateInput): Promise<ProjectMarkCompany>
  /** `DELETE /crm/companies-involved/{companyInvolvedId}` */
  delete(id: ProjectMarkId): Promise<void>
  /** `GET /crm/companies-involved/custom-fields/all`: the custom fields companies have. */
  customFields(): Promise<ProjectMarkCustomField[]>

  /** `/crm/companies-involved/{id}/addresses` */
  addresses: ProjectMarkAddressesResource
}

export interface ProjectMarkContactsResource {
  /** `GET /crm/contacts`: one page. */
  list(options?: ProjectMarkListOptions): Promise<ProjectMarkContact[]>
  /** Every contact, from `options.page` (or the first page) to the last, 500 a request. */
  listAll(options?: ProjectMarkListOptions): AsyncIterable<ProjectMarkContact>
  /** `GET /crm/contacts/{id}` */
  get(id: ProjectMarkId): Promise<ProjectMarkContact>
  /** `POST /crm/contacts` */
  create(input: ProjectMarkContactCreateInput): Promise<ProjectMarkContact>
  /** `PUT /crm/contacts/{id}` */
  update(id: ProjectMarkId, input: ProjectMarkContactUpdateInput): Promise<ProjectMarkContact>
  /** `DELETE /crm/contacts/{id}` */
  delete(id: ProjectMarkId): Promise<void>
  /** `GET /crm/contacts/custom-fields/all`: the custom fields contacts have. */
  customFields(): Promise<ProjectMarkCustomField[]>
  /** `PUT /crm/contacts/{id}/company-involved/{companyInvolvedId}`: puts the contact in a company. */
  setCompany(id: ProjectMarkId, companyId: ProjectMarkId): Promise<ProjectMarkContact>
  /**
   * `DELETE /crm/contacts/{id}/company-involved/{companyInvolvedId}`: takes the contact out of the
   * company. Both records stay.
   */
  removeCompany(id: ProjectMarkId, companyId: ProjectMarkId): Promise<void>

  /** `/crm/contacts/{id}/addresses` */
  addresses: ProjectMarkAddressesResource
}

export interface ProjectMarkProfessionalsResource {
  /** `GET /portfolio/professionals`: one page. */
  list(options?: ProjectMarkProfessionalListOptions): Promise<ProjectMarkProfessional[]>
  /** Every professional, from `options.page` (or the first page) to the last, 500 a request. */
  listAll(options?: ProjectMarkProfessionalListOptions): AsyncIterable<ProjectMarkProfessional>
  /** `GET /portfolio/professionals/{id}` */
  get(id: number): Promise<ProjectMarkProfessional>
  /** `POST /portfolio/professionals` */
  create(input: ProjectMarkProfessionalCreateInput): Promise<ProjectMarkProfessional>
  /** `PUT /portfolio/professionals/{id}` */
  update(id: number, input: ProjectMarkProfessionalUpdateInput): Promise<ProjectMarkProfessional>
  /** `DELETE /portfolio/professionals/{id}` */
  delete(id: number): Promise<void>
  /** `GET /portfolio/professionals/custom-fields/all`: the custom fields professionals have. */
  customFields(): Promise<ProjectMarkCustomField[]>
}

export interface ProjectMarkWebhooksResource {
  /** `GET /crm/webhooks` */
  list(): Promise<ProjectMarkWebhook[]>
  /** `POST /crm/webhooks` */
  create(input: ProjectMarkWebhookCreateInput): Promise<ProjectMarkWebhook>
  /** `DELETE /crm/webhooks/{id}`: ProjectMark stops posting to the webhook's URL. */
  delete(id: string): Promise<void>
}

/** The addresses of one opportunity, project, company or contact. */
export interface ProjectMarkAddressesResource {
  /** `GET /crm/{entity}/{id}/addresses` */
  list(recordId: ProjectMarkId): Promise<ProjectMarkAddress[]>
  /** `PUT /crm/{entity}/{id}/addresses`: the record's addresses become the ones sent. */
  replace(
    recordId: ProjectMarkId,
    addresses: ProjectMarkAddressInput[]
  ): Promise<ProjectMarkAddress[]>
}

/** The contacts of an opportunity. Removing one ends the link: the contact itself stays. */
export interface ProjectMarkContactLinksResource {
  /** `POST …/contacts/{contactId}` */
  add(
    recordId: ProjectMarkId,
    contactId: ProjectMarkId,
    input: ProjectMarkContactRoleInput
  ): Promise<ProjectMarkLinkedContact>
  /** `PUT …/contacts/{contactId}`: changes the contact's role on the record. */
  update(
    recordId: ProjectMarkId,
    contactId: ProjectMarkId,
    input: ProjectMarkContactRoleInput
  ): Promise<ProjectMarkLinkedContact>
  /** `DELETE …/contacts/{contactId}` */
  remove(recordId: ProjectMarkId, contactId: ProjectMarkId): Promise<void>
}

/** The contacts of a project, where a contact can be added without a role. */
export interface ProjectMarkProjectContactLinksResource extends Omit<
  ProjectMarkContactLinksResource,
  "add"
> {
  /** `POST …/contacts/{contactId}` */
  add(
    recordId: ProjectMarkId,
    contactId: ProjectMarkId,
    input?: Partial<ProjectMarkContactRoleInput>
  ): Promise<ProjectMarkLinkedContact>
}

/** The companies of an opportunity or a project. Removing one ends the link: the company stays. */
export interface ProjectMarkCompanyLinksResource {
  /** `POST …/companies-involved/{companyInvolvedId}` */
  add(
    recordId: ProjectMarkId,
    companyId: ProjectMarkId,
    input: ProjectMarkCompanyRoleInput
  ): Promise<ProjectMarkLinkedCompany>
  /** `PUT …/companies-involved/{companyInvolvedId}`: changes the company's role on the record. */
  update(
    recordId: ProjectMarkId,
    companyId: ProjectMarkId,
    input: ProjectMarkCompanyRoleInput
  ): Promise<ProjectMarkLinkedCompany>
  /** `DELETE …/companies-involved/{companyInvolvedId}` */
  remove(recordId: ProjectMarkId, companyId: ProjectMarkId): Promise<void>
}

/** The teams of one opportunity or project. */
export interface ProjectMarkWorkforceTeamsResource {
  /** `GET …/workforces` */
  list(recordId: ProjectMarkId): Promise<ProjectMarkWorkforceTeam[]>
  /** `GET …/workforces/{workforceId}` */
  get(recordId: ProjectMarkId, teamId: string): Promise<ProjectMarkWorkforceTeam>
  /** `POST …/workforces` */
  create(
    recordId: ProjectMarkId,
    input: ProjectMarkWorkforceTeamCreateInput
  ): Promise<ProjectMarkWorkforceTeam>
  /** `PUT …/workforces/{workforceId}` */
  update(
    recordId: ProjectMarkId,
    teamId: string,
    input: ProjectMarkWorkforceTeamUpdateInput
  ): Promise<ProjectMarkWorkforceTeam>
  /** `DELETE …/workforces/{workforceId}` */
  delete(recordId: ProjectMarkId, teamId: string): Promise<void>

  /** `…/workforces/{workforceTeamId}/member` */
  members: ProjectMarkWorkforceTeamMembersResource
}

/** The members of one team. A write resolves with the members ProjectMark answers with. */
export interface ProjectMarkWorkforceTeamMembersResource {
  /** `POST …/workforces/{workforceTeamId}/member`: places a professional on the team. */
  add(
    recordId: ProjectMarkId,
    teamId: string,
    input: ProjectMarkWorkforceTeamMemberCreateInput
  ): Promise<ProjectMarkWorkforceTeamMember[]>
  /** `PUT …/workforces/{workforceTeamId}/member/{id}`: sets the member's custom field values. */
  update(
    recordId: ProjectMarkId,
    teamId: string,
    memberId: string,
    input: ProjectMarkWorkforceTeamMemberUpdateInput
  ): Promise<ProjectMarkWorkforceTeamMember[]>
  /** `DELETE …/workforces/{workforceTeamId}/member/{id}` */
  remove(recordId: ProjectMarkId, teamId: string, memberId: string): Promise<void>
}
