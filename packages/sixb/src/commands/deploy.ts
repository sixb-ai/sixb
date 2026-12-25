import { relative } from "node:path"
import { writeJson } from "@sixb/cli"
import type {
  DeployConfig,
  DeployControlAction,
  DeployOperationContext,
  DeployPreviewStatus,
  DeployTarget,
} from "@sixb/core/deploy"
import { loadDeployConfig } from "../lib/deploy-config"
import { buildDeployRelease, workerChecks } from "../lib/deploy-release"
import { blocksDeploy, locationOf, shipRelease } from "../lib/deploy-ship"
import {
  commitHasProjectFile,
  packSource,
  projectPathOf,
  resolveBunVersion,
  usesChromium,
} from "../lib/deploy-source"
import { ENV_CONFIG_FILE, loadEnvConfig } from "../lib/env-config"
import { plainMessage, SixbCliError } from "../lib/errors"
import {
  deployChecksView,
  deployCompleteView,
  deployReleaseView,
  deployStatusView,
  renderStatic,
  withTask,
} from "../ui"

export interface DeployOptions {
  readonly dryRun?: boolean
  readonly json?: boolean
  readonly ref?: string
  readonly cwd?: string
}

export async function runDeploy(options: DeployOptions = {}): Promise<void> {
  const cwd = options.cwd ?? process.cwd()
  const { path, config } = await loadDeployConfig(cwd)
  await assertPreviews(config)
  const envSource = (await loadEnvConfig(cwd))?.source
  const envFromSource = Boolean(envSource)

  if (options.dryRun) {
    const release = buildDeployRelease(config, {
      bunVersion: await resolveBunVersion(cwd),
      envFromSource,
    })
    if (options.json) return writeJson(release)
    await renderStatic(
      deployReleaseView({
        release,
        configPath: relative(cwd, path) || path,
        warnings: configWarnings(config),
      })
    )
    return
  }

  const deployStartedAt = Date.now()
  const { source, release, checks } = await withTask("deploy", "Packing source", async (task) => {
    const source = await packSource(cwd, options.ref)
    const release = buildDeployRelease(config, {
      bunVersion: await resolveBunVersion(cwd, source),
      // `--ref` can name a commit from before the project had one, which can't run the pull.
      envFromSource: envFromSource && (await commitHasProjectFile(cwd, source, ENV_CONFIG_FILE)),
    })
    // Stop before uploading anything when the target already says the deploy cannot work.
    task.step(`Checking ${locationOf(config.target)}`)
    const checks = await config.target.check(release, {
      name: config.name,
      projectPath: source.projectPath,
      chromium: await usesChromium(cwd),
      envToken: envSource?.serverNeedsToken !== false,
    })
    return { source, release, checks }
  })
  if (checks.some(blocksDeploy)) {
    await renderStatic(
      deployChecksView({
        name: config.name,
        location: locationOf(config.target),
        checks,
        next: "sixb deploy",
      })
    )
    process.exit(1)
  }
  const { keptEnv } = await shipRelease({
    target: config.target,
    release,
    source,
    name: config.name,
    cwd,
  })
  await renderStatic(
    deployCompleteView({
      release,
      seconds: (Date.now() - deployStartedAt) / 1000,
      keptEnv,
      warnings: configWarnings(config),
    })
  )
}

export async function runDeployCheck(options: { readonly json?: boolean; readonly cwd?: string }) {
  const cwd = options.cwd ?? process.cwd()
  const { config } = await loadDeployConfig(cwd)
  await assertPreviews(config)
  const envSource = (await loadEnvConfig(cwd))?.source
  const project = {
    bunVersion: await resolveBunVersion(cwd),
    envFromSource: Boolean(envSource),
  }
  const context = {
    name: config.name,
    projectPath: await projectPathOf(cwd),
    chromium: await usesChromium(cwd),
    envToken: envSource?.serverNeedsToken !== false,
  }

  const release = buildDeployRelease(config, project)
  const targetChecks = await withTask("deploy check", `Checking ${locationOf(config.target)}`, () =>
    config.target.check(release, context)
  )
  const checks = [...targetChecks, ...workerChecks(config)]
  const previewChecks = config.previews
    ? await (await import("../lib/preview-checks")).checkPreviews(config, project, context)
    : []

  if (options.json) {
    // One list for a script: what previews need, apart by its id.
    writeJson([
      ...checks,
      ...previewChecks.map((check) => ({ ...check, id: `previews.${check.id}` })),
    ])
  } else {
    await renderStatic(
      deployChecksView({
        name: config.name,
        location: locationOf(config.target),
        checks,
        next: "sixb deploy",
      })
    )
    if (config.previews) {
      await renderStatic(
        deployChecksView({
          name: `${config.name} previews`,
          location: locationOf(config.previews.target),
          checks: previewChecks,
          next: "sixb deploy --preview <branch>",
        })
      )
    }
  }
  if ([...checks, ...previewChecks].some(blocksDeploy)) process.exitCode = 1
}

