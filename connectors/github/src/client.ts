import type { RestClient } from "@sixb/connector-rest"
import { createRepositoryActionsApi } from "./resources/actions"
import { createRepositoryAssigneesApi } from "./resources/assignees"
import { createGitHubAttachmentsApi } from "./resources/attachments"
import { createRepositoryBranchesApi } from "./resources/branches"
import { createRepositoryChecksApi } from "./resources/checks"
import { createRepositoryCommitsApi } from "./resources/commits"
import { createRepositoryCompareApi } from "./resources/compare"
import { createRepositoryContentsApi } from "./resources/contents"
import { createRepositoryGitApi } from "./resources/git"
import {
  createAuthenticatedUserIssuesApi,
  createOrganizationIssuesApi,
  createRepositoryIssuesApi,
} from "./resources/issues"
import { createRepositoryLabelsApi } from "./resources/labels"
import {
  createAuthenticatedUserOrganizationMembershipsApi,
  createOrganizationInvitationsApi,
  createOrganizationMembersApi,
  createOrganizationOutsideCollaboratorsApi,
} from "./resources/members"
import { createRepositoryMilestonesApi } from "./resources/milestones"
import { createRepositoryPullRequestsApi } from "./resources/pulls"
import { createRepositoryReleasesApi } from "./resources/releases"
import {
  createAuthenticatedUserRepositoriesApi,
  createOrganizationRepositoriesApi,
  createRepositoryApi,
} from "./resources/repos"
import { createRepositoryStacksApi } from "./resources/stacks"
import { createGitHubUsersApi } from "./resources/users"
import type { GitHubClient } from "./types/client"

export function createGitHubClient(http: RestClient, apiBaseUrl: URL): GitHubClient {
  const context = { http, apiBaseUrl }
  return {
    repos: createAuthenticatedUserRepositoriesApi(context),
    issues: createAuthenticatedUserIssuesApi(context),
    users: createGitHubUsersApi(context),
    memberships: createAuthenticatedUserOrganizationMembershipsApi(context),
    attachments: createGitHubAttachmentsApi(context),
    repo: (target) => ({
      ...createRepositoryApi(context, target),
      actions: createRepositoryActionsApi(context, target),
      assignees: createRepositoryAssigneesApi(context, target),
      branches: createRepositoryBranchesApi(context, target),
      checks: createRepositoryChecksApi(context, target),
      commits: createRepositoryCommitsApi(context, target),
      ...createRepositoryCompareApi(context, target),
      contents: createRepositoryContentsApi(context, target),
      git: createRepositoryGitApi(context, target),
      issues: createRepositoryIssuesApi(context, target),
      labels: createRepositoryLabelsApi(context, target),
      milestones: createRepositoryMilestonesApi(context, target),
      pulls: createRepositoryPullRequestsApi(context, target),
      stacks: createRepositoryStacksApi(context, target),
      releases: createRepositoryReleasesApi(context, target),
    }),
    org: (org) => ({
      repos: createOrganizationRepositoriesApi(context, org),
      issues: createOrganizationIssuesApi(context, org),
      members: createOrganizationMembersApi(context, org),
      outsideCollaborators: createOrganizationOutsideCollaboratorsApi(context, org),
      invitations: createOrganizationInvitationsApi(context, org),
    }),
  }
}
