import { afterEach, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { noopLogger } from "@sixb/core"
import type {
  GitHubClient,
  GitHubEventContext,
  GitHubIssueEvent,
  GitHubRepositoryScope,
} from "../src"
import { github, GitHubApiError, githubEventsWebhook } from "../src"

const CONTEXT = {
  projectId: "demo",
  connectorId: "github",
  signal: new AbortController().signal,
}

type VerifyCtx = Parameters<NonNullable<ReturnType<typeof githubEventsWebhook>["verify"]>>[0]
type HandleCtx = Parameters<ReturnType<typeof githubEventsWebhook>["handle"]>[0]

interface RecordedRequest {
  readonly url: URL
  readonly method: string
  readonly headers: Headers
  readonly body?: unknown
  /** The body as handed to fetch, for binary uploads. */
  readonly rawBody?: unknown
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Replaces fetch with a recorder; `respond` receives each request and its 1-based index. */
function record(
  respond: (request: RecordedRequest, index: number) => Response = () => json([])
): RecordedRequest[] {
  const calls: RecordedRequest[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      rawBody: init?.body,
    }
    calls.push(request)
    return respond(request, calls.length)
  }) as typeof fetch
  return calls
}

function json(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  })
}

function nextLink(url: string): ResponseInit {
  return { headers: { link: `<${url}>; rel="next"` } }
}

function pageToken(path: string): string {
  return Buffer.from(path).toString("base64url")
}

const connect = (baseUrl?: string) => github({ token: "t", baseUrl }).connect(CONTEXT)
const webRepo = { owner: "acme", repo: "web" }

