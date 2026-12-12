import { join } from "node:path"
import { DEPLOY_CONFIG_FILE, loadDeployConfig } from "../lib/deploy-config"
import { deployPublicOrigins } from "../lib/deploy-release"
import { DESKTOP_RUNNER_ENTRY, loadDesktop } from "../lib/desktop"
import { SixbCliError } from "../lib/errors"
import { configuredOrigin } from "../lib/public-origin"
import { keyValueResultView, renderStatic } from "../ui"

export interface DesktopBuildOptions {
  readonly publicOrigin?: string
}

/** Packages the deployed app as a desktop app for this machine. */
export async function runDesktopBuild(options: DesktopBuildOptions = {}): Promise<void> {
  const projectRoot = process.cwd()
  const desktop = await loadDesktop(projectRoot)
  const origin = await deployedOrigin(projectRoot, options)
  const built = await desktop.buildDesktopApp({
    projectRoot,
    appUrl: origin,
    apiOrigin: origin,
    runnerEntry: DESKTOP_RUNNER_ENTRY,
  })

  await renderStatic(
    keyValueResultView({
      title: "Built the desktop app",
      items: [
        { label: "Opens", value: origin },
        { label: "Output", value: built.path },
      ],
      message: built.signed
        ? undefined
        : "Unsigned: people who download it are warned before it opens. See @sixb/desktop's README to sign it.",
    })
  )
}

/**
 * Where the desktop app connects, found the way the production roles find their public origin:
 * flag, then `SIXB_PUBLIC_ORIGIN`, then the deployment.
 */
export async function deployedOrigin(
  projectRoot: string,
  options: DesktopBuildOptions
): Promise<string> {
  const explicit = configuredOrigin(options.publicOrigin, "SIXB_PUBLIC_ORIGIN", "public origin")
  if (explicit) return explicit

  const deployed = (await Bun.file(join(projectRoot, DEPLOY_CONFIG_FILE)).exists())
    ? deployPublicOrigins((await loadDeployConfig(projectRoot)).config)
    : {}

  if (!deployed.web) {
    throw new SixbCliError("[SixbCLI] The desktop app needs to know where the app is deployed.", {
      remediation: `Describe the deployment in ${DEPLOY_CONFIG_FILE}, or set SIXB_PUBLIC_ORIGIN.`,
    })
  }
  return deployed.web
}
