/// <reference path="./sh.d.ts" />
import { randomUUID } from "node:crypto"
import type {
  DeployContext,
  DeployControlAction,
  DeployDesktopRelease,
  DeployLogsOptions,
  DeployPreviewContext,
  DeployPreviewStatus,
  DeployRecord,
  DeployRelease,
  DeployReleasePreview,
  DeployScript,
  DeploySource,
  DeployStatus,
} from "@sixb/core/deploy"
import bootstrap from "./bootstrap.sh" with { type: "text" }
import destroy from "./destroy.sh" with { type: "text" }
import { deploymentFolder, deploymentName, type DeploymentRef } from "./layout"
import { deriveReleaseId, parseEvent, type ReleasePlan, releaseStepLabels } from "./plan"
import { previewLimits } from "./render"
import { stripTerminalControl } from "./server/logs"
import { shellQuote } from "./shell"
import { RemoteScriptError, type RemoteShell } from "./transport"

const NOT_DEPLOYED = "__SIXB_NOT_DEPLOYED__"

/**
 * Uploads the source and the plan, starts the release on the server detached from this
 * connection, and follows its log until it ends. A dropped connection leaves the deploy running.
 */
export async function deployRelease(
  shell: RemoteShell,
  release: DeployRelease,
  source: DeploySource,
  context: DeployContext
): Promise<void> {
  const record: DeployRecord = {
    ...(release.preview ? { branch: release.preview.branch } : {}),
    commit: source.commit,
    ref: source.ref,
    deployedAt: new Date().toISOString(),
    deployedBy: context.deployedBy,
  }
  const releaseId = deriveReleaseId(record)
  const folder = deploymentFolder(release)
  const [home, incoming] = await capture(
    shell,
    [
      `root="$HOME"/${shellQuote(folder)}`,
      // Previews share the lock of the deployment's own folder.
      `mkdir -p "$root/deploy/incoming" "$root/deploy/runs" "$HOME"/${shellQuote(release.name)}/deploy`,
      // Run logs hold all the build and migration output: for the deploy account alone.
      'chmod 700 "$root/deploy/runs"',
      `incoming="$(mktemp -d "$root/deploy/incoming/${releaseId}.XXXXXX")"`,
      // `mktemp` makes it 0700, and tar passes the mode of the upload's `.` on to the release.
      'chmod 755 "$incoming"',
      `printf '%s\n%s\n' "$HOME" "$incoming"`,
    ].join("\n")
  )
  if (!home || !incoming)
    throw new Error("[SshTarget] The server did not report its home directory.")

  const labels = releaseStepLabels(release)
  context.report({ type: "steps", labels })
  context.report({ type: "step", index: 0, status: "running" })
  for (const archive of source.archives) {
    const directory = archive.path === "." ? incoming : `${incoming}/${archive.path}`
    await unpack(shell, directory, archive.open())
  }
  const runs = `${home}/${folder}/deploy/runs`
  const plan: ReleasePlan = {
    version: 1,
    release,
    record,
    releaseId,
    projectPath: source.projectPath,
  }
  const files = { plan: `${runs}/${releaseId}.json`, script: `${runs}/${releaseId}.sh` }
  await upload(shell, files.plan, JSON.stringify(plan))
  await upload(shell, files.script, bootstrap)
  context.report({ type: "step", index: 0, status: "done" })

  const log = `${runs}/${releaseId}.log`
  const args = [
    release.name,
    folder,
    releaseId,
    source.projectPath,
    release.bunVersion,
    incoming,
    files.plan,
  ]
  const command = ["bash", files.script, ...args].map(shellQuote).join(" ")
  const [pid] = await capture(
    shell,
    `setsid nohup ${release.preview ? `${capped(release.preview)} ` : ""}${command} > ${shellQuote(log)} 2>&1 < /dev/null & echo $!`
  )
  await follow(shell, { pid: pid ?? "", log, labels, context })
}

/**
 * Runs a preview's deploy within the limits its slots have: installing and building a branch would
 * otherwise take what production needs. `systemd-run` becomes the command, so its pid stays.
 */
function capped(preview: DeployReleasePreview): string {
  const limits = previewLimits(preview).map((limit) => `--property=${limit}`)
  return [
    // `systemd-run` finds the account's systemd through this; SSH sessions usually set it.
    "env XDG_RUNTIME_DIR=/run/user/$(id -u)",
    "systemd-run --user --scope --quiet --collect",
    // Past its memory, a build is killed alone, and the deploy undoes what it did. From 253 on,
    // systemd stops the whole deploy unless told not to; before, it doesn't know the setting.
    "$(systemctl --version | awk 'NR == 1 && $2 >= 253 { print \"--property=OOMPolicy=continue\" }')",
    ...limits.map(shellQuote),
  ].join(" ")
}

