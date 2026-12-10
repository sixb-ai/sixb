import type { GitHubHttpContext } from "../http"
import { applyPaging, readPage, readWrappedPage, resolvePagePath, withQuery } from "../http"
import type {
  GitHubAppInstallationsApi,
  GitHubInstallation,
  GitHubInstallationRepositoriesApi,
} from "../types/apps"
import type { GitHubPage, GitHubPaginationOptions } from "../types/common"
import type { GitHubRepository } from "../types/repos"

/** Reads with the App's JWT, which only `/app` endpoints accept. */
export function createAppInstallationsApi(context: GitHubHttpContext): GitHubAppInstallationsApi {
  return {
    async list(options?: GitHubPaginationOptions): Promise<GitHubPage<GitHubInstallation>> {
      const params = new URLSearchParams()
      applyPaging(params, options)
      return readPage<GitHubInstallation>(
        await context.http.get(resolvePagePath(withQuery("/app/installations", params), options)),
        context.apiBaseUrl
      )
    },
  }
}

/** Reads with one installation's token. */
export function createInstallationRepositoriesApi(
  context: GitHubHttpContext
): GitHubInstallationRepositoriesApi {
  return {
    async list(options?: GitHubPaginationOptions): Promise<GitHubPage<GitHubRepository>> {
      const params = new URLSearchParams()
      applyPaging(params, options)
      const path = withQuery("/installation/repositories", params)
      return readWrappedPage<GitHubRepository>(
        await context.http.get(resolvePagePath(path, options)),
        context.apiBaseUrl,
        "repositories"
      )
    },
  }
}
