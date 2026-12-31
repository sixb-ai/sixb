/**
 * A deployment of this project: which services run, how browsers reach them, and the target that
 * runs them. `sixb deploy` loads it from `sixb.deploy.ts`; the running app never reads it.
 */
export interface DeployConfig {
  /**
   * Names the deployment on its target and in default domains. Lowercase letters, numbers, and
   * hyphens.
   */
  readonly name: string
  /**
   * Parent domain for HTTP services without their own `domain`: `<name>.<domain>`.
   * Required unless `services.web.domain` is set or `services.web` is `false`.
   */
  readonly domain?: string
  /** Where the services run, such as `new SshTarget({ host })` from `@sixb/deploy-ssh`. */
  readonly target: DeployTarget
  /**
   * Environment for every service and release step. Committed with the project, so secrets
   * belong in the target's `.env` instead, or in the source `sixb.env.ts` names.
   */
  readonly env?: DeployEnv
  /** Override or disable the Sixb services. Every service runs unless set to `false`. */
  readonly services?: DeployServicesConfig
  /** Long-running project scripts, supervised alongside the Sixb services. */
  readonly processes?: Readonly<Record<string, DeployProcessDefinition>>
  /**
   * Where shared links open, such as `{ domain: "share.northline.com" }`: a link is then
   * `https://share.northline.com/<secret>`. Without it, links open on the web domain under `/s/`.
   * Needs the web service with the app enabled.
   */
  readonly shares?: DeploySharesConfig
  /**
   * Runs the project's git branches beside production, each on its own copy of production's data:
   * `sixb deploy --preview <branch>` ships one. Without it, branches run on people's computers only.
   */
  readonly previews?: DeployPreviewsConfig
}

export interface DeployPreviewsConfig {
  /**
   * Where previews run: an account of their own, on production's server or another one. A branch's
   * code can read what its account can, so production's own account is refused.
   */
  readonly target: DeployTarget
  /**
   * Serves each preview at `<branch>.<domain>`. A domain apart from production's, such as
   * `shop-previews.dev`: a browser would send production's cookies to a preview on the same site.
   */
  readonly domain: string
  /** How many previews run at once. Each takes 18 database connections. Defaults to 3. */
  readonly max?: number
  /** What each preview may use of its machine. */
  readonly limits?: DeployPreviewLimits
}

export interface DeployPreviewLimits {
  /** Memory for the preview's processes together, such as `"2G"`, the default. */
  readonly memory?: string
  /** CPU cores, such as `1` or `0.5`. Without it, a preview shares the machine's. */
  readonly cpu?: number
}

export interface DeploySharesConfig {
  /** Public hostname of the share domain, distinct from every service's. */
  readonly domain: string
}

export type DeployEnv = Readonly<Record<string, string>>

/** The services a browser or client reaches through a public domain. */
export type DeployHttpServiceName = "web"

/** The services that must run as exactly one process: a second would duplicate their work. */
export type DeploySingletonServiceName = "orchestrator"

export type DeployServiceName =
  DeployHttpServiceName | DeploySingletonServiceName | "agents" | "workers"

export type DeployWorkerType =
  "sync" | "pipeline" | "projection" | "workflow" | "lake" | "render" | "branches"

export interface DeployServicesConfig {
  readonly web?: boolean | DeployHttpServiceConfig
  /** Always runs: everything else relies on it, so it can be adjusted but never turned off. */
  readonly orchestrator?: DeploySingletonServiceConfig
  /** Runs agent turns, apart from the workers. Runs in a project that uses agents. */
  readonly agents?: boolean | DeployAgentsConfig
  /** Runs all other background work, such as syncs and pipelines, in one process. */
  readonly workers?: boolean | DeployWorkersConfig
}

export interface DeployHttpServiceConfig {
  /** Public hostname. Defaults to `<name>.<domain>`. */
  readonly domain?: string
  /** Serve only the HTTP API and WebSockets, without the built browser app. */
  readonly apiOnly?: boolean
  /** Added to the deployment's `env` for this service only. */
  readonly env?: DeployEnv
  readonly process?: DeployProcessOptions
}

export interface DeploySingletonServiceConfig {
  /** Added to the deployment's `env` for this service only. */
  readonly env?: DeployEnv
  readonly process?: DeployProcessOptions
}

export interface DeployAgentsConfig {
  /** Agent turns the process runs at once. Defaults to 8. */
  readonly concurrency?: number
  /** Added to the deployment's `env` for the agents only. */
  readonly env?: DeployEnv
  readonly process?: DeployProcessOptions
}

export interface DeployWorkersConfig {
  /** Jobs each worker type runs at once inside one process. */
  readonly concurrency?: Readonly<Partial<Record<DeployWorkerType, number>>>
  /** Added to the deployment's `env` for the workers only. */
  readonly env?: DeployEnv
  readonly process?: DeployScalableProcessOptions
}

export interface DeployProcessDefinition {
  /** Script to run with Bun, relative to the project directory. */
  readonly entrypoint: string
  readonly args?: readonly string[]
  /** Added to the deployment's `env` for this process only. */
  readonly env?: DeployEnv
  readonly process?: DeployScalableProcessOptions
}

