import type { GitHubHttpContext } from "../http"
import { readJson, refPath, repositoryPath, withQuery } from "../http"
import type { GitHubRepositoryTarget } from "../types/common"
import type { GetTreeOptions, GitHubTree, RepositoryGitApi } from "../types/git"

export function createRepositoryGitApi(
  context: GitHubHttpContext,
  target: GitHubRepositoryTarget
): RepositoryGitApi {
  const trees = `${repositoryPath(target)}/git/trees`

  return {
    trees: {
      async get(treeish: string, options?: GetTreeOptions): Promise<GitHubTree> {
        // GitHub lists recursively for any value of `recursive`, `false` included, so it is only
        // sent when asked for.
        const params = new URLSearchParams()
        if (options?.recursive) params.set("recursive", "1")
        return readJson<GitHubTree>(
          await context.http.get(withQuery(`${trees}/${refPath(treeish, "treeish")}`, params), {
            signal: options?.signal,
          })
        )
      },
    },
  }
}
