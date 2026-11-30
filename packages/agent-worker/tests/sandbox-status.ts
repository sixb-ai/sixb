/** The command the agent runtime's check runs in a sandbox. */
export const STATUS_SCRIPT = "sixb status --json"

/** What `sixb status --json` prints in a healthy sandbox connected to `projectId`. */
export function sandboxStatus(projectId: string): string {
  return JSON.stringify({
    ok: true,
    connected: true,
    apiUrl: "http://localhost",
    cli: { version: "1" },
    runtime: { name: "node", version: "22.0.0" },
    project: { id: projectId },
  })
}