export interface DeployProcessOptions {
  /**
   * How long a stopping process may take before it is killed. Defaults to 70000 for a service,
   * which first lets the Actions it is running and their effects finish, and 10000 for a process
   * of your own.
   */
  readonly killTimeoutMs?: number
  /** Wait before restarting a process that exited, growing with each restart. Defaults to 1000. */
  readonly restartDelayMs?: number
  /** Restart the process when its memory passes this size, such as `"512M"` or `"2G"`. */
  readonly maxMemory?: string
}

export interface DeployScalableProcessOptions extends DeployProcessOptions {
  /** How many copies of the process to run. Defaults to 1. */
  readonly instances?: number
}

/**
 * Runs a deployment. `@sixb/deploy-ssh` provides the SSH target. Third-party targets are not
 * supported in 0.1.x: this contract still grows with each thing `sixb deploy` learns to do.
 */
export interface DeployTarget {
  /** The kind of target, shown in `sixb deploy` output, such as `"ssh"`. */
  readonly kind: string
  /** Where the deployment runs, shown in output, such as `"sixb@203.0.113.10"`. */
  readonly location: string
  /** The address an HTTP service listens on, where the target's proxy reaches it. */
  listenAddress(service: DeployHttpServiceName): DeployListenAddress
  /**
   * Ships the source, runs the release, and resolves once its services answer. Rejects with the
   * reason when a step fails; the steps it reported say how far it got.
   */
  deploy(release: DeployRelease, source: DeploySource, context: DeployContext): Promise<void>
  /** What the deployment runs right now, and which release it runs. */
  status(context: DeployOperationContext): Promise<DeployStatus>
  /** Writes recent log lines, then new ones as they arrive when `follow` is set. */
  logs(options: DeployLogsOptions, context: DeployOperationContext): Promise<void>
  /** Restarts, stops, or starts one service, or every service. */
  control(
    action: DeployControlAction,
    service: string | undefined,
    context: DeployOperationContext
  ): Promise<void>
  /** What stands between the target and a working deploy of the release, changing nothing. */
  check(release: DeployRelease, context: DeployCheckContext): Promise<readonly DeployCheck[]>
  /**
   * Runs a script against the deployed project, as `sixb run` would there, with the environment the
   * deployment's services start from and the script's output on this terminal. Resolves with its
   * exit code; rejects only when the target cannot run it.
   */
  run?(script: DeployScript, context: DeployOperationContext): Promise<number>
  /**
   * Takes a preview off the target: its processes, routes and files. Does nothing for one that is
   * not there. A target without it runs no previews.
   */
  destroy?(context: DeployPreviewContext): Promise<void>
  /** The deployment's previews on the target. */
  previews?(context: Pick<DeployOperationContext, "name">): Promise<readonly DeployPreviewStatus[]>
  /**
   * Replaces what the deployment serves of one system's desktop app with the files in
   * `release.dir`, all at once. The app serves them at `/__sixb/desktop/<platform>/` from the
   * folder `SIXB_DESKTOP_DIR` names.
   */
  publishDesktop?(release: DeployDesktopRelease, context: DeployOperationContext): Promise<void>
}

export interface DeployCheck {
  readonly id: string
  /** What was checked, such as `"SSH"` or `"api DNS"`. */
  readonly label: string
  /** `fail` stops a deploy until `remedy` is done; a `warning` does not. */
  readonly status: "ok" | "fail" | "warning"
  readonly detail: string
  /** What to do about it, when the status is not `ok`. */
  readonly remedy?: string
  /** Shell commands that fix it, for someone with administrator rights on the target to run once. */
  readonly commands?: readonly string[]
}

export interface DeployCheckContext extends DeployOperationContext {
  /** The project's directory inside its repository: `.` at the root. */
  readonly projectPath: string
  /** The project prints with Chromium through Playwright, so the target needs its libraries. */
  readonly chromium: boolean
  /** The project's env source reads on the server with a token file, not an identity of its own. */
  readonly envToken: boolean
}

export interface DeployListenAddress {
  readonly host: string
  readonly port: number
}

/**
 * Everything a deployment runs, resolved by `sixb deploy` from `sixb.deploy.ts`. A target decides
 * where and how it runs; which processes exist, and the command each one starts with, come from
 * Sixb.
 */
export interface DeployRelease {
  readonly name: string
  readonly target: { readonly kind: string; readonly location: string }
  /** The Bun version the project runs on. */
  readonly bunVersion: string
  /** The environment every step and service starts from. */
  readonly env: DeployEnv
  readonly steps: {
    /**
     * Writes the target's `.env` from the project's source, before anything is built. The target
     * adds `--token-file` with the token it keeps. Set only for a project with a source.
     */
    readonly env?: DeployCommand
    /** Runs while the previous release still serves. */
    readonly build: readonly DeployCommand[]
    /**
     * Runs before the new release starts. The SSH target keeps the previous release serving
     * meanwhile, unless storage migrations are pending: then the services stop first.
     */
    readonly beforeStart: readonly DeployCommand[]
  }
  readonly services: readonly DeployReleaseService[]
  /** The share domain: its `/api` and `/ws` reach the API, everything else the app. */
  readonly shares?: DeploySharesConfig
  /** Set when the release is a branch's preview, not the deployment itself. */
  readonly preview?: DeployReleasePreview
}

