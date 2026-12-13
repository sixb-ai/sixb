import { describe, expect, test } from "bun:test"
import { type DeployConfig, type DeployTarget, defineDeploy } from "@sixb/core/deploy"
import { validateDeployConfig } from "@sixb/core/internal/deploy"

const target: DeployTarget = {
  kind: "test",
  location: "test-server",
  listenAddress: () => ({ host: "127.0.0.1", port: 3000 }),
  deploy: async () => {},
  status: async () => ({ release: null, running: false, processes: [] }),
  logs: async () => {},
  control: async () => {},
  check: async () => [],
}

function config(overrides: Record<string, unknown> = {}): unknown {
  return { name: "northline", domain: "example.com", target, ...overrides }
}

function rejects(value: unknown, message: string | RegExp): void {
  expect(() => validateDeployConfig(value)).toThrow(message)
}

describe("deploy config validation", () => {
  test("accepts every setting a deployment can use", () => {
    const full = defineDeploy({
      name: "northline",
      domain: "example.com",
      target,
      env: { SIXB_ERROR_EMAIL_TO: "ops@example.com" },
      services: {
        web: {
          domain: "app.example.com",
          apiOnly: false,
          env: { POSTGRES_POOL_MAX: "6" },
          process: {},
        },
        orchestrator: { process: { killTimeoutMs: 30_000 } },
        workers: {
          class: "all",
          kinds: ["sync", "agent", "workflow"],
          size: ["small", "medium"],
          realtimeConcurrency: 8,
          computeConcurrency: 2,
          process: { instances: 2, maxMemory: "1.5G" },
        },
        branches: {
          concurrency: 4,
          process: { instances: 1 },
        },
      },
      processes: {
        "nas-watcher": {
          entrypoint: "scripts/nas-watch.ts",
          args: ["--recursive"],
          process: { restartDelayMs: 5_000, maxMemory: "256M" },
        },
      },
      shares: { domain: "share.example.com" },
    })

    expect(validateDeployConfig(full)).toBe(full as DeployConfig)
  })

  test("requires a deploy target", () => {
    rejects(config({ target: undefined }), "[SixbDeploy] target is required")
    rejects(config({ target: { host: "203.0.113.10" } }), "target is not a deploy target")
  })

  test("names settings it does not know, and where a moved one went", () => {
    rejects(config({ host: "203.0.113.10" }), "Unknown deploy setting 'host'")
    rejects(
      config({ services: { web: { port: 3012 } } }),
      "The target picks the ports; remove the setting."
    )
    rejects(
      config({ services: { api: true } }),
      "The API and app are one `web` service now; remove `api` and configure `web`."
    )
    rejects(
      config({ services: { app: true } }),
      "The API and app are one `web` service now; remove `app` and configure `web`."
    )
    rejects(config({ services: { sentinel: true } }), "Unknown deploy setting 'services.sentinel'")
    rejects(
      config({ services: { atlas: false } }),
      "Atlas's pages are part of the web service now; remove the setting and configure `web`."
    )
  })

  test("runs HTTP and single-instance services as one process", () => {
    rejects(
      config({ services: { web: { process: { instances: 2 } } } }),
      "HTTP services run one process each."
    )
    rejects(
      config({ services: { orchestrator: { process: { instances: 2 } } } }),
      "The orchestrator runs exactly one process"
    )
  })

  test("says where the scheduler went", () => {
    rejects(
      config({ services: { scheduler: false } }),
      "The orchestrator runs cron schedules now; remove the setting."
    )
  })

  test("checks names and domains", () => {
    rejects(config({ name: "Northline" }), "name must use lowercase letters")
    rejects(config({ name: "northline-" }), "name must use lowercase letters")
    rejects(config({ domain: "https://example.com" }), "domain must be a hostname")
    rejects(
      config({ services: { web: { domain: "bad_host.example.com" } } }),
      "services.web.domain must be a valid hostname"
    )
    rejects(config({ shares: { domain: "https://share.example.com" } }), "shares.domain must be")
    rejects(config({ shares: {} }), "shares.domain must be a non-empty string")
  })

  test("checks worker class, kinds, size, and concurrency", () => {
    rejects(config({ services: { workers: { types: ["sync"] } } }), "uses `class`")
    rejects(
      config({ services: { workers: { class: "heavy" } } }),
      "must be one of all, realtime, compute"
    )
    rejects(config({ services: { workers: { kinds: [] } } }), "non-empty list of worker kinds")
    rejects(
      config({ services: { workers: { kinds: ["sync", "sentinel"] } } }),
      'unknown worker kind "sentinel"'
    )
    rejects(
      config({ services: { workers: { kinds: ["sync", "sync"] } } }),
      "lists sync more than once"
    )
    rejects(config({ services: { workers: { kinds: ["branches"] } } }), "services.branches: true")
    rejects(config({ services: { workers: { size: "huge" } } }), "unknown size 'huge'")
    rejects(
      config({ services: { workers: { concurrency: { agent: 1 } } } }),
      "single number for single-class workers"
    )
    rejects(
      config({ services: { workers: { concurrency: 2 } } }),
      "applies to a single worker class"
    )
    rejects(
      config({ services: { workers: { class: "compute", concurrency: 0 } } }),
      "services.workers.concurrency must be a positive integer"
    )
  })

  test("points a config that still names the action worker to where Actions run", () => {
    const removed = "Actions run in the process that requests them (API, workflows, syncs)."
    rejects(
      config({ services: { workers: { kinds: ["sync", "action"] } } }),
      `services.workers.kinds names "action", which is no longer a worker type: ${removed}`
    )
  })

  test("checks environment variables", () => {
    rejects(config({ env: { "bad-name": "1" } }), "env.bad-name is not a valid environment")
    rejects(config({ env: { PORT: 3000 } }), "env.PORT must be a string")
  })

  test("keeps project processes inside the project and off service names", () => {
    const process = (definition: unknown) => config({ processes: { watcher: definition } })

    rejects(config({ processes: { web: { entrypoint: "web.ts" } } }), "uses the name of a Sixb")
    rejects(process({ entrypoint: "../outside.ts" }), "must be a path inside the project")
    rejects(process({ entrypoint: "/usr/bin/env" }), "must be a path inside the project")
    rejects(process({ entrypoint: "watch.ts", args: [1] }), "args must be an array of strings")
    rejects(
      process({ entrypoint: "watch.ts", process: { maxMemory: "lots" } }),
      'maxMemory must be a size such as "512M"'
    )
  })
})
