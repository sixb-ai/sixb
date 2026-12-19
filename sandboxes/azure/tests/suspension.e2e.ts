import { afterEach, beforeAll, expect, spyOn, test } from "bun:test"
import { DefaultAzureCredential } from "@azure/identity"
import { AzureSandboxFactory, type AzureSandboxFactoryOptions } from "../src"
import { API_VERSION, createAzureSandboxClient, TOKEN_SCOPE } from "../src/azure-client"
import { buildGuestArtifact } from "./guest-build"

// Opt-in: an existing disposable group and data-plane RBAC are required. Stopping the sandbox
// through Azure takes the same memory snapshot as its five-minute idle suspension, so the test
// need not wait for one.
const enabled = process.env.SIXB_AZURE_E2E === "1"
beforeAll(async () => {
  if (enabled) await buildGuestArtifact()
}, 20_000)

let warn: ReturnType<typeof spyOn<Console, "warn">> | undefined
afterEach(() => warn?.mockRestore())

function factoryOptions(): AzureSandboxFactoryOptions {
  const imageId = process.env.AZURE_SANDBOX_IMAGE_ID
  return {
    subscriptionId: process.env.AZURE_SUBSCRIPTION_ID!,
    resourceGroup: process.env.AZURE_RESOURCE_GROUP!,
    sandboxGroup: process.env.AZURE_SANDBOX_GROUP!,
    region: process.env.AZURE_SANDBOX_REGION ?? "westus3",
    image: imageId ? { type: "disk", id: imageId } : { type: "public", name: "node-22" },
    pollIntervalMs: 200,
  }
}

test.skipIf(!enabled)(
  "a sandbox Azure stopped resumes on its next command with its files and processes",
  async () => {
    const options = factoryOptions()
    const client = createAzureSandboxClient(options)
    const sandbox = await new AzureSandboxFactory(options).create()
    console.log(`[AzureE2E] Created ${sandbox.id}`)
    try {
      // Azure drops lifecycle fields it does not know without an error: read back what it kept.
      expect(await lifecycleOf(options, sandbox.id)).toEqual({
        autoSuspendPolicy: { enabled: true, interval: 300, mode: "Memory" },
        autoDeletePolicy: { enabled: true, deleteIntervalInSeconds: 86_400 },
      })
      await sandbox.writeFiles([{ path: "kept.txt", contents: "kept\n" }])
      const before = await uptime(sandbox.runCommand.bind(sandbox))

      await client.stop(sandbox.id)
      while ((await client.get(sandbox.id)).state !== "Stopped") await Bun.sleep(200)
      warn = spyOn(console, "warn")

      // The supervisor lives in /run, a tmpfs: a command that runs proves memory was kept.
      const result = await sandbox.runCommand("cat", ["kept.txt"])
      expect(result).toMatchObject({ exitCode: 0, stdout: "kept\n" })
      expect(sandbox.status).toBe("running")
      expect(await uptime(sandbox.runCommand.bind(sandbox))).toBeGreaterThanOrEqual(before)
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringContaining(`resumed it in`),
      ])
    } finally {
      await sandbox.destroy()
    }
  },
  180_000
)

/** Seconds since boot: a resumed snapshot goes on counting, a rebooted guest starts again. */
async function uptime(run: (command: string, args: string[]) => Promise<{ stdout: string }>) {
  return Number.parseFloat((await run("cat", ["/proc/uptime"])).stdout)
}

async function lifecycleOf(options: AzureSandboxFactoryOptions, id: string): Promise<unknown> {
  const token = await new DefaultAzureCredential().getToken(TOKEN_SCOPE)
  const url = `https://management.${options.region}.azuredevcompute.io/subscriptions/${options.subscriptionId}/resourceGroups/${options.resourceGroup}/sandboxGroups/${options.sandboxGroup}/sandboxes/${id}?api-version=${API_VERSION}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token?.token}` } })
  expect(response.status).toBe(200)
  return ((await response.json()) as { lifecycle?: unknown }).lifecycle
}
