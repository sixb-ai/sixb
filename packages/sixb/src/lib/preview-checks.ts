import type { DeployCheck, DeployCheckContext, DeployConfig } from "@sixb/core/deploy"
import { withTask } from "../ui"
import type { DeployReleaseOptions } from "./deploy-release"
import { locationOf } from "./deploy-ship"
import { buildPreviewRelease, previewOf, previewsOf } from "./preview-release"

/**
 * What stands between the project and its previews: checked as one already deployed, so a full
 * server passes, or as one of a branch named `preview`.
 */
export function checkPreviews(
  config: DeployConfig,
  project: DeployReleaseOptions,
  context: DeployCheckContext
): Promise<readonly DeployCheck[]> {
  const { target } = previewsOf(config)

  return withTask("deploy check", `Checking ${locationOf(target)}`, async () => {
    const [deployed] = (await target.previews?.({ name: config.name }).catch(() => [])) ?? []
    const preview = deployed
      ? { branch: deployed.branch, namespace: deployed.namespace }
      : previewOf("preview")

    const release = buildPreviewRelease(config, { ...project, preview })
    return target.check(release, { ...context, preview })
  })
}