/** Reads the release's log as it grows, until the release ends, and reports its progress. */
async function follow(
  shell: RemoteShell,
  input: {
    readonly pid: string
    readonly log: string
    readonly labels: readonly string[]
    readonly context: DeployContext
  }
): Promise<void> {
  const { context, labels } = input
  let exit: number | null = null
  let failure: string | null = null
  try {
    await shell.run(
      `tail -n +1 -F --pid=${shellQuote(input.pid)} ${shellQuote(input.log)} 2> /dev/null`,
      {
        onLine: (line, stream) => {
          if (stream !== "stdout") return
          const event = parseEvent(line)
          if (event && "exit" in event) {
            exit = event.exit
          } else if (event) {
            const index = labels.indexOf(event.step)
            if (index === -1) context.report({ type: "output", line: event.step })
            else context.report({ type: "step", index, status: event.status })
          } else {
            const output = stripTerminalControl(line)
            if (output.startsWith("[SshTarget] ")) failure = output
            if (output.trim()) context.report({ type: "output", line: output })
          }
        },
      }
    )
  } catch (error) {
    throw new Error(
      `[SshTarget] Lost the connection while following the deploy, which carries on on the server. \`sixb deploy status\` shows the release once it ends; its log is ${input.log}.`,
      { cause: error }
    )
  }
  if (exit === 0) return
  // The step's output already reached `report`; the error repeats only its conclusion.
  throw new Error(failure ?? `[SshTarget] The deploy ended with code ${exit ?? "unknown"}.`)
}

/**
 * Uploads one system's desktop release beside the one served, then serves it instead. It holds no
 * deploy lock: a deploy leaves `desktop/` alone, and the app reads it on every request.
 */