export interface DeployReleasePreview extends DeployPreview {
  /** How many previews the target may run at once, this one included. */
  readonly max: number
  /** Memory for the preview's processes together, such as `"2G"`. */
  readonly memory: string
  /** CPU cores the preview's processes may use together. */
  readonly cpu?: number
}

/** A branch's preview, by its git branch and the name it takes in files, units and domains. */
export interface DeployPreview {
  readonly branch: string
  /** Lowercase letters, digits and hyphens. */
  readonly namespace: string
}

export interface DeployCommand {
  /** `sixb` is the CLI the project installs; `bun` runs a project script. */
  readonly program: "sixb" | "bun"
  readonly args: readonly string[]
}

export interface DeployReleaseService {
  readonly name: string
  readonly kind: "http" | "singleton" | "agents" | "workers" | "script"
  readonly command: DeployCommand
  /** The complete environment: the release's, then the service's own additions. */
  readonly env: DeployEnv
  readonly instances: number
  readonly http?: DeployReleaseHttp
  readonly process: DeployReleaseProcess
}

export interface DeployReleaseHttp extends DeployListenAddress {
  readonly domain: string
  readonly publicOrigin: string
  /** Answers once the service can take traffic, when the service has such a route. */
  readonly readinessPath?: string
}

export interface DeployReleaseProcess {
  readonly killTimeoutMs: number
  readonly restartDelayMs: number
  readonly maxMemory?: string
}

/** The committed files a deployment runs, read from git by `sixb deploy`. */
export interface DeploySource {
  /** The commit being deployed. */
  readonly commit: string
  /** What the deployer asked for, such as `HEAD` or `main`. */
  readonly ref: string
  /** The project's directory inside the repository: `.` at its root. */
  readonly projectPath: string
  /** Tar archives of the committed files: the repository first, then each submodule. */
  readonly archives: readonly DeploySourceArchive[]
}

export interface DeploySourceArchive {
  /** Where the archive's files belong, relative to the repository root: `.` for the root. */
  readonly path: string
  open(): ReadableStream<Uint8Array>
}

export interface DeployOperationContext {
  /** The deployment's `name`, which a target may run several of. */
  readonly name: string
  /** The branch's preview to act on, in place of the deployment itself. */
  readonly preview?: DeployPreview
}

export interface DeployPreviewContext extends DeployOperationContext {
  readonly preview: DeployPreview
}

export interface DeployContext extends DeployOperationContext {
  /** Who deployed, recorded with the release. */
  readonly deployedBy: string
  report(event: DeployEvent): void
}

export type DeployEvent =
  /** The steps the deployment will run, reported before the first one starts. */
  | { readonly type: "steps"; readonly labels: readonly string[] }
  | { readonly type: "step"; readonly index: number; readonly status: "running" | "done" }
  | { readonly type: "output"; readonly line: string }

export interface DeployStatus {
  /** The release the target last deployed, if any. */
  readonly release: DeployRecord | null
  /** Whether the target's process supervisor is running. */
  readonly running: boolean
  readonly processes: readonly DeployProcessStatus[]
}

export interface DeployPreviewStatus extends DeployPreview {
  /** The release it runs. */
  readonly release: DeployRecord
}

export interface DeployRecord {
  /** The git branch, for a preview's release. */
  readonly branch?: string
  readonly commit: string
  readonly ref: string
  readonly deployedAt: string
  readonly deployedBy: string
}

export interface DeployProcessStatus {
  readonly service: string
  readonly instance: number
  readonly status: "starting" | "running" | "stopping" | "stopped" | "exited"
  readonly pid?: number
  readonly restarts: number
  readonly startedAt?: string
  readonly cpuPercent?: number
  readonly memoryBytes?: number
  readonly lastError?: string
}

export interface DeployLogsOptions {
  /** One service's logs, or every service's. */
  readonly service?: string
  /** How many recent lines to write first. */
  readonly tail: number
  readonly follow: boolean
  write(line: string): void
}

export type DeployControlAction = "restart" | "start" | "stop"

/** One system's desktop app, as `sixb desktop release` built it. */
export interface DeployDesktopRelease {
  readonly platform: "darwin" | "win32"
  readonly version: string
  /** A local folder of the files to serve, as they are. */
  readonly dir: string
}

/** A script `sixb run --deployed` runs on the deployment. */
export interface DeployScript {
  /**
   * Its path relative to the project, with forward slashes. It runs from there in the deployed
   * code, so its imports resolve against what is deployed.
   */
  readonly path: string
  readonly source: Uint8Array
  /** Passed to the script untouched. */
  readonly args: readonly string[]
}
