import { relative } from "node:path"
import { writeJson } from "@sixb/cli"
import type { DeployConfig, DeployPreview } from "@sixb/core/deploy"
import { openWhenMade, waitingFor, waitingText } from "../lib/branch-copy"
import { loadDeployConfig } from "../lib/deploy-config"
import { blocksDeploy, locationOf, shipRelease } from "../lib/deploy-ship"
import {
  branchRef,
  commitHasProjectFile,
  packSource,
  resolveBunVersion,
  usesChromium,
} from "../lib/deploy-source"
import { ENV_CONFIG_FILE, loadEnvConfig } from "../lib/env-config"
import { plainMessage, SixbCliError } from "../lib/errors"
import { type PreviewOpened, type PreviewsApi, productionPreviews } from "../lib/preview-api"
import {
  assertPreviewsApart,
  buildPreviewRelease,
  previewOf,
  previewOrigin,
  previewsOf,
} from "../lib/preview-release"
import {
  deployChecksView,
  deployCompleteView,
  deployReleaseView,
  previewDestroyedView,
  renderStatic,
  withTask,
} from "../ui"

export interface DeployPreviewOptions {
  /** The git branch. */
  readonly branch: string
  /** Replaces the preview's copy with a new one of production, which loses what was written to it. */
  readonly refresh?: boolean
  readonly ref?: string
  readonly dryRun?: boolean
  readonly json?: boolean
  readonly cwd?: string
}

/**
 * Deploys a branch's preview: production makes its copy, or keeps the one it has, the target runs
 * the branch's code on it, and production then signs people into it.
 */
export async function runDeployPreview(options: DeployPreviewOptions): Promise<void> {
  const cwd = options.cwd ?? process.cwd()
  const { path, config } = await loadDeployConfig(cwd)
  const preview = previewOf(options.branch)
  const { target } = previewsOf(config)
  assertPreviewsApart(config)
  const envSource = (await loadEnvConfig(cwd))?.source

  if (options.dryRun) {
    const release = buildPreviewRelease(config, {
      bunVersion: await resolveBunVersion(cwd),
      envFromSource: Boolean(envSource),
      preview,
    })
    if (options.json) return writeJson(release)
    return renderStatic(deployReleaseView({ release, configPath: relative(cwd, path) || path }))
  }

  const startedAt = Date.now()
  const { source, project, checks } = await withTask("deploy", "Packing source", async (task) => {
    const source = {
      ...(await packSource(cwd, options.ref ?? (await branchRef(cwd, options.branch)))),
      ref: options.ref ?? options.branch,
    }
    const project = {
      bunVersion: await resolveBunVersion(cwd, source),
      // The commit may be from before the project had a source, which can't run the pull.
      envFromSource:
        Boolean(envSource) && (await commitHasProjectFile(cwd, source, ENV_CONFIG_FILE)),
    }

    // Before production copies anything for a preview the target can't run.
    task.step(`Checking ${locationOf(target)}`)
    const checks = await target.check(buildPreviewRelease(config, { ...project, preview }), {
      name: config.name,
      preview,
      projectPath: source.projectPath,
      chromium: await usesChromium(cwd),
      envToken: envSource?.serverNeedsToken !== false,
    })
    return { source, project, checks }
  })
  if (checks.some(blocksDeploy)) {
    await renderStatic(
      deployChecksView({
        name: `The preview of ${preview.branch}`,
        location: locationOf(target),
        checks,
        next: `sixb deploy --preview ${preview.branch}`,
      })
    )
    process.exit(1)
  }

  const production = await productionPreviews()
  if (options.refresh) {
    console.log("Taking the preview down: its copy of production is replaced.")
    await takeDown(config, preview, production)
  }
  const opened = await openCopy(production, config, preview)

  const release = buildPreviewRelease(config, { ...project, preview, opened })
  const { keptEnv } = await shipRelease({
    target,
    release,
    source,
    name: config.name,
    preview,
    cwd,
  })
  await reportDeployed(production, preview, source.commit)

  await renderStatic(
    deployCompleteView({ release, seconds: (Date.now() - startedAt) / 1000, keptEnv })
  )
}

/** Takes a branch's preview off its server, and has production drop its copy. */
export async function runDestroyPreview(options: {
  readonly branch: string
  readonly json?: boolean
  readonly cwd?: string
}): Promise<void> {
  const { config } = await loadDeployConfig(options.cwd)
  const preview = previewOf(options.branch)
  const { target } = previewsOf(config)

  const production = await productionPreviews()
  await withTask("deploy", `Taking the preview off ${target.location}`, () =>
    takeDown(config, preview, production)
  )
  if (options.json) return writeJson({ branch: preview.branch, destroyed: true })
  await renderStatic(previewDestroyedView({ branch: preview.branch, location: locationOf(target) }))
}

/** The processes first: they run on the copy. */
async function takeDown(
  config: DeployConfig,
  preview: DeployPreview,
  production: PreviewsApi
): Promise<void> {
  await previewsOf(config).target.destroy?.({ name: config.name, preview })
  await production.close(preview.branch)
}

/** The preview's copy, once production made it: kept from one deploy to the next. */
async function openCopy(
  production: PreviewsApi,
  config: DeployConfig,
  preview: DeployPreview
): Promise<PreviewOpened> {
  let said = ""
  const say = (line: string) => {
    if (line === said) return
    said = line
    console.log(line)
  }

  const opened = await withTask("deploy", "Asking production for the preview's copy", (task) =>
    openWhenMade({
      ask: (signal) => production.create(preview.branch, signal),
      open: (signal) => production.open(preview.branch, signal),
      signal: new AbortController().signal,
      onProgress: (progress) => {
        // The spinner counts; a log without one says each thing once.
        task.step(waitingText(progress))
        const { doing, hint } = waitingFor(progress)
        say(`${doing}…${hint ? ` ${hint}` : ""}`)
      },
      onUnanswered: () => say("Production didn't answer: asking again…"),
    })
  )

  const expected = previewOrigin(preview, previewsOf(config))
  if (opened.url !== expected) {
    throw new SixbCliError(
      `[SixbDeploy] Production expects this preview at ${opened.url}, not ${expected}.`,
      {
        remediation:
          "Deploy production with this `previews.domain` first, or sign in to the production it is a preview of.",
      }
    )
  }
  return opened
}

async function reportDeployed(
  production: PreviewsApi,
  { branch }: DeployPreview,
  commit: string
): Promise<void> {
  try {
    await production.deployed(branch, commit)
  } catch (error) {
    throw new SixbCliError(
      `[SixbDeploy] The preview of '${branch}' runs, but production signs nobody into it yet: ${plainMessage(error)}`,
      { cause: error, remediation: `Run \`sixb deploy --preview ${branch}\` again.` }
    )
  }
}
