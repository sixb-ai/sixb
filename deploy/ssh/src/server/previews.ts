import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { DeployReleasePreview } from "@sixb/core/deploy"
import type { DeploymentLayout, DeploySlot, SlotPorts } from "../layout"
import { isMissing, writeFileAtomically } from "./state"

// What the previews of one account share: its room and its loopback ports. A deploy holds the lock
// they share, so nothing changes under these.

/** The first port previews listen on; each takes the next two free ones, one per slot. */
const FIRST_PREVIEW_PORT = 3100
const LAST_PREVIEW_PORT = 3999

/** Refuses a new preview past `max`: each takes its share of the machine and of the database. */
export async function assertRoomForPreview(
  layout: Pick<DeploymentLayout, "previewsDir">,
  preview: DeployReleasePreview
): Promise<void> {
  const others = (await deployedPreviews(layout)).filter((name) => name !== preview.namespace)
  if (others.length < preview.max) return

  throw new Error(
    `[SshTarget] ${others.length} previews already run here, and previews.max is ${preview.max}: ` +
      `${others.join(", ")}. Take one off with \`sixb deploy --destroy-preview <branch>\`, or raise ` +
      "previews.max."
  )
}

/**
 * The ports a preview's slots listen on, kept from one deploy to the next. The slot this deploy
 * starts takes another when its own is no longer free: nothing held it since it last ran, and
 * another account's previews, which don't read what this one claimed, may have it by now.
 */
export async function claimPreviewPorts(
  layout: Pick<DeploymentLayout, "previewsDir" | "portsFile">,
  starting: DeploySlot,
  isPortFree: (port: number) => Promise<boolean>
): Promise<SlotPorts> {
  const own = await readPorts(layout.portsFile)
  if (own && (await isPortFree(own[starting].web))) return own

  const taken = new Set<number>()
  for (const namespace of await list(layout.previewsDir)) {
    const ports = await readPorts(join(layout.previewsDir, namespace, "deploy", "ports.json"))
    if (ports) taken.add(ports.blue.web).add(ports.green.web)
  }

  const claim = async (): Promise<{ readonly web: number }> => {
    for (let port = FIRST_PREVIEW_PORT; port <= LAST_PREVIEW_PORT; port += 1) {
      if (taken.has(port) || !(await isPortFree(port))) continue

      taken.add(port)
      return { web: port }
    }
    throw new Error(
      `[SshTarget] No free port for the preview between ${FIRST_PREVIEW_PORT} and ${LAST_PREVIEW_PORT}.`
    )
  }

  const claimed: SlotPorts = own
    ? { ...own, [starting]: await claim() }
    : { blue: await claim(), green: await claim() }
  await writeFileAtomically(layout.portsFile, `${JSON.stringify(claimed)}\n`)
  return claimed
}

/** The namespaces of the previews that run a release. */
async function deployedPreviews(layout: Pick<DeploymentLayout, "previewsDir">): Promise<string[]> {
  const deployed: string[] = []
  for (const namespace of await list(layout.previewsDir)) {
    const release = await read(join(layout.previewsDir, namespace, "deploy", "release.json"))
    if (release !== null) deployed.push(namespace)
  }
  return deployed
}

async function readPorts(path: string): Promise<SlotPorts | null> {
  const text = await read(path)
  return text === null ? null : (JSON.parse(text) as SlotPorts)
}

async function list(directory: string): Promise<string[]> {
  return readdir(directory).then(
    (names) => names.sort(),
    (error: unknown) => {
      if (isMissing(error)) return []
      throw error
    }
  )
}

async function read(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch((error: unknown) => {
    if (isMissing(error)) return null
    throw error
  })
}
