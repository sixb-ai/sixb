import type { ProcoreHttp } from "./http"
import { createCompaniesResource } from "./resources/companies"
import { createProjectRolesResource } from "./resources/project-roles"
import { createProjectStagesResource } from "./resources/project-stages"
import { createProjectsResource } from "./resources/projects"
import { createCompanyUsersResource } from "./resources/users"
import { createWebhooksResource } from "./resources/webhooks"
import type { ProcoreClient, ProcoreCompanyClient } from "./types"
import { id } from "./validation"

export function createProcoreClient(http: ProcoreHttp): ProcoreClient {
  return {
    companies: createCompaniesResource(http),

    company(companyId): ProcoreCompanyClient {
      id(companyId, "companyId")

      return {
        companyId,
        projects: createProjectsResource(http, companyId),
        projectStages: createProjectStagesResource(http, companyId),
        projectRoles: createProjectRolesResource(http, companyId),
        users: createCompanyUsersResource(http, companyId),
        webhooks: createWebhooksResource(http, companyId),

        projectWebhooks(projectId) {
          return createWebhooksResource(http, companyId, projectId)
        },
      }
    },
  }
}
