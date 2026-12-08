import type { ProjectMarkHttp } from "./http"
import { createCompaniesResource } from "./resources/companies"
import { createCompanyProjectsResource } from "./resources/company-projects"
import { createContactsResource } from "./resources/contacts"
import {
  createOpportunitiesResource,
  createOpportunityStagesResource,
} from "./resources/opportunities"
import { createProfessionalsResource } from "./resources/professionals"
import { createWebhooksResource } from "./resources/webhooks"
import type { ProjectMarkClient } from "./types"

export function createProjectMarkClient(http: ProjectMarkHttp): ProjectMarkClient {
  return {
    opportunities: createOpportunitiesResource(http),
    opportunityStages: createOpportunityStagesResource(http),
    companyProjects: createCompanyProjectsResource(http),
    companies: createCompaniesResource(http),
    contacts: createContactsResource(http),
    professionals: createProfessionalsResource(http),
    webhooks: createWebhooksResource(http),
  }
}
