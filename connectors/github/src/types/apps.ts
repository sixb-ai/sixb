import type { GitHubClient } from "./client"
import type { GitHubPage, GitHubPaginationOptions, GitHubUser } from "./common"
import type { GitHubRepository } from "./repos"

/** An account the GitHub App is installed on, and what that installation grants. */
export interface GitHubInstallation {
  readonly id: number
  /** The user or organization that installed the App. */
  readonly account: GitHubUser | null
  /** `selected` when the account chose which repositories the App can reach. */
  readonly repository_selection: "all" | "selected"
  readonly target_type: string
  readonly target_id: number
  readonly app_id: number
  readonly app_slug: string
  readonly html_url: string
  readonly permissions: Readonly<Record<string, string>>
  readonly events: readonly string[]
  readonly created_at: string
  readonly updated_at: string
  /** Set while the account has suspended the App: its requests then fail. */
  readonly suspended_at: string | null
}

export interface GitHubAppInstallationsApi {
  /** Every account the App is installed on, read with the App's own credentials. */
  list(options?: GitHubPaginationOptions): Promise<GitHubPage<GitHubInstallation>>
}

export interface GitHubInstallationRepositoriesApi {
  /** The repositories this installation can reach. */
  list(options?: GitHubPaginationOptions): Promise<GitHubPage<GitHubRepository>>
}

/** A client whose every request uses one installation's token. */
export interface GitHubInstallationClient extends GitHubClient {
  readonly repositories: GitHubInstallationRepositoriesApi
}

/**
 * The client of a connector authenticated as a GitHub App. Without an `installationId`, each
 * request uses the installation of the repository (`/repos/{owner}/{repo}/...`) or organization
 * (`/orgs/{org}/...`) it addresses; any other request needs `installation(id)`.
 */
export interface GitHubAppClient extends GitHubClient {
  readonly installations: GitHubAppInstallationsApi
  /** A client bound to one installation, such as one from `installations.list()`. */
  installation(id: number | string): GitHubInstallationClient
}