/** Before anything is shipped or checked. Loaded with previews only: it brings the runtime in. */
async function assertPreviews(config: DeployConfig): Promise<void> {
  if (!config.previews) return

  const { assertPreviewsApart } = await import("../lib/preview-release")
  assertPreviewsApart(config)
}

function configWarnings(config: DeployConfig): readonly string[] {
  return workerChecks(config).map((check) => `${check.label}: ${check.detail} ${check.remedy}`)
}

/** The deployment a command acts on: the project's own, or one of its previews. */
async function operated(
  config: DeployConfig,
  branch: string | undefined
): Promise<{
  readonly target: DeployTarget
  readonly context: DeployOperationContext
  readonly title: string
  /** What deploys it. */
  readonly deploy: string
}> {
  if (branch === undefined) {
    return {
      target: config.target,
      context: { name: config.name },
      title: config.name,
      deploy: "sixb deploy",
    }
  }

  const { previewOf, previewsOf } = await import("../lib/preview-release")
  const preview = previewOf(branch)
  return {
    target: previewsOf(config).target,
    context: { name: config.name, preview },
    title: `The preview of ${branch}`,
    deploy: `sixb deploy --preview ${branch}`,
  }
}

export async function runDeployStatus(options: {
  readonly json?: boolean
  readonly preview?: string
  readonly cwd?: string
}) {
  const { config } = await loadDeployConfig(options.cwd)
  const { target, context, title, deploy } = await operated(config, options.preview)
  const { status, ...previews } = await withTask(
    "deploy status",
    `Asking ${target.location}`,
    async (task) => {
      const status = await target.status(context)
      if (!config.previews || options.preview !== undefined) return { status, previews: [] }

      task.step(`Asking ${config.previews.target.location}`)
      return { status, ...(await runningPreviews(config.previews.target, context)) }
    }
  )
  if (options.json) return writeJson({ ...status, ...previews })

  await renderStatic(
    deployStatusView({ name: title, location: target.location, status, ...previews, deploy })
  )
}

/** The previews that run, or why nobody could say: production's status stands without them. */
async function runningPreviews(
  target: DeployTarget,
  context: DeployOperationContext
): Promise<{ readonly previews: readonly DeployPreviewStatus[]; readonly previewsError?: string }> {
  try {
    return { previews: (await target.previews?.(context)) ?? [] }
  } catch (error) {
    return { previews: [], previewsError: plainMessage(error) }
  }
}

export async function runDeployLogs(options: {
  readonly service?: string
  readonly follow?: boolean
  readonly tail?: string
  readonly preview?: string
  readonly cwd?: string
}) {
  const tail = options.tail === undefined ? 100 : Number(options.tail)
  if (!Number.isInteger(tail) || tail < 1) {
    throw new SixbCliError("[SixbDeploy] --tail must be a positive number of lines.")
  }
  const { config } = await loadDeployConfig(options.cwd)
  const { target, context } = await operated(config, options.preview)
  await target.logs(
    {
      ...(options.service ? { service: options.service } : {}),
      tail,
      follow: options.follow === true,
      write: (line) => console.log(line),
    },
    context
  )
}

export async function runDeployControl(options: {
  readonly action: DeployControlAction
  readonly service?: string
  readonly preview?: string
  readonly cwd?: string
}) {
  const { config } = await loadDeployConfig(options.cwd)
  const { target, context, title } = await operated(config, options.preview)
  await target.control(options.action, options.service, context)
  await renderStatic(
    deployStatusView({
      name: title,
      location: target.location,
      status: await target.status(context),
    })
  )
}
