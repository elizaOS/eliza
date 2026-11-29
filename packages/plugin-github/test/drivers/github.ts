// spec/github/index.md, "Story: Review the exact GitHub operation before it changes a repository"
import type { Driver } from "../../gen/github.conformance.ts"
import type { Event, GitHubCaller, GitHubOperation } from "../../gen/github.ts"
import {
  createGitHubMutationSession,
  GitHubService,
  type GitHubMutationSession,
  type GitHubOctokitClient,
} from "../../src/index.vibe"

interface BoundMutationHarness {
  readonly service: GitHubService
  readonly session: GitHubMutationSession
  readonly dispatched: string[]
}

const sessions = new Map<string, BoundMutationHarness>()

function createRecorderClient(dispatched: string[]): GitHubOctokitClient {
  return {
    pulls: {
      list: () => Promise.resolve({ data: [] }),
      createReview: (params) => {
        dispatched.push(`review:${params.owner}/${params.repo}#${params.pull_number}`)
        return Promise.resolve({ data: { id: 1 } })
      },
    },
    search: {
      issuesAndPullRequests: () => Promise.resolve({ data: { items: [] } }),
    },
    issues: {
      get: (params) => Promise.resolve({
        data: {
          number: params.issue_number,
          title: "issue",
          state: "open",
          html_url: `https://github.com/${params.owner}/${params.repo}/issues/${params.issue_number}`,
        },
      }),
      listForRepo: () => Promise.resolve({ data: [] }),
      create: (params) => {
        dispatched.push(`create:${params.owner}/${params.repo}:${params.title}`)
        return Promise.resolve({ data: { number: 1, html_url: "https://github.com/octo/projects/issues/1" } })
      },
      addAssignees: (params) => {
        dispatched.push(`assign:${params.owner}/${params.repo}#${params.issue_number}`)
        return Promise.resolve({ data: { assignees: [] } })
      },
      update: (params) => {
        dispatched.push(`${params.state ?? "open"}:${params.owner}/${params.repo}#${params.issue_number}`)
        return Promise.resolve({
          data: {
            number: params.issue_number,
            title: "issue",
            state: params.state ?? "open",
            html_url: `https://github.com/${params.owner}/${params.repo}/issues/${params.issue_number}`,
          },
        })
      },
      createComment: (params) => {
        dispatched.push(`comment:${params.owner}/${params.repo}#${params.issue_number}`)
        return Promise.resolve({ data: { id: 1, html_url: "https://github.com/octo/projects/issues/1#comment-1" } })
      },
      addLabels: (params) => {
        dispatched.push(`label:${params.owner}/${params.repo}#${params.issue_number}`)
        return Promise.resolve({ data: [] })
      },
    },
    activity: {
      listNotificationsForAuthenticatedUser: () => Promise.resolve({ data: [] }),
    },
  }
}

function harnessFor(key: string): BoundMutationHarness {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const dispatched: string[] = []
  const cache = new Map<string, unknown>()
  const service = new GitHubService()
  service.setClientForTesting("agent", createRecorderClient(dispatched), "account")
  const session = createGitHubMutationSession({
    service,
    runtime: {
      getCache: <T>(cacheKey: string) => Promise.resolve(cache.get(cacheKey) as T | undefined),
      setCache: (cacheKey: string, value: unknown) => {
        cache.set(cacheKey, value)
        return Promise.resolve(true)
      },
    },
  })
  const created: BoundMutationHarness = { service, session, dispatched }
  sessions.set(key, created)
  return created
}

export const driver: Driver<GitHubOperation> = {
  async reset() {
    for (const entry of sessions.values()) {
      await entry.service.stop()
    }
    sessions.clear()
  },
  dispatch(key: string, event: Event, by?: unknown) {
    return harnessFor(key).session.dispatchEvent(event, by as GitHubCaller)
  },
  observe(key: string): GitHubOperation {
    return harnessFor(key).session.state()
  },
  observeOutput(key: string) {
    return harnessFor(key).session.lastOutput()
  },
  receive(key: string, raw: unknown, by?: unknown) {
    return harnessFor(key).session.receive(raw, by)
  },
}

export const options = { keys: ["a", "b"] }