export async function publishDesktopRelease(
  shell: RemoteShell,
  name: string,
  release: DeployDesktopRelease
): Promise<void> {
  const { platform } = release
  const desktop = `desktop="$HOME"/${shellQuote(`${name}/desktop`)}`
  const [incoming] = await capture(
    shell,
    [
      desktop,
      'mkdir -p "$desktop"',
      `incoming="$(mktemp -d "$desktop/.${platform}.XXXXXX")"`,
      "printf '%s\\n' \"$incoming\"",
    ].join("\n")
  )
  if (!incoming) throw new Error("[SshTarget] The server did not report where to upload to.")

  // macOS's tar otherwise adds a `._` file of metadata beside each file it archives.
  const tar = Bun.spawn(["tar", "--no-xattrs", "-c", "-f", "-", "-C", release.dir, "."], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  const [, exitCode, errors] = await Promise.all([
    unpack(shell, incoming, tar.stdout).catch((error) => {
      // Nothing reads what it writes any more.
      tar.kill()
      throw error
    }),
    tar.exited,
    new Response(tar.stderr).text(),
  ])
  if (exitCode !== 0) {
    throw new Error(`[SshTarget] Could not archive ${release.dir}: ${errors.trim()}`)
  }

  // Between the two renames nothing is served for that system, for an instant; a download already
  // under way keeps reading the file it opened. The release served goes back if the new one can't
  // take its place.
  await shell.run(
    [
      "set -e",
      // A dropped connection must not end it between the two renames.
      "trap '' HUP INT TERM",
      desktop,
      `incoming=${shellQuote(incoming)}`,
      `served="$desktop"/${shellQuote(platform)}`,
      `previous="$desktop"/${shellQuote(`.${platform}.previous`)}`,
      // Left by a publish that ended there, such as with the server's power: the last good release.
      'if [ ! -e "$served" ] && [ -e "$previous" ]; then mv "$previous" "$served"; fi',
      'rm -rf "$previous"',
      'chmod 755 "$incoming"',
      'if [ -e "$served" ]; then mv "$served" "$previous"; fi',
      'if ! mv "$incoming" "$served"; then',
      '  if [ -e "$previous" ]; then mv "$previous" "$served"; fi',
      "  exit 1",
      "fi",
      'rm -rf "$previous"',
      // Uploads that never finished, such as one cut off by a lost connection.
      `find "$desktop" -mindepth 1 -maxdepth 1 -name ${shellQuote(`.${platform}.*`)} -mmin +60 -exec rm -rf {} + 2> /dev/null || true`,
    ].join("\n")
  )
}

/** Unpacks a tar archive into a directory on the server, made if it doesn't exist. */
async function unpack(
  shell: RemoteShell,
  directory: string,
  archive: ReadableStream<Uint8Array>
): Promise<void> {
  await shell.run(`mkdir -p ${shellQuote(directory)} && tar -x -f - -C ${shellQuote(directory)}`, {
    stdin: archive,
  })
}

async function upload(shell: RemoteShell, path: string, content: string): Promise<void> {
  await shell.run(`umask 077 && cat > ${shellQuote(path)}`, {
    stdin: new Blob([content]).stream(),
  })
}

export async function readStatus(
  shell: RemoteShell,
  deployment: DeploymentRef
): Promise<DeployStatus> {
  const lines = await capture(
    shell,
    ctlScript(deployment, ["status", "--json"], { allowMissing: true })
  )
  const report = lines.find((line) => line.startsWith("{"))
  if (lines.includes(NOT_DEPLOYED) || !report) {
    return { release: null, running: false, processes: [] }
  }
  return JSON.parse(report) as DeployStatus
}

export async function streamLogs(
  shell: RemoteShell,
  deployment: DeploymentRef,
  options: DeployLogsOptions & { readonly terminal?: boolean }
): Promise<void> {
  const args = [
    "logs",
    ...(options.service ? [options.service] : []),
    "--tail",
    String(options.tail),
    ...(options.follow ? ["--follow"] : []),
  ]
  await shell.run(ctlScript(deployment, args), {
    ...(options.terminal ? { terminal: true } : { onLine: (line: string) => options.write(line) }),
  })
}

export async function controlServices(
  shell: RemoteShell,
  deployment: DeploymentRef,
  action: DeployControlAction,
  service: string | undefined
): Promise<void> {
  await shell.run(ctlScript(deployment, [action, ...(service ? [service] : [])]))
}

/** Takes a preview off the server. A dropped connection may cut it short: running it again ends it. */
export async function destroyPreview(
  shell: RemoteShell,
  context: DeployPreviewContext
): Promise<void> {
  const args = [context.name, context.preview.namespace].map(shellQuote).join(" ")
  await shell.run(`bash -s ${args}`, { stdin: new Blob([destroy]).stream() })
}

/** The previews that run a release in the account, by their release records. */
export async function readPreviews(
  shell: RemoteShell,
  name: string
): Promise<readonly DeployPreviewStatus[]> {
  const lines = await capture(
    shell,
    [
      `for folder in "$HOME"/${shellQuote(name)}/previews/*; do`,
      '  record="$folder/deploy/release.json"',
      '  [ -e "$record" ] || continue',
      `  printf '%s\t%s\n' "$(basename "$folder")" "$(cat "$record")"`,
      "done",
    ].join("\n")
  )
  return lines.flatMap((line) => {
    const [namespace, record] = line.split("\t")
    if (!namespace || !record) return []

    const release = JSON.parse(record) as DeployRecord
    return [{ namespace, branch: release.branch ?? namespace, release }]
  })
}

/**
 * Uploads the script, then runs it through `ctl run` in a terminal on the server: Ctrl-C reaches
 * the script there, and so does a dropped connection, as a hangup. Holding the deploy lock shared
 * for the whole run keeps a deploy from replacing the code it imports or migrating its storage;
 * runs share it with each other. Resolves with the script's exit code.
 */
export async function runDeployScript(
  shell: RemoteShell,
  name: string,
  script: DeployScript
): Promise<number> {
  const root = `"$HOME"/${shellQuote(name)}`
  const staged = `${root}/deploy/runs/${randomUUID()}`
  await shell.run(
    [
      `if [ ! -x ${root}/deploy/ctl ]; then`,
      `  echo "Nothing named ${name} is deployed on this server yet." >&2; exit 1`,
      "fi",
      "umask 077",
      `mkdir -p ${root}/deploy/runs`,
      // An upload whose run never started is left behind; a day later it goes.
      `find ${root}/deploy/runs -type f -mmin +1440 -delete 2> /dev/null || true`,
      `cat > ${staged}`,
    ].join("\n"),
    { stdin: new Blob([Uint8Array.from(script.source)]).stream() }
  )

  const run = [
    `cd ${root}`,
    `exec 9> ${root}/deploy/lock`,
    "if ! flock -s -n 9; then",
    `  echo "Waiting for a deploy of ${name} to finish…" >&2`,
    "fi",
    "if ! flock -s -w 600 9; then",
    `  echo "A deploy of ${name} has held its lock for 10 minutes." >&2`,
    `  rm -f ${staged}`,
    "  exit 1",
    "fi",
    `exec ${root}/deploy/ctl run ${staged} ${[script.path, ...script.args].map(shellQuote).join(" ")}`,
  ].join("\n")
  try {
    await shell.run(run, { terminal: true })
    return 0
  } catch (error) {
    // 255 is OpenSSH's own failure; any other code is the script's.
    if (error instanceof RemoteScriptError && error.exitCode !== 255) return error.exitCode
    throw error
  }
}

/** Runs the deployment's `ctl` with arguments; fails plainly when nothing is deployed yet. */
function ctlScript(
  deployment: DeploymentRef,
  args: readonly string[],
  options: { readonly allowMissing?: boolean } = {}
): string {
  return [
    `ctl="$HOME"/${shellQuote(deploymentFolder(deployment))}/deploy/ctl`,
    'if [ ! -x "$ctl" ]; then',
    options.allowMissing
      ? `  echo ${NOT_DEPLOYED}; exit 0`
      : `  echo "Nothing named ${deploymentName(deployment)} is deployed on this server yet." >&2; exit 1`,
    "fi",
    `exec "$ctl" ${args.map(shellQuote).join(" ")}`,
  ].join("\n")
}

async function capture(shell: RemoteShell, script: string): Promise<string[]> {
  const lines: string[] = []
  await shell.run(script, {
    onLine: (line, stream) => {
      if (stream === "stdout") lines.push(line)
    },
  })
  return lines
}
