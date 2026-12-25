import type {
  DeployCheck,
  DeployCommand,
  DeployPreviewStatus,
  DeployRelease,
  DeployStatus,
} from "@sixb/core/deploy"
import {
  commands,
  header,
  headline,
  marked,
  pad,
  plural,
  type Row,
  remedy,
  rows,
  type Status,
  screen,
  section,
  stack,
  table,
  warnings as warningLines,
} from "./layout"
import { glyph, tone } from "./theme"

export function deployReleaseView({
  release,
  configPath,
  warnings = [],
}: {
  release: DeployRelease
  configPath: string
  warnings?: readonly string[]
}): string {
  const steps = [
    ...(release.steps.env ? [{ label: "env", commands: [release.steps.env] }] : []),
    { label: "build", commands: release.steps.build },
    { label: "before start", commands: release.steps.beforeStart },
  ]
  const labelWidth =
    Math.max(
      ...release.services.map((service) => service.name.length),
      ...steps.map((step) => step.label.length)
    ) + 2
  const originWidth = Math.max(
    0,
    ...release.services.map((service) => service.http?.publicOrigin.length ?? 0)
  )
  const origins = new Set(
    release.services.flatMap((service) => (service.http ? [service.http.publicOrigin] : []))
  )
  // The public origins already show beside their services; list only what the config set.
  const env = Object.entries(release.env).filter(
    ([key, value]) => !(key.endsWith("_PUBLIC_ORIGIN") && origins.has(value))
  )
  const continuation = " ".repeat(labelWidth)

  const services = release.services.map((service) => {
    const first = service.http
      ? `${tone.url(service.http.publicOrigin)}${" ".repeat(originWidth - service.http.publicOrigin.length + 2)}${tone.muted(`${glyph.arrow} ${service.http.host}:${service.http.port}`)}`
      : tone.muted(describeDeployProcess(service))
    const extra = [
      tone.faint(`$ ${formatDeployCommand(service.command)}`),
      ...Object.entries(service.env)
        .filter(([key, value]) => release.env[key] !== value)
        .map(([key, value]) => tone.muted(`${key}=${value}`)),
    ]
    return [
      `${pad(service.name, labelWidth)}${first}`,
      ...extra.map((line) => `${continuation}${line}`),
    ].join("\n")
  })

  return screen(
    stack(
      header("deploy --dry-run", release.name),
      tone.muted(`${release.target.kind} ${release.target.location} ${glyph.dot} ${configPath}`)
    ),
    release.preview ? section("Preview", previewRows(release.preview)) : null,
    section("Services", services.join("\n")),
    section(
      "Steps",
      steps
        .map(
          (step) =>
            `${pad(step.label, labelWidth)}${step.commands
              .map(formatDeployCommand)
              .join(tone.faint(` ${glyph.arrow} `))}`
        )
        .join("\n")
    ),
    section(
      "Environment",
      stack(
        ...env.map(([key, value]) => `${key}${tone.faint("=")}${value}`),
        origins.size > 0 ? tone.muted("plus the public origins above") : null
      )
    ),
    warningLines(warnings),
    headline("idle", "Nothing was deployed", "--json prints the full release")
  )
}

function previewRows({ branch, memory, cpu, max }: NonNullable<DeployRelease["preview"]>): string {
  return rows([
    { label: "branch", value: branch },
    { label: "limits", value: `${memory} of memory${cpu === undefined ? "" : `, ${cpu} CPU`}` },
    { label: "at once", value: plural(max, "preview") },
    { label: "data", value: "a copy of production's, which production makes as it deploys" },
  ])
}

/** The line a finished deploy step prints. */
export function deployStepLine(label: string, seconds: string): string {
  return `${tone.ok(glyph.ok)} ${label} ${tone.faint(`(${seconds}s)`)}`
}

/** How a deploy ended. What was deployed, and where, opened the deploy's output already. */
export function deployCompleteView({
  release,
  seconds,
  keptEnv = false,
  warnings = [],
}: {
  release: DeployRelease
  seconds?: number
  /** The deploy couldn't update the server's `.env`, so this release runs on its current values. */
  keptEnv?: boolean
  warnings?: readonly string[]
}): string {
  const urls = [
    ...release.services.flatMap((service) =>
      service.http ? [{ label: service.name, value: service.http.publicOrigin }] : []
    ),
    ...(release.shares ? [{ label: "shares", value: `https://${release.shares.domain}` }] : []),
  ]
  return screen(
    headline(
      "ok",
      release.preview
        ? `Preview of ${release.preview.branch} deployed`
        : `${release.name} deployed`,
      seconds === undefined ? undefined : `${seconds.toFixed(1)}s`
    ),
    urls.length > 0 ? rows(urls) : null,
    keptEnv
      ? marked(
          tone.warn(glyph.warn),
          "This release runs on the server's current .env, not on the latest values. Deploy again to update them.",
          tone.muted
        )
      : null,
    warningLines(warnings)
  )
}

export function previewDestroyedView({
  branch,
  location,
}: {
  branch: string
  location: string
}): string {
  return screen(headline("ok", `Preview of ${branch} taken down`, location))
}

