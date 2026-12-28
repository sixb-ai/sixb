import { describe, expect, test } from "bun:test"
import { defineDeploy, type DeployConfig, type DeployTarget } from "@sixb/core/deploy"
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

/** One that runs previews, as another account. */
const previewTarget: DeployTarget = {
  ...target,
  location: "previews@test-server",
  destroy: async () => {},
  previews: async () => [],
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
        agents: { concurrency: 16, process: { maxMemory: "1G" } },
        workers: {
          concurrency: { sync: 2, pipeline: 4 },
          process: { instances: 2, maxMemory: "1.5G" },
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
      previews: {
        target: previewTarget,
        domain: "northline-previews.dev",
        max: 5,
        limits: { memory: "3G", cpu: 0.5 },
      },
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
    // An API-only deployment had `app: false`: it is told how to keep the app off.
    rejects(
      config({ services: { app: false } }),
      "remove `app` and configure `web` (`web: { apiOnly: true }` serves the API alone)."
    )
    rejects(config({ services: { sentinel: true } }), "Unknown deploy setting 'services.sentinel'")
    // Reproduce: drop the boolean check; a deploy without an orchestrator never repairs its turns.
    for (const orchestrator of [false, true]) {
      rejects(
        config({ services: { orchestrator } }),
        "services.orchestrator always runs: it runs schedules, retries what failed and repairs"
      )
    }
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

  test("checks what the agents and the workers may set", () => {
    rejects(
      config({ services: { workers: { concurrency: { sync: 0 } } } }),
      "services.workers.concurrency.sync must be a positive integer"
    )
    rejects(
      config({ services: { workers: { concurrency: { sentinel: 1 } } } }),
      'unknown worker type "sentinel"'
    )
    rejects(
      config({ services: { agents: { concurrency: 0 } } }),
      "services.agents.concurrency must be a positive integer"
    )
    rejects(
      config({ services: { agents: { process: { instances: 2 } } } }),
      "raise services.agents.concurrency for more turns at once"
    )
  })

  test("points a config from before agents had their own service to what replaces it", () => {
    rejects(
      config({ services: { workers: { types: ["sync", "agent"] } } }),
      "agents run in the `agents` service. Remove the setting"
    )
    rejects(
      config({ services: { workers: { concurrency: { agent: 8 } } } }),
      "Set services.agents.concurrency."
    )
    rejects(
      config({ services: { workers: { concurrency: { action: 1 } } } }),
      "Actions run in the process that requests them (API, workflows, syncs)."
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

  test("checks previews: a domain, a target that takes them down, and limits", () => {
    const previews = (value: Record<string, unknown>) =>
      config({ previews: { target: previewTarget, domain: "northline-previews.dev", ...value } })

    rejects(previews({ target: undefined }), "previews.target is required")
    rejects(
      previews({ target: { ...previewTarget, destroy: undefined } }),
      'a target of kind "test" runs no previews'
    )
    rejects(previews({ domain: undefined }), "previews.domain")
    rejects(previews({ max: 0 }), "previews.max must be a positive integer")
    rejects(previews({ limits: { memory: "lots" } }), "previews.limits.memory must be a size")
    rejects(previews({ limits: { cpu: 0 } }), "previews.limits.cpu must be a number of cores")
  })

  // Reproduce: drop the comparison in `previews` (`deploy/validation.ts`): the code of any branch
  // then runs as the account whose files hold production's values.
  test("refuses production's own account for previews, and takes another on the same server", () => {
    const beside = { ...previewTarget, location: target.location }
    rejects(
      config({ previews: { target: beside, domain: "northline-previews.dev" } }),
      "previews.target is production's own account, test-server"
    )
  })
})
