import type {
  DeployCheck,
  DeployEvent,
  DeployPreview,
  DeployRelease,
  DeployTarget,
} from "@sixb/core/deploy"
import { deployStepLine, renderCliError } from "../ui"
import { ENV_KEPT_MESSAGE } from "../ui/env-screens"
import { deployer, type PackedSource } from "./deploy-source"

export interface ShipInput {
  readonly target: DeployTarget
  readonly release: DeployRelease
  readonly source: PackedSource
  /** The deployment's `name`. */
  readonly name: string
  readonly preview?: DeployPreview
  readonly cwd: string
}

/**
 * Has the target run the release, its steps on this terminal as they go. A step that fails is named
 * and ends the command. Resolves with whether the target kept the `.env` it had.
 */
export async function shipRelease(input: ShipInput): Promise<{ readonly keptEnv: boolean }> {
  const { target, release, source, name, preview, cwd } = input
  const progress = createProgress(release, source)
  try {
    await target.deploy(release, source, {
      name,
      ...(preview ? { preview } : {}),
      deployedBy: await deployer(cwd),
      report: progress.report,
    })
  } catch (error) {
    const failed = progress.state.labels[progress.state.current ?? -1]
    await renderCliError(error, {
      title: failed ? `Deploy failed at "${failed}"` : "Deploy failed",
    })
    process.exit(1)
  }
  return { keptEnv: progress.state.keptEnv }
}

export function blocksDeploy(check: DeployCheck): boolean {
  return check.status === "fail"
}

export function locationOf({ kind, location }: Pick<DeployTarget, "kind" | "location">): string {
  return `${kind} ${location}`
}

/** What a release is, in words: the deployment's name, or the branch a preview runs. */
export function releaseName({ name, preview }: Pick<DeployRelease, "name" | "preview">): string {
  return preview ? `the preview of ${preview.branch}` : name
}

/** Follows the target's progress: one line per step and output line, so a log reads top to bottom. */
function createProgress(
  release: DeployRelease,
  source: { readonly commit: string; readonly dirty: boolean }
) {
  const state = {
    labels: [] as string[],
    current: null as number | null,
    /** The pull left `.env` as it was. */
    keptEnv: false,
  }
  const started = new Map<number, number>()
  const seconds = (index: number) =>
    ((Date.now() - (started.get(index) ?? Date.now())) / 1000).toFixed(1)

  console.log(
    `Deploying ${releaseName(release)} ${source.commit.slice(0, 12)} to ${locationOf(release.target)}`
  )
  if (source.dirty) console.log("Uncommitted changes are not deployed.")

  return {
    state,
    report(event: DeployEvent) {
      if (event.type === "steps") state.labels = [...event.labels]
      if (event.type === "step" && event.status === "running") {
        state.current = event.index
        started.set(event.index, Date.now())
        console.log(`▸ ${state.labels[event.index]}`)
      }
      if (event.type === "step" && event.status === "done") {
        console.log(deployStepLine(state.labels[event.index] ?? "", seconds(event.index)))
      }
      if (event.type === "output") {
        if (event.line.includes(ENV_KEPT_MESSAGE)) state.keptEnv = true
        console.log(`  ${event.line}`)
      }
    },
  }
}