export function deployStatusView({
  name,
  location,
  status,
  previews = [],
  previewsError,
  deploy = "sixb deploy",
}: {
  name: string
  location: string
  status: DeployStatus
  previews?: readonly DeployPreviewStatus[]
  /** Why nobody could say which previews run. */
  previewsError?: string
  /** What deploys it. */
  deploy?: string
}): string {
  if (!status.release) {
    return screen(
      header("deploy status", name),
      headline("idle", `Nothing is deployed on ${location} yet.`),
      `${tone.faint("$")} ${tone.blue(deploy)}`
    )
  }
  const healthy =
    status.running && status.processes.every((process) => process.status === "running")
  const release = status.release
  return screen(
    header("deploy status", location),
    status.processes.length > 0
      ? table(
          ["", "service", "pid", "cpu", "memory", "restarts", "up"],
          status.processes.map((process) => [
            process.status === "running" ? tone.blue(glyph.live) : tone.warn(glyph.idle),
            process.instance === 0 ? process.service : `${process.service}#${process.instance}`,
            process.pid === undefined ? "-" : String(process.pid),
            process.cpuPercent === undefined ? "-" : `${process.cpuPercent.toFixed(1)}%`,
            process.memoryBytes === undefined ? "-" : formatBytes(process.memoryBytes),
            process.restarts > 0 ? tone.warn(String(process.restarts)) : String(process.restarts),
            process.status === "running" && process.startedAt
              ? formatAge(process.startedAt, "")
              : tone.warn(process.status),
          ])
        )
      : tone.muted("The supervisor is not running."),
    stack(
      ...status.processes
        .filter((process) => process.lastError)
        .map((process) =>
          marked(tone.warn(glyph.warn), `${process.service}: ${process.lastError}`, tone.muted)
        )
    ) || null,
    stack(
      headline(
        healthy ? "live" : "warn",
        `${name} ${healthy ? "is running" : status.running ? "needs attention" : "is stopped"}`
      ),
      `  ${tone.muted(`${release.commit.slice(0, 12)} ${glyph.dot} ${release.ref} ${glyph.dot} deployed ${formatAge(release.deployedAt)} by ${release.deployedBy}`)}`
    ),
    previews.length > 0
      ? section(
          "Previews",
          table(
            ["branch", "commit", "deployed"],
            previews.map(({ branch, release }) => [
              branch,
              release.commit.slice(0, 12),
              `${formatAge(release.deployedAt)} by ${release.deployedBy}`,
            ])
          )
        )
      : null,
    previewsError
      ? marked(tone.warn(glyph.warn), `Previews unknown: ${previewsError}`, tone.muted)
      : null
  )
}

const CHECK_STATUS = {
  ok: "ok",
  fail: "idle",
  warning: "warn",
} as const satisfies Record<DeployCheck["status"], Status>

export function deployChecksView({
  name,
  location,
  checks,
  next: deploy,
}: {
  name: string
  location: string
  checks: readonly DeployCheck[]
  /** What deploys it, once nothing stands in the way. */
  next: string
}): string {
  const blocking = checks.filter((check) => check.status === "fail")
  const warnings = checks.filter((check) => check.status === "warning")
  const next = blocking.length > 0 ? "the steps above, then sixb deploy check" : deploy
  // Unwrapped and together, so they paste into a root shell on the server as they are.
  const fixes = [
    ...new Set(
      checks.filter((check) => check.status !== "ok").flatMap((check) => check.commands ?? [])
    ),
  ]

  return screen(
    header("deploy check", location),
    rows(
      checks.map(
        (check): Row => ({
          label: check.label,
          value: check.detail,
          status: CHECK_STATUS[check.status],
          ...(check.remedy ? { remedy: check.remedy } : {}),
        })
      )
    ),
    blocking.length > 0
      ? headline("warn", `${name} · ${blocking.length} to fix before deploying`)
      : headline(
          "ok",
          `${name} is ready to deploy`,
          warnings.length > 0 ? `${warnings.length} to look at` : undefined
        ),
    fixes.length > 0 ? section("Run once on the server, as root", commands(fixes)) : undefined,
    nextStep(next)
  )
}

/** The one thing to do next: a command to run, or what to do in words. */
function nextStep(next: string): string {
  return section("Next steps", next.startsWith("sixb ") ? commands([next]) : remedy(next))
}

function formatAge(iso: string, suffix = " ago"): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  const age =
    seconds < 60
      ? `${seconds}s`
      : seconds < 3600
        ? `${Math.floor(seconds / 60)}m`
        : seconds < 86_400
          ? `${Math.floor(seconds / 3600)}h`
          : `${Math.floor(seconds / 86_400)}d`
  return `${age}${suffix}`
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}M`
  return `${Math.round(bytes / 1024)}K`
}

function describeDeployProcess(service: DeployRelease["services"][number]): string {
  const count = plural(service.instances, "process", "processes")
  if (service.kind === "script") return `project script · ${count}`
  // `worker-group` without worker types runs every type the project registers work for.
  const namesWorkerTypes = service.command.args[1] && !service.command.args[1].startsWith("-")
  if (service.kind === "workers" && !namesWorkerTypes) {
    return `${count} · every worker type the project registers`
  }
  return count
}

function formatDeployCommand(command: DeployCommand): string {
  return [command.program, ...command.args].join(" ")
}