describe("github connector", () => {
  test("connects with GitHub auth headers and sends no paging params unless asked", async () => {
    const calls = record()

    const adapter = github({ token: "pat-123" })
    const client = await adapter.connect(CONTEXT)
    await client.repos.listForAuthenticatedUser()

    expect(adapter.type).toBe("github")
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer pat-123")
    expect(calls[0]?.headers.get("x-github-api-version")).toBe("2022-11-28")
    expect([...(calls[0]?.url.searchParams.keys() ?? [])]).toEqual([])
  })

  // The issue list includes a pull request because GitHub returns them from issue endpoints.
  const listItems = [
    { id: 1, number: 1, title: "bug" },
    { id: 2, number: 2, title: "pr", pull_request: { url: "x" } },
  ]

  test.each([
    [
      "repos.listForAuthenticatedUser",
      (client: GitHubClient) =>
        client.repos.listForAuthenticatedUser({
          visibility: "private",
          affiliation: ["owner", "collaborator"],
          sort: "updated",
          direction: "desc",
          since: "2026-01-01T00:00:00Z",
          before: "2026-02-01T00:00:00Z",
        }),
      "/user/repos",
      {
        visibility: "private",
        affiliation: "owner,collaborator",
        sort: "updated",
        direction: "desc",
        since: "2026-01-01T00:00:00Z",
        before: "2026-02-01T00:00:00Z",
      },
    ],
    [
      "org().repos.list",
      (client: GitHubClient) =>
        client.org("acme").repos.list({ type: "sources", sort: "full_name", direction: "asc" }),
      "/orgs/acme/repos",
      { type: "sources", sort: "full_name", direction: "asc" },
    ],
    [
      "issues.listForAuthenticatedUser",
      (client: GitHubClient) =>
        client.issues.listForAuthenticatedUser({
          filter: "created",
          state: "all",
          labels: ["bug", "ui"],
          sort: "updated",
          direction: "asc",
          since: "2026-01-01T00:00:00Z",
          collab: true,
          orgs: false,
          owned: true,
          pulls: false,
        }),
      "/issues",
      {
        filter: "created",
        state: "all",
        labels: "bug,ui",
        sort: "updated",
        direction: "asc",
        since: "2026-01-01T00:00:00Z",
        collab: "true",
        orgs: "false",
        owned: "true",
        pulls: "false",
      },
    ],
    [
      "org().issues.listForAuthenticatedUser",
      (client: GitHubClient) =>
        client.org("acme").issues.listForAuthenticatedUser({
          filter: "mentioned",
          state: "open",
          labels: ["bug"],
          type: "Incident",
          sort: "comments",
          direction: "desc",
          since: "2026-01-01T00:00:00Z",
        }),
      "/orgs/acme/issues",
      {
        filter: "mentioned",
        state: "open",
        labels: "bug",
        type: "Incident",
        sort: "comments",
        direction: "desc",
        since: "2026-01-01T00:00:00Z",
      },
    ],
    [
      "repo().issues.list",
      (client: GitHubClient) =>
        client.repo(webRepo).issues.list({
          milestone: "none",
          state: "all",
          assignee: "octocat",
          type: "Incident",
          creator: "mona",
          mentioned: "hubot",
          issueFieldValues: "priority:Urgent,severity:High",
          labels: ["bug", "ui"],
          sort: "comments",
          direction: "asc",
          since: "2026-01-01T00:00:00Z",
        }),
      "/repos/acme/web/issues",
      {
        milestone: "none",
        state: "all",
        assignee: "octocat",
        type: "Incident",
        creator: "mona",
        mentioned: "hubot",
        issue_field_values: "priority:Urgent,severity:High",
        labels: "bug,ui",
        sort: "comments",
        direction: "asc",
        since: "2026-01-01T00:00:00Z",
      },
    ],
    [
      "repo().issues.comments.list",
      (client: GitHubClient) =>
        client.repo(webRepo).issues.comments.list(7, {
          pageSize: 50,
          since: "2026-01-01T00:00:00Z",
        }),
      "/repos/acme/web/issues/7/comments",
      { per_page: "50", since: "2026-01-01T00:00:00Z" },
    ],
    [
      "repo().branches.list",
      (client: GitHubClient) =>
        client.repo(webRepo).branches.list({ protected: true, pageSize: 50 }),
      "/repos/acme/web/branches",
      { protected: "true", per_page: "50" },
    ],
    [
      "repo().branches.list unprotected",
      (client: GitHubClient) => client.repo(webRepo).branches.list({ protected: false }),
      "/repos/acme/web/branches",
      { protected: "false" },
    ],
    [
      "repo().releases.list",
      (client: GitHubClient) => client.repo(webRepo).releases.list({ pageSize: 50 }),
      "/repos/acme/web/releases",
      { per_page: "50" },
    ],
    [
      "repo().releases.assets.list",
      (client: GitHubClient) => client.repo(webRepo).releases.assets.list(7, { pageSize: 50 }),
      "/repos/acme/web/releases/7/assets",
      { per_page: "50" },
    ],
    [
      "repo().releases.reactions.list",
      (client: GitHubClient) =>
        client.repo(webRepo).releases.reactions.list(7, { content: "rocket", pageSize: 50 }),
      "/repos/acme/web/releases/7/reactions",
      { content: "rocket", per_page: "50" },
    ],
    [
      "repo().pulls.list",
      (client: GitHubClient) =>
        client.repo(webRepo).pulls.list({
          state: "closed",
          head: "acme:feature/login",
          base: "main",
          sort: "long-running",
          direction: "asc",
          pageSize: 50,
        }),
      "/repos/acme/web/pulls",
      {
        state: "closed",
        head: "acme:feature/login",
        base: "main",
        sort: "long-running",
        direction: "asc",
        per_page: "50",
      },
    ],
    [
      "repo().pulls.list unfiltered",
      (client: GitHubClient) => client.repo(webRepo).pulls.list(),
      "/repos/acme/web/pulls",
      {},
    ],
    [
      "repo().pulls.reviews.list",
      (client: GitHubClient) => client.repo(webRepo).pulls.reviews.list(12, { pageSize: 50 }),
      "/repos/acme/web/pulls/12/reviews",
      { per_page: "50" },
    ],
    [
      "repo().stacks.list for one pull request",
      (client: GitHubClient) =>
        client.repo(webRepo).stacks.list({ pullRequest: 1086, pageSize: 50 }),
      "/repos/acme/web/stacks",
      { pull_request: "1086", per_page: "50" },
    ],
    [
      "repo().stacks.list unfiltered",
      (client: GitHubClient) => client.repo(webRepo).stacks.list(),
      "/repos/acme/web/stacks",
      {},
    ],
    [
      "repo().labels.list",
      (client: GitHubClient) => client.repo(webRepo).labels.list({ pageSize: 100 }),
      "/repos/acme/web/labels",
      { per_page: "100" },
    ],
    [
      "repo().assignees.list",
      (client: GitHubClient) => client.repo(webRepo).assignees.list({ pageSize: 100 }),
      "/repos/acme/web/assignees",
      { per_page: "100" },
    ],
    [
      "repo().milestones.list",
      (client: GitHubClient) =>
        client
          .repo(webRepo)
          .milestones.list({ state: "all", sort: "completeness", direction: "desc", pageSize: 50 }),
      "/repos/acme/web/milestones",
      { state: "all", sort: "completeness", direction: "desc", per_page: "50" },
    ],
    [
      "repo().milestones.list unfiltered",
      (client: GitHubClient) => client.repo(webRepo).milestones.list(),
      "/repos/acme/web/milestones",
      {},
    ],
    [
      "repo().issues.timeline",
      (client: GitHubClient) => client.repo(webRepo).issues.timeline(7, { pageSize: 100 }),
      "/repos/acme/web/issues/7/timeline",
      { per_page: "100" },
    ],
    [
      "repo().issues.subIssues.list",
      (client: GitHubClient) => client.repo(webRepo).issues.subIssues.list(7, { pageSize: 50 }),
      "/repos/acme/web/issues/7/sub_issues",
      { per_page: "50" },
    ],
    [
      "repo().issues.dependencies.blockedBy",
      (client: GitHubClient) => client.repo(webRepo).issues.dependencies.blockedBy(7),
      "/repos/acme/web/issues/7/dependencies/blocked_by",
      {},
    ],
    [
      "repo().issues.dependencies.blocking",
      (client: GitHubClient) => client.repo(webRepo).issues.dependencies.blocking(7),
      "/repos/acme/web/issues/7/dependencies/blocking",
      {},
    ],
    [
      "repo().issues.comments.listForRepository",
      (client: GitHubClient) =>
        client.repo(webRepo).issues.comments.listForRepository({
          since: "2026-11-01T00:00:00Z",
          sort: "updated",
          direction: "asc",
          pageSize: 100,
        }),
      "/repos/acme/web/issues/comments",
      { since: "2026-11-01T00:00:00Z", sort: "updated", direction: "asc", per_page: "100" },
    ],
    [
      "repo().issues.comments.listForRepository unfiltered",
      (client: GitHubClient) => client.repo(webRepo).issues.comments.listForRepository(),
      "/repos/acme/web/issues/comments",
      {},
    ],
    [
      "repo().commits.list",
      (client: GitHubClient) =>
        client.repo(webRepo).commits.list({
          sha: "release/1.0",
          path: "src/app.ts",
          author: "mona",
          committer: "hubot",
          since: "2026-10-01T00:00:00Z",
          until: "2026-11-01T00:00:00Z",
          pageSize: 50,
        }),
      "/repos/acme/web/commits",
      {
        sha: "release/1.0",
        path: "src/app.ts",
        author: "mona",
        committer: "hubot",
        since: "2026-10-01T00:00:00Z",
        until: "2026-11-01T00:00:00Z",
        per_page: "50",
      },
    ],
    [
      "repo().commits.list unfiltered",
      (client: GitHubClient) => client.repo(webRepo).commits.list(),
      "/repos/acme/web/commits",
      {},
    ],
  ] as const)(
    "%s maps its filters and returns GitHub's items",
    async (_name, list, path, query) => {
      const calls = record(() => json(listItems))
      const client = await connect()

      const page = await list(client)

      expect(calls).toHaveLength(1)
      expect(calls[0]?.url.pathname).toBe(path)
      expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual(query)
      expect(page.items).toEqual(listItems as never)
    }
  )

  type RequestCase = readonly [
    name: string,
    run: (client: GitHubClient) => Promise<unknown>,
    method: string,
    path: string,
    body: unknown,
  ]
  const requests: readonly RequestCase[] = [
    ["repo().get", (c) => c.repo(webRepo).get(), "GET", "/repos/acme/web", undefined],
    [
      "repo().issues.get",
      (c) => c.repo(webRepo).issues.get(7),
      "GET",
      "/repos/acme/web/issues/7",
      undefined,
    ],
    [
      "repo().issues.create",
      (c) =>
        c.repo(webRepo).issues.create({
          title: "Bug",
          labels: ["triage"],
          issueFieldValues: [{ fieldId: 42, value: ["High"] }],
          type: "Incident",
        }),
      "POST",
      "/repos/acme/web/issues",
      {
        title: "Bug",
        labels: ["triage"],
        issue_field_values: [{ field_id: 42, value: ["High"] }],
        type: "Incident",
      },
    ],
    [
      "repo().issues.update",
      (c) => c.repo(webRepo).issues.update(7, { title: "Renamed", stateReason: "reopened" }),
      "PATCH",
      "/repos/acme/web/issues/7",
      { title: "Renamed", state_reason: "reopened" },
    ],
    [
      "repo().issues.comments.create",
      (c) => c.repo(webRepo).issues.comments.create(7, { body: "Me too" }),
      "POST",
      "/repos/acme/web/issues/7/comments",
      { body: "Me too" },
    ],
    [
      "repo().issues.comments.get",
      (c) => c.repo(webRepo).issues.comments.get(99),
      "GET",
      "/repos/acme/web/issues/comments/99",
      undefined,
    ],
    [
      "repo().issues.comments.update",
      (c) => c.repo(webRepo).issues.comments.update(99, { body: "Updated" }),
      "PATCH",
      "/repos/acme/web/issues/comments/99",
      { body: "Updated" },
    ],
    [
      "repo().issues.comments.delete",
      (c) => c.repo(webRepo).issues.comments.delete(99),
      "DELETE",
      "/repos/acme/web/issues/comments/99",
      undefined,
    ],
    [
      "repo().branches.get",
      (c) => c.repo(webRepo).branches.get("feature/login"),
      "GET",
      "/repos/acme/web/branches/feature%2Flogin",
      undefined,
    ],
    [
      "repo().pulls.get",
      (c) => c.repo(webRepo).pulls.get(12),
      "GET",
      "/repos/acme/web/pulls/12",
      undefined,
    ],
    [
      "repo().stacks.get",
      (c) => c.repo(webRepo).stacks.get(1085),
      "GET",
      "/repos/acme/web/stacks/1085",
      undefined,
    ],
    // Reproduce: build the label path with the raw name instead of `pathPart`; the space and the
    // slash then reach GitHub unencoded and name another path.
    [
      "repo().labels.get with a space",
      (c) => c.repo(webRepo).labels.get("good first issue"),
      "GET",
      "/repos/acme/web/labels/good%20first%20issue",
      undefined,
    ],
    [
      "repo().labels.get with a slash",
      (c) => c.repo(webRepo).labels.get("area/ui"),
      "GET",
      "/repos/acme/web/labels/area%2Fui",
      undefined,
    ],
    [
      "repo().labels.create",
      (c) =>
        c.repo(webRepo).labels.create({ name: "bug", color: "#D73A4A", description: "Broken" }),
      "POST",
      "/repos/acme/web/labels",
      { name: "bug", color: "d73a4a", description: "Broken" },
    ],
    [
      "repo().labels.update",
      (c) => c.repo(webRepo).labels.update("area/ui", { newName: "area/app", color: "0E8A16" }),
      "PATCH",
      "/repos/acme/web/labels/area%2Fui",
      { new_name: "area/app", color: "0e8a16" },
    ],
    [
      "repo().labels.delete",
      (c) => c.repo(webRepo).labels.delete("wontfix"),
      "DELETE",
      "/repos/acme/web/labels/wontfix",
      undefined,
    ],
    [
      "repo().milestones.get",
      (c) => c.repo(webRepo).milestones.get(3),
      "GET",
      "/repos/acme/web/milestones/3",
      undefined,
    ],
    [
      "repo().commits.get by SHA",
      (c) => c.repo(webRepo).commits.get("6dcb09b5b57875f334f61aebed695e2e4193db5e"),
      "GET",
      "/repos/acme/web/commits/6dcb09b5b57875f334f61aebed695e2e4193db5e",
      undefined,
    ],
    // Reproduce: build the commit path with the raw ref instead of `pathPart`; the slash then
    // splits it into two segments.
    [
      "repo().commits.get by branch",
      (c) => c.repo(webRepo).commits.get("release/1.0"),
      "GET",
      "/repos/acme/web/commits/release%2F1.0",
      undefined,
    ],
    [
      "repo().releases.getByTag",
      (c) => c.repo(webRepo).releases.getByTag("@sixb/core@0.1.5"),
      "GET",
      "/repos/acme/web/releases/tags/%40sixb%2Fcore%400.1.5",
      undefined,
    ],
    [
      "repo().releases.get",
      (c) => c.repo(webRepo).releases.get(7),
      "GET",
      "/repos/acme/web/releases/7",
      undefined,
    ],
    [
      "repo().releases.getLatest",
      (c) => c.repo(webRepo).releases.getLatest(),
      "GET",
      "/repos/acme/web/releases/latest",
      undefined,
    ],
    [
      "repo().releases.create",
      (c) =>
        c.repo(webRepo).releases.create({
          tagName: "v1.0.0",
          targetCommitish: "main",
          draft: true,
          generateReleaseNotes: true,
          makeLatest: false,
        }),
      "POST",
      "/repos/acme/web/releases",
      {
        tag_name: "v1.0.0",
        target_commitish: "main",
        draft: true,
        generate_release_notes: true,
        make_latest: "false",
      },
    ],
    [
      "repo().releases.update",
      (c) =>
        c.repo(webRepo).releases.update(7, {
          name: "1.0.0",
          draft: false,
          discussionCategoryName: "Announcements",
          makeLatest: "legacy",
        }),
      "PATCH",
      "/repos/acme/web/releases/7",
      {
        name: "1.0.0",
        draft: false,
        discussion_category_name: "Announcements",
        make_latest: "legacy",
      },
    ],
    [
      "repo().releases.delete",
      (c) => c.repo(webRepo).releases.delete(7),
      "DELETE",
      "/repos/acme/web/releases/7",
      undefined,
    ],
    [
      "repo().releases.generateNotes",
      (c) =>
        c.repo(webRepo).releases.generateNotes({ tagName: "v1.1.0", previousTagName: "v1.0.0" }),
      "POST",
      "/repos/acme/web/releases/generate-notes",
      { tag_name: "v1.1.0", previous_tag_name: "v1.0.0" },
    ],
    [
      "repo().releases.assets.get",
      (c) => c.repo(webRepo).releases.assets.get(99),
      "GET",
      "/repos/acme/web/releases/assets/99",
      undefined,
    ],
    [
      "repo().releases.assets.update",
      (c) => c.repo(webRepo).releases.assets.update(99, { label: "macOS build" }),
      "PATCH",
      "/repos/acme/web/releases/assets/99",
      { label: "macOS build" },
    ],
    [
      "repo().releases.assets.delete",
      (c) => c.repo(webRepo).releases.assets.delete(99),
      "DELETE",
      "/repos/acme/web/releases/assets/99",
      undefined,
    ],
    [
      "repo().releases.reactions.create",
      (c) => c.repo(webRepo).releases.reactions.create(7, { content: "heart" }),
      "POST",
      "/repos/acme/web/releases/7/reactions",
      { content: "heart" },
    ],
    [
      "repo().releases.reactions.delete",
      (c) => c.repo(webRepo).releases.reactions.delete(7, 5),
      "DELETE",
      "/repos/acme/web/releases/7/reactions/5",
      undefined,
    ],
  ]

  test.each(requests)("%s sends its documented request", async (_name, run, method, path, body) => {
    // DELETE answers 204 and resolves to nothing; every other call decodes GitHub's JSON.
    const resource = method === "DELETE" ? undefined : { id: 99, number: 7, name: "web" }
    const calls = record(() => (resource ? json(resource) : new Response(null, { status: 204 })))
    const client = await connect()

    const result = await run(client)

    expect(calls).toHaveLength(1)
    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([method, path])
    expect(calls[0]?.body).toEqual(body)
    expect(result).toEqual(resource)
  })

  test("follows the pageToken encoded from GitHub's Link header", async () => {
    const calls = record((_, index) =>
      json(
        [{ id: index, name: `repo-${index}` }],
        index === 1 ? nextLink("https://api.github.com/user/repos?per_page=1&page=2") : undefined
      )
    )
    const client = await connect()

    const first = await client.repos.listForAuthenticatedUser({ pageSize: 1 })
    const second = await client.repos.listForAuthenticatedUser({ pageToken: first.nextPageToken })

    expect(calls[0]?.url.searchParams.get("per_page")).toBe("1")
    expect(first).toMatchObject({ items: [{ id: 1 }], hasMore: true })
    expect(calls[1]?.url.searchParams.get("page")).toBe("2")
    expect(second).toMatchObject({ items: [{ id: 2 }], hasMore: false, nextPageToken: undefined })
  })

  test("follows a branch page's next link with its protected filter", async () => {
    const calls = record((_, index) =>
      json(
        [{ name: `release/${index}`, commit: { sha: `sha-${index}`, url: "x" }, protected: true }],
        index === 1
          ? nextLink("https://api.github.com/repos/acme/web/branches?protected=true&page=2")
          : undefined
      )
    )
    const branches = (await connect()).repo(webRepo).branches

    const first = await branches.list({ protected: true })
    const second = await branches.list({ pageToken: first.nextPageToken })

    expect(first).toMatchObject({ items: [{ name: "release/1" }], hasMore: true })
    expect(calls[1]?.url.pathname).toBe("/repos/acme/web/branches")
    expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toEqual({
      protected: "true",
      page: "2",
    })
    expect(second).toMatchObject({ items: [{ name: "release/2" }], hasMore: false })
  })

  test("follows a commit page's next link with its filters", async () => {
    const calls = record((_, index) =>
      json(
        [{ sha: `sha-${index}` }],
        index === 1
          ? nextLink(
              "https://api.github.com/repos/acme/web/commits?sha=main&since=2026-10-01T00%3A00%3A00Z&page=2"
            )
          : undefined
      )
    )
    const commits = (await connect()).repo(webRepo).commits

    const first = await commits.list({ sha: "main", since: "2026-10-01T00:00:00Z" })
    const second = await commits.list({ pageToken: first.nextPageToken })

    expect(first).toMatchObject({ items: [{ sha: "sha-1" }], hasMore: true })
    expect(calls[1]?.url.pathname).toBe("/repos/acme/web/commits")
    expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toEqual({
      sha: "main",
      since: "2026-10-01T00:00:00Z",
      page: "2",
    })
    expect(second).toMatchObject({ items: [{ sha: "sha-2" }], hasMore: false })
  })

  test("rejects caller-provided pageTokens that decode to absolute URLs", async () => {
    const calls = record()
    const client = await connect()

    await expect(
      client.repos.listForAuthenticatedUser({
        pageToken: pageToken("https://evil.example/repos?page=2"),
      })
    ).rejects.toThrow("Invalid pageToken")

    expect(calls).toHaveLength(0)
  })

  test("rejects pagination Link URLs outside the configured API base", async () => {
    const calls = record(() =>
      json([{ id: 1, name: "one" }], nextLink("https://evil.example/user/repos?page=2"))
    )
    const client = await connect()

    await expect(client.repos.listForAuthenticatedUser()).rejects.toThrow(
      "Refusing pagination URL outside the configured API base"
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.origin).toBe("https://api.github.com")
  })

  test("keeps trusted pageToken paths within a configured API base path", async () => {
    const calls = record((_, index) =>
      json(
        [{ id: index, name: `repo-${index}` }],
        index === 1 ? nextLink("https://ghe.example.com/api/v3/user/repos?page=2") : undefined
      )
    )
    const client = await connect("https://ghe.example.com/api/v3/")

    const first = await client.repos.listForAuthenticatedUser()
    await client.repos.listForAuthenticatedUser({ pageToken: first.nextPageToken })

    expect(calls[1]?.url.pathname).toBe("/api/v3/user/repos")
  })

  // Shapes as GitHub returned them for sixb-ai/sixb's stack #1085, trimmed to the fields read.
  test("reads where a pull request sits in its stack, and the stack's pull requests from the bottom up", async () => {
    const stack = {
      id: 3203111,
      number: 1085,
      base: { ref: "main", sha: "abae626" },
      size: 5,
      position: 5,
    }
    const branch = (ref: string) => ({
      ref,
      sha: `${ref}-sha`,
      repo: { id: 1, name: "web", url: "https://api.github.com/repos/acme/web" },
    })
    record((request) => {
      if (request.url.pathname.endsWith("/pulls")) {
        return json([
          { number: 1087, title: "Standalone" },
          { number: 1086, title: "Top of the stack", stack },
        ])
      }
      return json({
        id: 3203111,
        node_id: "PRS_1",
        number: 1085,
        url: "https://api.github.com/repos/acme/web/stacks/1085",
        base: { ref: "main" },
        open: true,
        created_at: "2026-11-07T20:50:28Z",
        pull_requests: [
          {
            number: 1081,
            title: "Examples",
            state: "open",
            draft: true,
            merged_at: null,
            base: branch("main"),
            head: branch("examples-upgrades"),
          },
          {
            number: 1086,
            title: "Launch",
            state: "open",
            draft: false,
            merged_at: null,
            base: branch("phone/shell"),
            head: branch("phone/launch"),
          },
        ],
      })
    })
    const repo = (await connect()).repo(webRepo)

    const page = await repo.pulls.list()
    const [standalone, stacked] = page.items
    const detail = await repo.stacks.get(stacked!.stack!.number)

    expect(standalone?.stack).toBeUndefined()
    expect(stacked?.stack).toEqual(stack)
    expect(
      detail.pull_requests.map(({ number, base, head }) => [number, base.ref, head.ref])
    ).toEqual([
      [1081, "main", "examples-upgrades"],
      [1086, "phone/shell", "phone/launch"],
    ])
  })

  test("checks whether a user can be assigned", async () => {
    const calls = record((request) =>
      request.url.pathname.endsWith("/mona")
        ? new Response(null, { status: 204 })
        : request.url.pathname.endsWith("/octocat")
          ? new Response(null, { status: 404 })
          : json({ message: "Forbidden" }, { status: 403 })
    )
    const assignees = (await connect()).repo(webRepo).assignees

    expect(await assignees.check("mona")).toBe(true)
    expect(await assignees.check("octocat")).toBe(false)
    const failure: unknown = await assignees.check("hubot").catch((caught) => caught)

    expect(calls.map(({ url }) => url.pathname)).toEqual([
      "/repos/acme/web/assignees/mona",
      "/repos/acme/web/assignees/octocat",
      "/repos/acme/web/assignees/hubot",
    ])
    expect(failure).toBeInstanceOf(GitHubApiError)
  })

  // Reproduce: drop the 404 branch in `issues.parent()` and the first call throws; return null
  // without reading the issue and the missing issue resolves instead of throwing.
  test("reads an issue's parent, null without one, and throws for a missing issue or other failures", async () => {
    const calls = record((request) => {
      const [, , , , , number, parent] = request.url.pathname.split("/")
      if (number === "289183") return json({ number: 289180, title: "Claude agent" })
      if (number === "334519") {
        return parent
          ? json({ message: "No parent issue found" }, { status: 404 })
          : json({ number: 334519 })
      }
      if (number === "404") return json({ message: "Not Found" }, { status: 404 })
      return json({ message: "Forbidden" }, { status: 403 })
    })
    const issues = (await connect()).repo(webRepo).issues

    expect(await issues.parent(334519)).toBeNull()
    expect(calls.map(({ url }) => url.pathname)).toEqual([
      "/repos/acme/web/issues/334519/parent",
      "/repos/acme/web/issues/334519",
    ])
    expect(await issues.parent(289183)).toMatchObject({ number: 289180 })
    expect(await issues.parent(404).catch((caught) => caught)).toMatchObject({ status: 404 })
    expect(await issues.parent(1).catch((caught) => caught)).toBeInstanceOf(GitHubApiError)
  })

  // Entries shaped as GitHub returned them for microsoft/vscode#289180 and cli/cli#14963.
  test("narrows a timeline's entries by event", async () => {
    const actor = { login: "mona", id: 1 }
    const event = (fields: Record<string, unknown>) => ({
      id: 1,
      node_id: "E_1",
      url: "https://api.github.com/repos/acme/web/issues/events/1",
      actor,
      commit_id: null,
      commit_url: null,
      created_at: "2026-01-20T19:24:58Z",
      ...fields,
    })
    record(() =>
      json([
        event({ event: "labeled", label: { name: "bug", color: "d73a4a" } }),
        event({
          event: "sub_issue_added",
          sub_issue: {
            number: 289183,
            title: "Race condition",
            state: "closed",
            state_reason: null,
            repository: { id: 41881900, name: "vscode", full_name: "microsoft/vscode" },
          },
        }),
        event({ event: "renamed", rename: { from: "Old", to: "New" } }),
        {
          event: "commented",
          id: 2,
          node_id: "IC_2",
          url: "u",
          html_url: "h",
          issue_url: "i",
          body: "Looks good",
          user: actor,
          actor,
          author_association: "MEMBER",
          created_at: "2026-01-21T00:00:00Z",
          updated_at: "2026-01-21T00:00:00Z",
        },
        {
          event: "cross-referenced",
          actor,
          created_at: "2026-01-22T00:00:00Z",
          updated_at: "2026-01-22T00:00:00Z",
          source: { type: "issue", issue: { number: 290001, pull_request: { url: "p" } } },
        },
        event({ event: "closed", state_reason: "completed" }),
      ])
    )
    const page = await (await connect()).repo(webRepo).issues.timeline(289180)

    const summary = page.items.map((entry) => {
      switch (entry.event) {
        case "labeled":
          return `labeled ${entry.label.name}`
        case "sub_issue_added":
          return `added #${entry.sub_issue.number}`
        case "renamed":
          return `renamed to ${entry.rename.to}`
        case "commented":
          return `${entry.user.login}: ${entry.body}`
        case "cross-referenced":
          return `mentioned in #${entry.source.issue.number}`
        case "closed":
          return `closed as ${entry.state_reason}`
        default:
          return entry.event
      }
    })

    expect(summary).toEqual([
      "labeled bug",
      "added #289183",
      "renamed to New",
      "mona: Looks good",
      "mentioned in #290001",
      "closed as completed",
    ])
  })

  test("rejects invalid issue, pull and comment ids, release tags, branch names and commit refs before requesting", async () => {
    const calls = record()
    const { assignees, branches, commits, issues, labels, milestones, pulls, releases, stacks } = (
      await connect()
    ).repo(webRepo)

    await expect(branches.get(" ")).rejects.toThrow("branch must not be empty")
    await expect(commits.get(" ")).rejects.toThrow("ref must not be empty")
    await expect(pulls.get(0)).rejects.toThrow("pullNumber must be a positive integer")
    await expect(pulls.get(1.5)).rejects.toThrow("pullNumber must be a positive integer")
    await expect(pulls.reviews.list(0)).rejects.toThrow("pullNumber must be a positive integer")
    // Reproduce: set `pull_request` from the raw option in resources/stacks.ts.
    await expect(stacks.list({ pullRequest: 0 })).rejects.toThrow(
      "pullRequest must be a positive integer"
    )
    await expect(stacks.get(1.5)).rejects.toThrow("stackNumber must be a positive integer")
    await expect(labels.get(" ")).rejects.toThrow("name must not be empty")
    await expect(labels.create({ name: " ", color: "d73a4a" })).rejects.toThrow(
      "name must not be empty"
    )
    await expect(labels.update("bug", { newName: " " })).rejects.toThrow(
      "newName must not be empty"
    )
    // Reproduce: send `input.color` as given in resources/labels.ts.
    await expect(labels.create({ name: "bug", color: "red" })).rejects.toThrow(
      "color must be six hex digits"
    )
    await expect(labels.update("bug", { color: "#12345" })).rejects.toThrow(
      "color must be six hex digits"
    )
    await expect(assignees.check(" ")).rejects.toThrow("username must not be empty")
    await expect(milestones.get(0)).rejects.toThrow("milestoneNumber must be a positive integer")
    await expect(issues.timeline(0)).rejects.toThrow("issueNumber must be a positive integer")
    await expect(issues.parent(1.5)).rejects.toThrow("issueNumber must be a positive integer")
    await expect(issues.subIssues.list(0)).rejects.toThrow("issueNumber must be a positive integer")
    await expect(issues.dependencies.blockedBy(0)).rejects.toThrow(
      "issueNumber must be a positive integer"
    )
    await expect(issues.dependencies.blocking(0)).rejects.toThrow(
      "issueNumber must be a positive integer"
    )
    await expect(issues.get(0)).rejects.toThrow("issueNumber must be a positive integer")
    await expect(issues.comments.list(0)).rejects.toThrow("issueNumber must be a positive integer")
    await expect(issues.comments.get(0)).rejects.toThrow("commentId must be a positive integer")
    await expect(releases.getByTag(" ")).rejects.toThrow("tag must not be empty")
    await expect(releases.get(0)).rejects.toThrow("releaseId must be a positive integer")
    await expect(releases.assets.list(0)).rejects.toThrow("releaseId must be a positive integer")
    await expect(releases.assets.get(0)).rejects.toThrow("assetId must be a positive integer")
    await expect(releases.reactions.delete(7, 0)).rejects.toThrow(
      "reactionId must be a positive integer"
    )

    expect(calls).toHaveLength(0)
  })

  const pullAndCommitCalls: readonly (readonly [
    name: string,
    run: (repo: GitHubRepositoryScope, signal: AbortSignal) => Promise<unknown>,
  ])[] = [
    ["pulls.list", (r, signal) => r.pulls.list({ signal })],
    ["pulls.get", (r, signal) => r.pulls.get(12, { signal })],
    ["pulls.reviews.list", (r, signal) => r.pulls.reviews.list(12, { signal })],
    ["stacks.list", (r, signal) => r.stacks.list({ signal })],
    ["labels.list", (r, signal) => r.labels.list({ signal })],
    ["labels.get", (r, signal) => r.labels.get("bug", { signal })],
    ["labels.create", (r, signal) => r.labels.create({ name: "bug", color: "d73a4a" }, { signal })],
    ["labels.update", (r, signal) => r.labels.update("bug", { color: "d73a4a" }, { signal })],
    ["labels.delete", (r, signal) => r.labels.delete("bug", { signal })],
    ["assignees.list", (r, signal) => r.assignees.list({ signal })],
    ["assignees.check", (r, signal) => r.assignees.check("mona", { signal })],
    ["milestones.list", (r, signal) => r.milestones.list({ signal })],
    ["milestones.get", (r, signal) => r.milestones.get(3, { signal })],
    ["issues.timeline", (r, signal) => r.issues.timeline(7, { signal })],
    ["issues.parent", (r, signal) => r.issues.parent(7, { signal })],
    ["issues.get", (r, signal) => r.issues.get(7, { signal })],
    ["issues.list", (r, signal) => r.issues.list({ signal })],
    ["issues.comments.list", (r, signal) => r.issues.comments.list(7, { signal })],
    ["issues.comments.get", (r, signal) => r.issues.comments.get(99, { signal })],
    ["issues.subIssues.list", (r, signal) => r.issues.subIssues.list(7, { signal })],
    [
      "issues.dependencies.blockedBy",
      (r, signal) => r.issues.dependencies.blockedBy(7, { signal }),
    ],
    ["issues.dependencies.blocking", (r, signal) => r.issues.dependencies.blocking(7, { signal })],
    [
      "issues.comments.listForRepository",
      (r, signal) => r.issues.comments.listForRepository({ signal }),
    ],
    ["stacks.get", (r, signal) => r.stacks.get(1085, { signal })],
    ["commits.list", (r, signal) => r.commits.list({ signal })],
    ["commits.get", (r, signal) => r.commits.get("main", { signal })],
  ]

  // Reproduce: drop `signal` from one method's request init in resources/pulls.ts or
  // resources/commits.ts; its row then reaches fetch and resolves.
  test.each(pullAndCommitCalls)("%s forwards the caller's signal", async (_name, run) => {
    const calls = record(() => json({}))
    const repo = (await connect()).repo(webRepo)

    const error: unknown = await run(repo, AbortSignal.abort()).catch((caught) => caught)

    expect(error).toMatchObject({ name: "AbortError" })
    expect(calls).toHaveLength(0)
  })

  const upload = {
    upload_url: "https://uploads.github.com/repos/acme/web/releases/7/assets{?name,label}",
  }
  const releaseCalls: readonly (readonly [
    name: string,
    run: (releases: GitHubRepositoryScope["releases"], signal: AbortSignal) => Promise<unknown>,
  ])[] = [
    ["list", (r, signal) => r.list({ signal })],
    ["get", (r, signal) => r.get(7, { signal })],
    ["getLatest", (r, signal) => r.getLatest({ signal })],
    ["getByTag", (r, signal) => r.getByTag("v1", { signal })],
    ["create", (r, signal) => r.create({ tagName: "v1" }, { signal })],
    ["update", (r, signal) => r.update(7, { name: "v1" }, { signal })],
    ["delete", (r, signal) => r.delete(7, { signal })],
    ["generateNotes", (r, signal) => r.generateNotes({ tagName: "v1" }, { signal })],
    ["assets.list", (r, signal) => r.assets.list(7, { signal })],
    ["assets.get", (r, signal) => r.assets.get(99, { signal })],
    [
      "assets.upload",
      (r, signal) => r.assets.upload(upload, { name: "a", data: new Uint8Array() }, { signal }),
    ],
    ["assets.update", (r, signal) => r.assets.update(99, { label: "a" }, { signal })],
    ["assets.delete", (r, signal) => r.assets.delete(99, { signal })],
    ["assets.download", (r, signal) => r.assets.download(99, { signal })],
    ["reactions.list", (r, signal) => r.reactions.list(7, { signal })],
    ["reactions.create", (r, signal) => r.reactions.create(7, { content: "+1" }, { signal })],
    ["reactions.delete", (r, signal) => r.reactions.delete(7, 5, { signal })],
  ]

  // Reproduce: drop `signal` from one method's request init in resources/releases.ts; its row
  // then reaches fetch and resolves.
  test.each(releaseCalls)("releases.%s forwards the caller's signal", async (_name, run) => {
    const calls = record(() => json({}))
    const releases = (await connect()).repo(webRepo).releases

    const error: unknown = await run(releases, AbortSignal.abort()).catch((caught) => caught)

    expect(error).toMatchObject({ name: "AbortError" })
    expect(calls).toHaveLength(0)
  })

  test("uploads a release asset to the release's upload URL", async () => {
    const calls = record(() => json({ id: 1, name: "app.zip" }, { status: 201 }))
    const assets = (await connect()).repo(webRepo).releases.assets
    const data = new Uint8Array([1, 2, 3])

    const asset = await assets.upload(upload, { name: "app.zip", label: "App", data })
    await assets.upload(upload, {
      name: "notes.txt",
      data: new Blob(["hi"], { type: "application/zip" }),
    })

    expect(calls[0]?.url.href).toBe(
      "https://uploads.github.com/repos/acme/web/releases/7/assets?name=app.zip&label=App"
    )
    expect(calls[0]?.method).toBe("POST")
    expect(calls[0]?.headers.get("content-type")).toBe("application/octet-stream")
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer t")
    expect(calls[0]?.rawBody).toBe(data)
    expect(calls[1]?.headers.get("content-type")).toBe("application/zip")
    expect(asset).toEqual({ id: 1, name: "app.zip" } as never)
  })

  // Reproduce: fetch the redirect through `context.http.get` instead of plain fetch; the second
  // request then carries the token.
  test("downloads an asset from GitHub's storage redirect without the token", async () => {
    const storage = "https://objects.githubusercontent.com/assets/99?sig=abc"
    const calls = record((_, index) =>
      index === 1
        ? new Response(null, { status: 302, headers: { location: storage } })
        : new Response(new Uint8Array([1, 2, 3]))
    )
    const assets = (await connect()).repo(webRepo).releases.assets

    const response = await assets.download(99)

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/releases/assets/99")
    expect(calls[0]?.headers.get("accept")).toBe("application/octet-stream")
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer t")
    expect(calls[1]?.url.href).toBe(storage)
    expect(calls[1]?.headers.get("authorization")).toBeNull()
    expect([...(await response.bytes())]).toEqual([1, 2, 3])
  })

  test("downloads an asset GitHub serves directly, and throws on a refused download", async () => {
    const calls = record((_, index) =>
      index === 1 ? new Response("bytes") : new Response("expired", { status: 403 })
    )
    const assets = (await connect()).repo(webRepo).releases.assets

    const direct = await assets.download(99)
    const refused: unknown = await assets.download(99).catch((caught) => caught)

    expect(calls).toHaveLength(2)
    expect(await direct.text()).toBe("bytes")
    expect(refused).toBeInstanceOf(GitHubApiError)
    expect(refused).toMatchObject({ status: 403 })
  })

  test("uploads only to the configured GitHub host", async () => {
    const calls = record(() => json({ id: 1 }))
    const data = new Uint8Array()
    const githubAssets = (await connect()).repo(webRepo).releases.assets
    const enterpriseAssets = (await connect("https://ghe.example.com/api/v3/")).repo(webRepo)
      .releases.assets

    const foreign = { upload_url: "https://evil.example/upload{?name,label}" }
    const enterprise = {
      upload_url:
        "https://ghe.example.com/api/uploads/repos/acme/web/releases/7/assets{?name,label}",
    }

    await expect(githubAssets.upload(foreign, { name: "a", data })).rejects.toThrow(
      "Refusing upload URL outside the configured GitHub host"
    )
    await expect(enterpriseAssets.upload(upload, { name: "a", data })).rejects.toThrow(
      "Refusing upload URL outside the configured GitHub host"
    )
    await enterpriseAssets.upload(enterprise, { name: "a", data })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.pathname).toBe("/api/uploads/repos/acme/web/releases/7/assets")
  })

  test("asks GitHub for an issue's, pull request's or comment's body in the requested format", async () => {
    const calls = record((request) =>
      /\/(comments|issues|pulls)$/.test(request.url.pathname) ? json([]) : json({ id: 1 })
    )
    const client = await connect()
    const issues = client.repo(webRepo).issues

    await issues.get(5)
    await issues.get(5, { bodyFormat: "full" })
    await issues.list({ bodyFormat: "html" })
    await issues.comments.list(5, { bodyFormat: "text" })
    await issues.comments.get(9, { bodyFormat: "full" })
    await client.repo(webRepo).pulls.list({ bodyFormat: "html" })
    await client.repo(webRepo).pulls.get(12, { bodyFormat: "full" })
    const invalid: unknown = await issues
      .get(5, { bodyFormat: "markdown" as never })
      .catch((caught) => caught)

    expect(calls.map(({ headers }) => headers.get("accept"))).toEqual([
      "application/vnd.github+json",
      "application/vnd.github.full+json",
      "application/vnd.github.html+json",
      "application/vnd.github.text+json",
      "application/vnd.github.full+json",
      "application/vnd.github.html+json",
      "application/vnd.github.full+json",
    ])
    expect((invalid as Error).message).toContain("bodyFormat must be one of")
  })

  describe("attachments", () => {
    const image = "1f11b016-6048-41fa-b313-5243b18d1399"
    const video = "b4950445-beaf-455b-9464-7cb66ebc63a8"
    const legacy = "ec748ba6-c002-4ee2-bd01-c66d510f2666"
    const signedImage = `https://private-user-images.githubusercontent.com/20358651/663688738-${image}.png?jwt=eyJ.sig&amp;x=1`

    test("finds each image, video and file a body links to, once and in order", async () => {
      const attachments = (await connect()).attachments

      const found = attachments.find({
        body: [
          `<img width="846" alt="Image" src="https://github.com/user-attachments/assets/${image}" />`,
          "",
          `https://github.com/user-attachments/assets/${video}`,
          "",
          `![old](https://github.com/acme/web/assets/20358651/${legacy}) and again https://github.com/user-attachments/assets/${image}.`,
          "[report.pdf](https://github.com/user-attachments/files/17923/report%20Q3.pdf)",
          "Not attachments: https://github.com/acme/web/issues/3 https://evil.example/user-attachments/assets/" +
            image +
            " https://github.com.evil.example/user-attachments/assets/" +
            image,
        ].join("\n"),
      })

      expect(found).toEqual([
        {
          id: image,
          kind: "media",
          url: `https://github.com/user-attachments/assets/${image}`,
          downloadUrl: `https://github.com/user-attachments/assets/${image}`,
        },
        {
          id: video,
          kind: "media",
          url: `https://github.com/user-attachments/assets/${video}`,
          downloadUrl: `https://github.com/user-attachments/assets/${video}`,
        },
        {
          id: legacy,
          kind: "media",
          url: `https://github.com/acme/web/assets/20358651/${legacy}`,
          downloadUrl: `https://github.com/acme/web/assets/20358651/${legacy}`,
        },
        {
          id: "17923",
          kind: "file",
          url: "https://github.com/user-attachments/files/17923/report%20Q3.pdf",
          downloadUrl: "https://github.com/user-attachments/files/17923/report%20Q3.pdf",
          name: "report Q3.pdf",
        },
      ])
    })

    test("downloads private media from the signed link in the body's HTML", async () => {
      const attachments = (await connect()).attachments

      const found = attachments.find({
        body: `![shot](https://github.com/user-attachments/assets/${image})`,
        body_html: `<p><a href="${signedImage}"><img src="${signedImage}" alt="shot"></a></p>`,
      })
      // Only the HTML was requested: its signed links are the attachments.
      const htmlOnly = attachments.find({ body_html: `<img src="${signedImage}">` })

      const signed = signedImage.replace("&amp;", "&")
      expect(found).toEqual([
        {
          id: image,
          kind: "media",
          url: `https://github.com/user-attachments/assets/${image}`,
          downloadUrl: signed,
        },
      ])
      expect(htmlOnly).toEqual([{ id: image, kind: "media", url: signed, downloadUrl: signed }])
    })

    // Reproduce: download through `context.http.get`; the request then carries the token.
    test("downloads an attachment without the token", async () => {
      const calls = record(() => new Response(new Uint8Array([1, 2, 3])))
      const attachments = (await connect()).attachments

      const response = await attachments.download({
        downloadUrl: signedImage.replace("&amp;", "&"),
      })

      expect(calls).toHaveLength(1)
      expect(calls[0]?.url.host).toBe("private-user-images.githubusercontent.com")
      expect(calls[0]?.url.searchParams.get("jwt")).toBe("eyJ.sig")
      expect(calls[0]?.headers.get("authorization")).toBeNull()
      expect([...(await response.bytes())]).toEqual([1, 2, 3])
    })

    test("refuses links outside GitHub's attachment hosts, and throws on a refused download", async () => {
      const calls = record(() => new Response("Not Found", { status: 404 }))
      const attachments = (await connect()).attachments

      const foreign: unknown = await attachments
        .download({ downloadUrl: `https://evil.example/user-attachments/assets/${image}` })
        .catch((caught) => caught)
      const issuePage: unknown = await attachments
        .download({ downloadUrl: "https://github.com/acme/web/issues/3" })
        .catch((caught) => caught)
      expect(calls).toHaveLength(0)

      const refused: unknown = await attachments
        .download({ downloadUrl: `https://github.com/user-attachments/assets/${image}` })
        .catch((caught) => caught)

      expect((foreign as Error).message).toContain("Refusing an attachment URL")
      expect((issuePage as Error).message).toContain("Refusing an attachment URL")
      expect(refused).toBeInstanceOf(GitHubApiError)
      expect(refused).toMatchObject({ status: 404 })
    })

    // Reproduce: return `readContent(...)` directly in `download()`; the sign-in page resolves.
    test("refuses a web page in place of the attachment", async () => {
      record(
        () =>
          new Response("<html>Sign in</html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
      )
      const attachments = (await connect()).attachments

      const error: unknown = await attachments
        .download({ downloadUrl: `https://github.com/user-attachments/assets/${image}` })
        .catch((caught) => caught)

      expect((error as Error).message).toContain('bodyFormat: "full"')
    })

    // Reproduce: map only api.github.com in `githubWebHost()`, or reject any port in `classify()`.
    test("finds GitHub Enterprise Cloud attachments, and an Enterprise Server's on its own port", async () => {
      const cloud = (await connect("https://api.acme.ghe.com/")).attachments
      const server = (await connect("https://ghe.corp:8443/api/v3/")).attachments

      const fromCloud = cloud.find({
        body: `https://acme.ghe.com/user-attachments/assets/${image}`,
      })
      const fromServer = server.find({
        body: [
          `https://ghe.corp:8443/user-attachments/assets/${image}`,
          `https://ghe.corp:9999/user-attachments/assets/${video}`,
        ].join("\n"),
      })

      expect(fromCloud.map(({ id }) => id)).toEqual([image])
      expect(fromServer.map(({ id }) => id)).toEqual([image])
    })

    test("finds an Enterprise Server's attachments on its own host only", async () => {
      const attachments = (await connect("https://ghe.example.com/api/v3/")).attachments

      const found = attachments.find({
        body: [
          `https://ghe.example.com/user-attachments/assets/${image}`,
          `https://github.com/user-attachments/assets/${video}`,
          `https://user-images.githubusercontent.com/1/2-${legacy}.png`,
        ].join("\n"),
      })

      expect(found.map(({ id }) => id)).toEqual([image])
    })
  })

  test("throws GitHubApiError on non-2xx responses", async () => {
    record(() => json({ message: "Not Found" }, { status: 404 }))
    const client = await connect()

    const error: unknown = await client
      .repo(webRepo)
      .issues.create({ title: "x" })
      .catch((caught) => caught)

    expect(error).toBeInstanceOf(GitHubApiError)
    expect(error).toMatchObject({ status: 404 })
    expect((error as Error).message).toContain("Not Found")
  })

  describe("events webhook", () => {
    const sign = (secret: string, body: string): string =>
      `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

    test("registers only when onEvent is set", () => {
      expect(github({ token: "t" }).webhooks).toBeUndefined()
      expect(
        github({ token: "t", webhookAllowUnverified: true, onEvent: () => {} }).webhooks
      ).toHaveLength(1)
    })

    test("verifies the signature and forwards the typed event + runtime to onEvent", async () => {
      const received: GitHubEventContext[] = []
      const webhook = githubEventsWebhook({
        credential: "shh",
        onEvent: (context) => {
          received.push(context)
        },
      })
      const body = JSON.stringify({ action: "opened", issue: { number: 1, title: "Bug" } })
      const sixb = { id: "demo" }
      const client = () => Promise.resolve({} as never)

      webhook.verify?.({
        request: new Request("https://x/hook", {
          method: "POST",
          headers: { "x-hub-signature-256": sign("shh", body) },
        }),
        rawBody: new TextEncoder().encode(body),
      } as unknown as VerifyCtx)

      await webhook.handle({
        request: new Request("https://x/hook", {
          method: "POST",
          headers: { "x-github-event": "issues", "x-github-delivery": "d-1" },
        }),
        body: JSON.parse(body),
        sixb,
        logger: noopLogger,
        client,
      } as unknown as HandleCtx)

      expect(received).toHaveLength(1)
      const event = received[0]!.event
      expect(event.deliveryId).toBe("d-1")
      // Narrowing on the event name types the payload: these lines stop compiling if it does not.
      if (event.name !== "issues") throw new Error(`Expected an issues event, got ${event.name}`)
      const action: GitHubIssueEvent["action"] = event.action
      const issueNumber: number = event.payload.issue.number
      expect(action).toBe("opened")
      expect(issueNumber).toBe(1)
      // The live runtime and client resolver are passed straight through.
      expect(received[0]?.sixb).toBe(sixb as never)
      expect(received[0]?.logger).toBe(noopLogger)
      expect(received[0]?.client).toBe(client)
    })

    test("rejects an invalid signature", () => {
      const webhook = githubEventsWebhook({ credential: "shh", onEvent: () => {} })
      expect(() =>
        webhook.verify?.({
          request: new Request("https://x/hook", {
            method: "POST",
            headers: { "x-hub-signature-256": "sha256=deadbeef" },
          }),
          rawBody: new TextEncoder().encode("{}"),
        } as unknown as VerifyCtx)
      ).toThrow("Invalid webhook signature")
    })

    test("ignores deliveries without an event header", async () => {
      let called = false
      const webhook = githubEventsWebhook({
        allowUnverified: true,
        onEvent: () => {
          called = true
        },
      })

      await webhook.handle({
        request: new Request("https://x/hook", { method: "POST" }),
        body: { zen: "Keep it simple." },
      } as unknown as HandleCtx)

      expect(called).toBe(false)
    })
  })
})

describe("githubEventsWebhook without a secret", () => {
  test("cannot be written without a secret or an explicit opt-in", () => {
    // The first guarantee is the type: `WebhookVerification` has no shape that carries
    // neither, so this line does not compile.
    // @ts-expect-error - neither `credential` nor `allowUnverified`
    const missing: Parameters<typeof githubEventsWebhook>[0] = { onEvent: () => {} }

    // The second is the throw, for the caller the type cannot reach — plain JS, or one who
    // widened to `any`. `if (!options.secret) return` inside `.verify()` used to accept
    // anything that reached the route, and for a while it only warned, which a startup log
    // buries. Now `createSixb()` fails and the API role never starts.
    expect(() => githubEventsWebhook(missing)).toThrow(/X-Hub-Signature-256/)
  })

  test("warns only when unverified deliveries are accepted", () => {
    const unverified = captureWarnings(() =>
      githubEventsWebhook({ allowUnverified: true, onEvent: () => {} })
    )
    const verified = captureWarnings(() =>
      githubEventsWebhook({ credential: "whsec_test", onEvent: () => {} })
    )

    expect(unverified).toHaveLength(1)
    expect(unverified[0]).toContain("X-Hub-Signature-256")
    expect(unverified[0]).toContain("accepts unverified requests")
    expect(verified).toEqual([])
  })
})

/** Captures `console.warn` for the duration of one call. */
function captureWarnings(run: () => void): string[] {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  try {
    run()
  } finally {
    console.warn = original
  }
  return warnings
}

describe("GitHub Actions", () => {
  const run = { id: 5, head_branch: "feature/login", head_sha: "abc", pull_requests: [] }

  // A sync backfills runs page by page, filtered as GitHub filters them. Removal proof: drop a
  // filter from runFilters, or read the page with readPage; the query or the items go missing.
  test("lists runs with every filter, unwrapping GitHub's page and following its next link", async () => {
    const calls = record((_, index) =>
      index === 1
        ? json(
            { total_count: 2, workflow_runs: [run] },
            nextLink("https://api.github.com/repos/acme/web/actions/runs?page=2")
          )
        : json({ total_count: 2, workflow_runs: [{ ...run, id: 6 }] })
    )
    const runs = (await connect()).repo(webRepo).actions.runs

    const first = await runs.list({
      branch: "feature/login",
      event: "pull_request",
      status: "failure",
      actor: "octocat",
      headSha: "abc",
      created: ">=2026-11-01",
      checkSuiteId: 42,
      excludePullRequests: true,
      pageSize: 100,
    })
    const second = await runs.list({ pageToken: first.nextPageToken })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/actions/runs")
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      branch: "feature/login",
      event: "pull_request",
      status: "failure",
      actor: "octocat",
      head_sha: "abc",
      created: ">=2026-11-01",
      check_suite_id: "42",
      exclude_pull_requests: "true",
      per_page: "100",
    })
    expect(first).toMatchObject({ items: [run], hasMore: true })
    expect(first.nextPageToken).toBe(pageToken("/repos/acme/web/actions/runs?page=2"))
    expect(calls[1]?.url.href).toBe("https://api.github.com/repos/acme/web/actions/runs?page=2")
    expect(second).toMatchObject({ items: [{ id: 6 }], hasMore: false })
  })

  test("lists one workflow's runs, by file name or id", async () => {
    const calls = record(() => json({ total_count: 0, workflow_runs: [] }))
    const runs = (await connect()).repo(webRepo).actions.runs

    await runs.list({ workflow: "ci.yml" })
    await runs.list({ workflow: 161335 })

    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/repos/acme/web/actions/workflows/ci.yml/runs",
      "/repos/acme/web/actions/workflows/161335/runs",
    ])
  })

  test("reads workflows, a run at an attempt, its jobs and its artifacts", async () => {
    const calls = record((request) => {
      const path = request.url.pathname
      if (path.endsWith("/workflows")) return json({ total_count: 1, workflows: [{ id: 1 }] })
      if (path.endsWith("/jobs")) return json({ total_count: 1, jobs: [{ id: 9, steps: [] }] })
      if (path.endsWith("/artifacts")) return json({ total_count: 1, artifacts: [{ id: 3 }] })
      return json({ id: 1 })
    })
    const actions = (await connect()).repo(webRepo).actions

    expect((await actions.workflows.list()).items).toEqual([{ id: 1 }] as never)
    await actions.workflows.get("release.yml")
    await actions.runs.get(5)
    await actions.runs.get(5, { attempt: 2 })
    expect((await actions.runs.jobs(5, { filter: "all" })).items).toEqual([
      { id: 9, steps: [] },
    ] as never)
    // An attempt names its jobs exactly, so `filter` does not apply.
    await actions.runs.jobs(5, { attempt: 2, filter: "all" })
    expect((await actions.runs.artifacts(5, { name: "coverage" })).items).toEqual([
      { id: 3 },
    ] as never)
    await actions.jobs.get(9)

    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/repos/acme/web/actions/workflows",
      "/repos/acme/web/actions/workflows/release.yml",
      "/repos/acme/web/actions/runs/5",
      "/repos/acme/web/actions/runs/5/attempts/2",
      "/repos/acme/web/actions/runs/5/jobs?filter=all",
      "/repos/acme/web/actions/runs/5/attempts/2/jobs",
      "/repos/acme/web/actions/runs/5/artifacts?name=coverage",
      "/repos/acme/web/actions/jobs/9",
    ])
  })

  // Removal proof: always post to /rerun; a failed-only re-run then repeats every job.
  test("re-runs all jobs or only the failed ones, and cancels", async () => {
    const calls = record(
      (request) =>
        new Response(null, { status: request.url.pathname.endsWith("/cancel") ? 202 : 201 })
    )
    const runs = (await connect()).repo(webRepo).actions.runs

    await runs.rerun(5)
    await runs.rerun(5, { failedOnly: true, enableDebugLogging: true })
    await runs.cancel(5)

    expect(calls.map((call) => [call.method, call.url.pathname, call.body])).toEqual([
      ["POST", "/repos/acme/web/actions/runs/5/rerun", {}],
      ["POST", "/repos/acme/web/actions/runs/5/rerun-failed-jobs", { enable_debug_logging: true }],
      ["POST", "/repos/acme/web/actions/runs/5/cancel", {}],
    ])
  })

  // GitHub redirects every log and artifact to storage signed for that one download. Removal
  // proof: fetch the redirect through context.http; the second request then carries the token.
  test.each([
    [
      "a job's log",
      (c: GitHubClient) => c.repo(webRepo).actions.jobs.logs(9),
      "/actions/jobs/9/logs",
    ],
    [
      "a run's logs",
      (c: GitHubClient) => c.repo(webRepo).actions.runs.logs(5),
      "/actions/runs/5/logs",
    ],
    [
      "an attempt's logs",
      (c: GitHubClient) => c.repo(webRepo).actions.runs.logs(5, { attempt: 2 }),
      "/actions/runs/5/attempts/2/logs",
    ],
    [
      "an artifact",
      (c: GitHubClient) => c.repo(webRepo).actions.artifacts.download(3),
      "/actions/artifacts/3/zip",
    ],
  ] as const)(
    "downloads %s from GitHub's storage redirect without the token",
    async (_label, download, path) => {
      const storage = "https://pipelines.actions.githubusercontent.com/logs?sig=abc"
      const calls = record((_, index) =>
        index === 1
          ? new Response(null, { status: 302, headers: { location: storage } })
          : new Response("2026-11-15T00:00:00Z Run bun test")
      )

      const response = await download(await connect())

      expect(calls[0]?.url.pathname).toBe(`/repos/acme/web${path}`)
      expect(calls[0]?.headers.get("authorization")).toBe("Bearer t")
      expect(calls[1]?.url.href).toBe(storage)
      expect(calls[1]?.headers.get("authorization")).toBeNull()
      expect(await response.text()).toBe("2026-11-15T00:00:00Z Run bun test")
    }
  )

  // GitHub answers a dispatch with 204 and no run, so the caller reads it back from runs.list().
  test("starts a workflow on a branch or tag with its inputs", async () => {
    const calls = record(() => new Response(null, { status: 204 }))
    const workflows = (await connect()).repo(webRepo).actions.workflows

    await workflows.dispatch("deploy.yml", { ref: "main", inputs: { environment: "production" } })
    await workflows.dispatch(161335, { ref: "v1.2.0" })

    expect(calls.map((call) => [call.method, call.url.pathname, call.body])).toEqual([
      [
        "POST",
        "/repos/acme/web/actions/workflows/deploy.yml/dispatches",
        { ref: "main", inputs: { environment: "production" } },
      ],
      ["POST", "/repos/acme/web/actions/workflows/161335/dispatches", { ref: "v1.2.0" }],
    ])
  })

  // A number reaches GitHub as a JSON number and the dispatch fails, so the client refuses it first.
  test("refuses a dispatch without a ref, or with an input that is not a string", async () => {
    const calls = record()
    const workflows = (await connect()).repo(webRepo).actions.workflows

    await expect(workflows.dispatch("ci.yml", { ref: " " })).rejects.toThrow("ref")
    await expect(
      workflows.dispatch("ci.yml", { ref: "main", inputs: { count: 3 } as never })
    ).rejects.toThrow("inputs.count")
    expect(calls).toHaveLength(0)
  })

  test("refuses a page without its list, and ids that are not ids", async () => {
    record(() => json({ total_count: 0 }))
    const actions = (await connect()).repo(webRepo).actions

    expect(await actions.runs.list().catch((caught: unknown) => caught)).toBeInstanceOf(
      GitHubApiError
    )
    await expect(actions.runs.get(1.5)).rejects.toThrow("runId")
    await expect(actions.workflows.get("")).rejects.toThrow("workflow")
  })

  test("narrows workflow_run and workflow_job deliveries to their payloads", () => {
    const seen: string[] = []
    const onEvent = ({ event }: GitHubEventContext) => {
      if (event.name === "workflow_run") {
        seen.push(
          `${event.payload.workflow_run.head_branch}@${event.payload.workflow_run.head_sha}`
        )
      }
      if (event.name === "workflow_job") seen.push(event.payload.workflow_job.name)
    }

    onEvent({
      event: {
        name: "workflow_run",
        deliveryId: "d1",
        action: "completed",
        payload: { workflow_run: { head_branch: "main", head_sha: "abc" } } as never,
      },
    } as unknown as GitHubEventContext)

    expect(seen).toEqual(["main@abc"])
  })
})

describe("pull request merges", () => {
  // Removal proof: throw on 405 and 409 instead of reading them as answers; a merge gate then has
  // to catch to learn why it did not merge.
  test("merges with the body it was given, and reads each refusal as an answer", async () => {
    const calls = record((_, index) => {
      if (index === 1) {
        return json({ sha: "merge-sha", merged: true, message: "Pull Request successfully merged" })
      }
      return json(
        { message: `refused ${index}` },
        { status: [0, 0, 405, 409, 403, 404, 422][index] }
      )
    })
    const pulls = (await connect()).repo(webRepo).pulls

    expect(
      await pulls.merge(7, {
        method: "squash",
        commitTitle: "Fix the login",
        commitMessage: "It was broken.",
        sha: "abc",
      })
    ).toEqual({ merged: true, sha: "merge-sha", message: "Pull Request successfully merged" })
    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([
      "PUT",
      "/repos/acme/web/pulls/7/merge",
    ])
    expect(calls[0]?.body).toEqual({
      commit_title: "Fix the login",
      commit_message: "It was broken.",
      sha: "abc",
      merge_method: "squash",
    })

    expect(await pulls.merge(7)).toMatchObject({ merged: false, reason: "not_mergeable" })
    expect(await pulls.merge(7)).toMatchObject({ merged: false, reason: "head_changed" })
    expect(await pulls.merge(7)).toMatchObject({ merged: false, reason: "forbidden" })
    expect(await pulls.merge(7)).toMatchObject({ merged: false, reason: "not_found" })
    expect(await pulls.merge(7)).toMatchObject({ merged: false, reason: "invalid" })
    expect(calls[1]?.body).toEqual({
      commit_title: undefined,
      commit_message: undefined,
      sha: undefined,
      merge_method: undefined,
    })
  })

  test("reads a 200 that did not merge as a refusal, and throws on a status it cannot name", async () => {
    const calls = record((_, index) =>
      index === 1
        ? json({ merged: false, message: "Not mergeable" })
        : json({ message: "Server Error" }, { status: 500 })
    )
    const pulls = (await connect()).repo(webRepo).pulls

    expect(await pulls.merge(7)).toEqual({
      merged: false,
      reason: "not_mergeable",
      message: "Not mergeable",
    })
    expect(await pulls.merge(7).catch((caught: unknown) => caught)).toBeInstanceOf(GitHubApiError)
    expect(calls).toHaveLength(2)
  })
})

describe("checks", () => {
  const run = { id: 9, name: "ci / test", status: "completed", conclusion: "failure" }

  // Removal proof: drop a filter, or read the page with readPage; the query or the items go missing.
  test("lists a commit's check runs with every filter, unwrapping the page and following its next link", async () => {
    const calls = record((_, index) =>
      index === 1
        ? json(
            { total_count: 2, check_runs: [run] },
            nextLink("https://api.github.com/repos/acme/web/commits/abc/check-runs?page=2")
          )
        : json({ total_count: 2, check_runs: [{ ...run, id: 10 }] })
    )
    const checks = (await connect()).repo(webRepo).checks

    const first = await checks.list("abc", {
      checkName: "ci / test",
      status: "completed",
      filter: "all",
      pageSize: 100,
    })
    const second = await checks.list("abc", { pageToken: first.nextPageToken })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/commits/abc/check-runs")
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      check_name: "ci / test",
      status: "completed",
      filter: "all",
      per_page: "100",
    })
    expect(first).toMatchObject({ items: [run], hasMore: true })
    expect(second).toMatchObject({ items: [{ id: 10 }], hasMore: false })
  })

  test("reads the combined commit status, for a ref that contains a slash too", async () => {
    const calls = record(() => json({ state: "failure", sha: "abc", total_count: 1, statuses: [] }))
    const checks = (await connect()).repo(webRepo).checks

    const status = await checks.status("feature/login")

    expect(status.state).toBe("failure")
    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/commits/feature%2Flogin/status")
  })

  test("refuses an empty ref before requesting", async () => {
    const calls = record()
    const checks = (await connect()).repo(webRepo).checks

    await expect(checks.list("")).rejects.toThrow("ref")
    await expect(checks.status("  ")).rejects.toThrow("ref")
    expect(calls).toHaveLength(0)
  })
})

describe("branch and pull request writes", () => {
  // Removal proof: post the branch or tag name as the ref's sha; GitHub then answers 422, because
  // a ref is created from a commit.
  test("creates a branch at the commit a branch, tag or SHA names", async () => {
    const calls = record((_, index) =>
      index === 1
        ? json({ sha: "commit-sha" })
        : json({ ref: "refs/heads/feature/login", object: { sha: "commit-sha", type: "commit" } })
    )
    const branches = (await connect()).repo(webRepo).branches

    const ref = await branches.create({ name: "feature/login", from: "release/1.2" })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/commits/release%2F1.2")
    expect([calls[1]?.method, calls[1]?.url.pathname]).toEqual(["POST", "/repos/acme/web/git/refs"])
    expect(calls[1]?.body).toEqual({ ref: "refs/heads/feature/login", sha: "commit-sha" })
    expect(ref.ref).toBe("refs/heads/feature/login")
  })

  // A ref's slash is a path separator, so the name's own slashes are sent as segments.
  test("deletes a branch, keeping a slash in its name a slash", async () => {
    const calls = record(() => new Response(null, { status: 204 }))

    await (await connect()).repo(webRepo).branches.delete("feature/login")

    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([
      "DELETE",
      "/repos/acme/web/git/refs/heads/feature/login",
    ])
  })

  // GitHub answers a bad ref with a 422 that names nothing a caller can act on.
  test("refuses a branch name Git would, before requesting", async () => {
    const calls = record()
    const branches = (await connect()).repo(webRepo).branches

    for (const name of ["refs/heads/x", "feature login", "a..b", "-dash", "trail.lock", "br~1"]) {
      expect(await branches.create({ name, from: "main" }).catch((e: unknown) => e)).toBeInstanceOf(
        Error
      )
      await expect(branches.delete(name)).rejects.toThrow("branch name")
    }
    await expect(branches.create({ name: "  ", from: "main" })).rejects.toThrow("name")
    expect(calls).toHaveLength(0)
  })

  test("opens a pull request, and asks users and teams to review it", async () => {
    const calls = record(() => json({ id: 7, number: 7 }))
    const pulls = (await connect()).repo(webRepo).pulls

    const created = await pulls.create({
      title: "Fix the login",
      head: "feature/login",
      base: "main",
      body: "It was broken.",
      draft: true,
      maintainerCanModify: true,
      issue: 42,
    })
    const reviewed = await pulls.requestReviewers(7, {
      reviewers: ["octocat"],
      teamReviewers: ["platform"],
    })

    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual(["POST", "/repos/acme/web/pulls"])
    expect(calls[0]?.body).toEqual({
      title: "Fix the login",
      head: "feature/login",
      base: "main",
      body: "It was broken.",
      draft: true,
      maintainer_can_modify: true,
      issue: 42,
    })
    expect([calls[1]?.method, calls[1]?.url.pathname]).toEqual([
      "POST",
      "/repos/acme/web/pulls/7/requested_reviewers",
    ])
    expect(calls[1]?.body).toEqual({ reviewers: ["octocat"], team_reviewers: ["platform"] })
    expect(created.number).toBe(7)
    expect(reviewed.number).toBe(7)
  })

  test("refuses a pull request without its branches, or reviewers with nobody to ask", async () => {
    const calls = record()
    const pulls = (await connect()).repo(webRepo).pulls

    await expect(pulls.create({ title: "Fix", head: "", base: "main" })).rejects.toThrow("head")
    await expect(pulls.create({ title: "", head: "feature", base: "main" })).rejects.toThrow(
      "title"
    )
    await expect(pulls.requestReviewers(7, {})).rejects.toThrow("reviewers or teamReviewers")
    await expect(pulls.requestReviewers(7, { reviewers: [""] })).rejects.toThrow("reviewers")
    expect(calls).toHaveLength(0)
  })
})

describe("reviews and inline comments", () => {
  test("submits a review with its verdict, summary and inline comments", async () => {
    const calls = record(() => json({ id: 11, state: "CHANGES_REQUESTED" }))
    const reviews = (await connect()).repo(webRepo).pulls.reviews

    const review = await reviews.create(7, {
      event: "REQUEST_CHANGES",
      body: "One fix before this goes in.",
      commitId: "abc",
      comments: [
        {
          path: "src/login.ts",
          body: "This drops the error.",
          line: 42,
          side: "RIGHT",
          startLine: 40,
          startSide: "LEFT",
        },
      ],
    })

    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([
      "POST",
      "/repos/acme/web/pulls/7/reviews",
    ])
    expect(calls[0]?.body).toEqual({
      commit_id: "abc",
      body: "One fix before this goes in.",
      event: "REQUEST_CHANGES",
      comments: [
        {
          path: "src/login.ts",
          body: "This drops the error.",
          line: 42,
          side: "RIGHT",
          start_line: 40,
          start_side: "LEFT",
          position: undefined,
        },
      ],
    })
    expect(review.state).toBe("CHANGES_REQUESTED")
  })

  // A summary is required for a comment or a change request, and GitHub answers a bare 422 without.
  test("approves without a summary, and refuses a review GitHub would", async () => {
    const calls = record(() => json({ id: 11, state: "APPROVED" }))
    const reviews = (await connect()).repo(webRepo).pulls.reviews

    await reviews.create(7, { event: "APPROVE" })

    expect(calls[0]?.body).toEqual({
      commit_id: undefined,
      body: undefined,
      event: "APPROVE",
      comments: undefined,
    })
    await expect(reviews.create(7, { event: "COMMENT" })).rejects.toThrow("body")
    await expect(reviews.create(7, { event: "DISMISS" as never })).rejects.toThrow("event")
    await expect(
      reviews.create(7, { event: "COMMENT", body: "x", comments: [{ path: "a.ts", body: "y" }] })
    ).rejects.toThrow("line or position")
    expect(calls).toHaveLength(1)
  })

  test("lists, writes and answers inline comments", async () => {
    const calls = record(() => json({ id: 5, body: "x" }))
    const comments = (await connect()).repo(webRepo).pulls.comments

    await comments.list(7, {
      sort: "updated",
      direction: "desc",
      since: "2026-11-01T00:00:00Z",
      pageSize: 50,
    })
    await comments.create(7, {
      path: "src/login.ts",
      body: "Here",
      line: 42,
      side: "LEFT",
      startLine: 40,
      startSide: "RIGHT",
      commitId: "abc",
      position: 3,
    })
    await comments.reply(5, { body: "Answer" })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/pulls/7/comments")
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      sort: "updated",
      direction: "desc",
      since: "2026-11-01T00:00:00Z",
      per_page: "50",
    })
    expect([calls[1]?.method, calls[1]?.url.pathname]).toEqual([
      "POST",
      "/repos/acme/web/pulls/7/comments",
    ])
    expect(calls[1]?.body).toEqual({
      body: "Here",
      path: "src/login.ts",
      commit_id: "abc",
      line: 42,
      side: "LEFT",
      start_line: 40,
      start_side: "RIGHT",
      position: 3,
    })
    expect([calls[2]?.method, calls[2]?.url.pathname]).toEqual([
      "POST",
      "/repos/acme/web/pulls/comments/5/replies",
    ])
    expect(calls[2]?.body).toEqual({ body: "Answer" })
  })

  test("refuses a comment with nowhere to go, and an id that is not one", async () => {
    const calls = record()
    const comments = (await connect()).repo(webRepo).pulls.comments

    await expect(comments.create(7, { path: "src/a.ts", body: "x" })).rejects.toThrow(
      "line or position"
    )
    await expect(comments.create(7, { path: "", body: "x", line: 1 })).rejects.toThrow("path")
    await expect(comments.reply(0, { body: "x" })).rejects.toThrow("commentId")
    expect(calls).toHaveLength(0)
  })
})

describe("the diff a review reads", () => {
  // Removal proof: read the pull request's commits for its files; each commit's patch is only that
  // commit's change, and a file changed twice would appear twice.
  test("lists the files a pull request changes, with each patch, a page at a time", async () => {
    const file = {
      sha: "blob-sha",
      filename: "src/login.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      changes: 3,
      blob_url: "https://github.com/acme/web/blob/abc/src/login.ts",
      raw_url: "https://github.com/acme/web/raw/abc/src/login.ts",
      contents_url: "https://api.github.com/repos/acme/web/contents/src/login.ts?ref=abc",
      patch: "@@ -40,3 +40,4 @@\n const a = 1\n-const b = 2\n+const b = 3\n+const c = 4",
    }
    const calls = record((_, index) =>
      index === 1
        ? json([file], nextLink("https://api.github.com/repos/acme/web/pulls/7/files?page=2"))
        : json([{ ...file, filename: "src/router.ts" }])
    )
    const pulls = (await connect()).repo(webRepo).pulls

    const first = await pulls.files(7, { pageSize: 100 })
    const second = await pulls.files(7, { pageToken: first.nextPageToken })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/pulls/7/files")
    expect(calls[0]?.url.searchParams.get("per_page")).toBe("100")
    expect(first).toMatchObject({ items: [file], hasMore: true })
    expect(second).toMatchObject({ items: [{ filename: "src/router.ts" }], hasMore: false })
  })

  // GitHub leaves `patch` out for a binary file, so a caller has to be able to see that it is gone.
  test("keeps a file whose patch GitHub left out, and its previous name", async () => {
    const calls = record(() =>
      json([
        { sha: "s", filename: "logo.png", status: "added", additions: 0, deletions: 0, changes: 0 },
        { sha: "s", filename: "src/app.ts", status: "renamed", previous_filename: "src/main.ts" },
      ])
    )

    const page = await (await connect()).repo(webRepo).pulls.files(7)

    expect(page.items[0]?.patch).toBeUndefined()
    expect(page.items[0]?.status).toBe("added")
    expect(page.items[1]?.previous_filename).toBe("src/main.ts")
    expect(calls).toHaveLength(1)
  })

  test("lists a pull request's commits, oldest first", async () => {
    const calls = record(() => json([{ sha: "abc", commit: { message: "Fix" } }]))

    const page = await (await connect()).repo(webRepo).pulls.commits(7, { pageSize: 50 })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/pulls/7/commits")
    expect(calls[0]?.url.searchParams.get("per_page")).toBe("50")
    expect(page.items[0]?.sha).toBe("abc")
  })

  test("reads where a comment sits in the diff, and the review it came with", async () => {
    record(() =>
      json([
        {
          id: 5,
          path: "src/login.ts",
          line: null,
          original_line: 42,
          side: "RIGHT",
          start_line: 40,
          position: 3,
          original_position: 3,
          in_reply_to_id: 4,
          pull_request_review_id: 11,
          diff_hunk: "@@ -40,3 +40,4 @@",
        },
      ])
    )

    const page = await (await connect()).repo(webRepo).pulls.comments.list(7)

    expect(page.items[0]).toMatchObject({
      original_line: 42,
      start_line: 40,
      position: 3,
      pull_request_review_id: 11,
      in_reply_to_id: 4,
    })
  })

  test("asks for a comment's body in the requested format", async () => {
    const calls = record(() => json([]))

    await (await connect()).repo(webRepo).pulls.comments.list(7, { bodyFormat: "html" })

    expect(calls[0]?.headers.get("accept")).toBe("application/vnd.github.html+json")
  })
})

describe("reading a commit's tree", () => {
  const tree = {
    sha: "commit-sha",
    url: "https://api.github.com/repos/acme/web/git/trees/commit-sha",
    tree: [
      { path: "src", mode: "040000", type: "tree", sha: "tree-sha" },
      { path: "src/login.ts", mode: "100644", type: "blob", sha: "blob-sha", size: 120 },
    ],
    truncated: false,
  }

  // GitHub lists recursively for any value of `recursive`, so a plain read must not send it.
  test("lists every entry below the tree only when asked", async () => {
    const calls = record(() => json(tree))
    const trees = (await connect()).repo(webRepo).git.trees

    const recursive = await trees.get("commit-sha", { recursive: true })
    await trees.get("commit-sha")
    await trees.get("commit-sha", { recursive: false })

    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/repos/acme/web/git/trees/commit-sha?recursive=1",
      "/repos/acme/web/git/trees/commit-sha",
      "/repos/acme/web/git/trees/commit-sha",
    ])
    expect(recursive.tree.map((entry) => [entry.path, entry.type, entry.sha])).toEqual([
      ["src", "tree", "tree-sha"],
      ["src/login.ts", "blob", "blob-sha"],
    ])
    expect(recursive.truncated).toBe(false)
  })

  test("reads a branch whose name holds a slash, and reports a listing GitHub cut off", async () => {
    const calls = record(() => json({ ...tree, truncated: true }))

    const result = await (await connect()).repo(webRepo).git.trees.get("feature/login")

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/git/trees/feature/login")
    expect(result.truncated).toBe(true)
  })

  test("refuses an empty treeish, and a segment that walks up the path", async () => {
    const calls = record()
    const trees = (await connect()).repo(webRepo).git.trees

    await expect(trees.get("")).rejects.toThrow("treeish")
    await expect(trees.get("../acme/other")).rejects.toThrow("segment")
    expect(calls).toHaveLength(0)
  })
})

describe("comparing two refs", () => {
  const compare = {
    status: "ahead",
    ahead_by: 2,
    behind_by: 0,
    total_commits: 2,
    commits: [{ sha: "abc" }],
    files: [{ filename: "src/login.ts", status: "modified", patch: "@@ -1 +1 @@" }],
  }

  // A pull request shows the three-dot diff, so that is what a caller gets unless it asks otherwise.
  test("counts from the merge base by default, and from the base itself when asked", async () => {
    const calls = record(() => json(compare))
    const repo = (await connect()).repo(webRepo)

    const threeDot = await repo.compare({ base: "main", head: "feature/login" })
    await repo.compare({ base: "main", head: "feature/login" }, { diff: "two-dot" })

    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/repos/acme/web/compare/main...feature/login",
      "/repos/acme/web/compare/main..feature/login",
    ])
    expect(threeDot).toMatchObject({ status: "ahead", ahead_by: 2 })
    expect(threeDot.files[0]?.patch).toBe("@@ -1 +1 @@")
  })

  test("reads one side of the comparison and its merge base", async () => {
    record(() =>
      json({ base_commit: { sha: "base-sha" }, merge_base_commit: { sha: "merge-sha" } })
    )

    const result = await (await connect()).repo(webRepo).compare({ base: "v1.0.0", head: "v1.1.0" })

    expect(result.base_commit.sha).toBe("base-sha")
    expect(result.merge_base_commit.sha).toBe("merge-sha")
  })

  // A ref that walks up the path would ask GitHub for another repository's files.
  test("refuses an empty ref, and a segment that walks up the path", async () => {
    const calls = record()
    const repo = (await connect()).repo(webRepo)

    await expect(repo.compare({ base: "", head: "main" })).rejects.toThrow("base")
    await expect(repo.compare({ base: "main", head: "../acme/other" })).rejects.toThrow("segment")
    expect(calls).toHaveLength(0)
  })
})

describe("reading a file at a ref", () => {
  test("reads a file, its base64 content, at the ref it was asked for", async () => {
    const calls = record(() =>
      json({ type: "file", encoding: "base64", content: "aGVsbG8=", path: "src/login.ts" })
    )

    const file = await (
      await connect()
    )
      .repo(webRepo)
      .contents.get("src/login.ts", { ref: "feature/login" })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/contents/src/login.ts")
    expect(calls[0]?.url.searchParams.get("ref")).toBe("feature/login")
    expect(file).toMatchObject({ type: "file", encoding: "base64", content: "aGVsbG8=" })
  })

  test("reads a directory, and the root without a path", async () => {
    const calls = record(() =>
      json([{ type: "file", name: "login.ts", path: "src/login.ts", size: 42 }])
    )
    const contents = (await connect()).repo(webRepo).contents

    const entries = await contents.get("src")
    const root = await contents.get()
    await contents.get("")

    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/repos/acme/web/contents/src",
      "/repos/acme/web/contents",
      "/repos/acme/web/contents",
    ])
    expect(Array.isArray(entries)).toBe(true)
    expect(Array.isArray(root)).toBe(true)
  })

  // A file over 1 MB comes back with an empty content, so its bytes have to be asked for.
  test("reads a file's raw bytes, asking GitHub for them without its JSON", async () => {
    const calls = record(() => new Response("const a = 1\n"))

    const response = await (
      await connect()
    )
      .repo(webRepo)
      .contents.raw("src/login.ts", { ref: "abc" })

    expect(calls[0]?.url.pathname).toBe("/repos/acme/web/contents/src/login.ts")
    expect(calls[0]?.url.searchParams.get("ref")).toBe("abc")
    expect(calls[0]?.headers.get("accept")).toBe("application/vnd.github.raw+json")
    expect(await response.text()).toBe("const a = 1\n")
  })

  test("refuses a path that walks up out of the repository", async () => {
    const calls = record()
    const contents = (await connect()).repo(webRepo).contents

    await expect(contents.get("../../other/secret.ts")).rejects.toThrow("segment")
    await expect(contents.raw("src/../secret.ts")).rejects.toThrow("segment")
    expect(calls).toHaveLength(0)
  })
})

describe("a review that stays open until it is submitted", () => {
  // Removal proof: require an event on create; a reviewer can then only post a verdict, never
  // collect comments and decide after reading the whole diff.
  test("keeps a review pending when it carries no verdict", async () => {
    const calls = record(() => json({ id: 11, state: "PENDING", body: "Note to self" }))
    const reviews = (await connect()).repo(webRepo).pulls.reviews

    const review = await reviews.create(7, {
      body: "Note to self",
      comments: [{ path: "src/login.ts", body: "Check this", line: 42 }],
    })

    expect(calls[0]?.body).toEqual({
      commit_id: undefined,
      body: "Note to self",
      event: undefined,
      comments: [
        {
          path: "src/login.ts",
          body: "Check this",
          line: 42,
          side: undefined,
          start_line: undefined,
          start_side: undefined,
          position: undefined,
        },
      ],
    })
    expect(review.state).toBe("PENDING")
  })

  test("submits a pending review with the verdict GitHub requires", async () => {
    const calls = record(() => json({ id: 11, state: "CHANGES_REQUESTED" }))
    const reviews = (await connect()).repo(webRepo).pulls.reviews

    // The event is REQUEST_CHANGES; CHANGES_REQUESTED is the state the review then reads as.
    const review = await reviews.submit(7, 11, { event: "REQUEST_CHANGES", body: "One fix." })

    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([
      "POST",
      "/repos/acme/web/pulls/7/reviews/11/events",
    ])
    expect(calls[0]?.body).toEqual({ event: "REQUEST_CHANGES", body: "One fix." })
    expect(review.state).toBe("CHANGES_REQUESTED")
  })

  // A pending review is submitted with a verdict, so a submit without one is refused before the
  // request rather than answered with a 422.
  test("refuses a submit without a verdict, or with one GitHub does not know", async () => {
    const calls = record()
    const reviews = (await connect()).repo(webRepo).pulls.reviews

    await expect(reviews.submit(7, 11, {} as never)).rejects.toThrow("event")
    await expect(reviews.submit(7, 11, { event: "DISMISS" as never })).rejects.toThrow("event")
    await expect(reviews.submit(7, 0, { event: "COMMENT", body: "x" })).rejects.toThrow("reviewId")
    expect(calls).toHaveLength(0)
  })

  test("edits and deletes a comment", async () => {
    const calls = record((_, index) =>
      index === 1 ? json({ id: 5, body: "Fixed." }) : new Response(null, { status: 204 })
    )
    const comments = (await connect()).repo(webRepo).pulls.comments

    const updated = await comments.update(5, { body: "Fixed." })
    await comments.delete(5)

    expect([calls[0]?.method, calls[0]?.url.pathname]).toEqual([
      "PATCH",
      "/repos/acme/web/pulls/comments/5",
    ])
    expect(calls[0]?.body).toEqual({ body: "Fixed." })
    expect([calls[1]?.method, calls[1]?.url.pathname]).toEqual([
      "DELETE",
      "/repos/acme/web/pulls/comments/5",
    ])
    expect(updated.body).toBe("Fixed.")
  })

  test("refuses to empty a comment's body", async () => {
    const calls = record()

    await expect(
      (await connect()).repo(webRepo).pulls.comments.update(5, { body: "  " })
    ).rejects.toThrow("body")
    expect(calls).toHaveLength(0)
  })
})
