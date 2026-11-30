import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { CliError, normalizeApiUrl, readConfig } from "@sixb/cli"
import { type Connection, connect } from "../lib/connection"
import { forgetFolderAt, readAllowedFolders, setFoldersAllowed } from "../runner/allowed-folders"
import { thisComputer } from "../runner/computer"
import {
  ComputerConnection,
  type ComputerEvent,
  EXIT_SIGNED_OUT,
} from "../runner/computer-connection"
import { stopInTime, stopOnHangUp } from "../runner/local-runner"
import { glyph, tone } from "../ui/theme"

/**
 * `sixb connect [folder...]`: keep this computer available without `sixb` open. Turns sent from
 * elsewhere to conversations in the allowed folders run here until this stops. It stays in the
 * foreground: whatever should keep it running starts it, and sees what it prints.
 */
export async function runConnect(options: {
  readonly folders: readonly string[]
  readonly yes: boolean
  readonly json: boolean
  /** Keep the computer awake while a turn runs; on unless `--no-keep-awake`. */
  readonly keepAwake: boolean
  /** Forget this folder instead of connecting, for every project at the API. */
  readonly forget?: string
  readonly apiUrl?: string
  readonly profile?: string
}): Promise<void> {
  if (options.forget !== undefined) return forget(options.forget, options)

  const connection = await connect(options)
  if ("reason" in connection) {
    throw connection.reason === "unreachable"
      ? refusal(`[SixbCLI] Sixb isn't answering at ${connection.apiUrl}.`)
      : refusal(
          `[SixbCLI] Sign in first: sixb login ${connection.apiUrl || "<api-url>"}.`,
          EXIT_SIGNED_OUT
        )
  }

  await allowFolders(connection, options)

  const report = options.json ? printJson : printLine
  let finish: (code: number) => void = () => {}
  const finished = new Promise<number>((resolve) => {
    finish = resolve
  })
  const computer = new ComputerConnection(
    connection,
    (event) => {
      if (event.type === "signed-out") finish(EXIT_SIGNED_OUT)
      report(event)
    },
    options.keepAwake
  )

  const unhook = stopOnHangUp(
    () => computer,
    (signal) => finish(signal === "SIGHUP" ? 129 : 143)
  )
  // Ctrl+C is how this is meant to stop; a second one doesn't wait for a turn to record its end.
  process.once("SIGINT", () => {
    process.once("SIGINT", () => process.exit(130))
    void stopInTime(computer).finally(() => finish(0))
  })

  if (!options.json) {
    const { name } = await thisComputer()
    say(
      `${tone.blue(glyph.mark)} ${tone.strong(name)} ${tone.faint(`connected to ${connection.project.id}. ctrl+c to stop.`)}`
    )
  }
  await computer.start()

  const code = await finished
  unhook()
  if (code === EXIT_SIGNED_OUT) await stopInTime(computer)
  process.exit(code)
}

/** Takes a folder back for every project at this instance. A list on this computer: no sign-in. */
async function forget(
  named: string,
  options: { readonly json: boolean; readonly apiUrl?: string; readonly profile?: string }
): Promise<void> {
  // In the order every command resolves its instance, but read from the config file, so a session
  // that has ended still forgets. Never a default address, which would forget nothing and say it
  // had.
  const config = await readConfig()
  const profileUrl = (name: string | undefined) =>
    name ? config.profiles[name]?.apiUrl : undefined
  const instance =
    options.apiUrl ??
    (options.profile
      ? profileUrl(options.profile)
      : (process.env.SIXB_API_URL ?? profileUrl(process.env.SIXB_PROFILE ?? config.currentProfile)))
  if (!instance) {
    throw refusal("[SixbCLI] Name the instance with --api-url or --profile, or sign in first.")
  }
  const apiUrl = normalizeApiUrl(instance)
  // A folder already deleted is taken back by the path it had.
  const folder = await realFolder(named).catch(() => resolve(named))
  await forgetFolderAt(apiUrl, folder)
  if (!options.json) say(`Messages from the web no longer run in ${shown(folder)}.`)
}

/**
 * Add what was named to the folders allowed for this project, asking first, or offer this one if
 * there are none.
 */
async function allowFolders(
  connection: Connection,
  options: {
    readonly folders: readonly string[]
    readonly yes: boolean
    readonly json: boolean
  }
): Promise<void> {
  const project = connection.project.id
  const allowed = await readAllowedFolders(connection).catch((error: unknown) => {
    throw refusal(
      `[SixbCLI] Could not read your allowed folders. ${error instanceof Error ? error.message : ""}`
    )
  })
  const named = [...new Set(await Promise.all(options.folders.map(realFolder)))]
  const interactive = process.stdin.isTTY && !options.json
  const newlyNamed = named.filter((folder) => !allowed.includes(folder))

  if (newlyNamed.length > 0 && !options.yes && !interactive) {
    throw refusal(
      `[SixbCLI] ${newlyNamed.join(", ")} isn't allowed for ${project} yet: run sixb connect in a terminal to choose it, or pass --yes.`
    )
  }
  const chosen: string[] = options.yes ? [...newlyNamed] : [...(await askEach(newlyNamed, project))]
  // Nothing named and nothing allowed: this folder is the one to offer, to a person, never by --yes.
  if (named.length === 0 && allowed.length === 0 && interactive) {
    chosen.push(...(await askEach([await realFolder(".")], project)))
  }
  if (chosen.length > 0) await setFoldersAllowed(connection, chosen, true)
  if (allowed.length + chosen.length === 0) {
    throw refusal(
      `[SixbCLI] No folders are allowed for ${project}, so nothing would run here. Choose one: sixb connect <folder>.`
    )
  }
}

async function askEach(folders: readonly string[], project: string): Promise<readonly string[]> {
  if (folders.length === 0) return []
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  const chosen: string[] = []
  try {
    say(
      tone.muted(
        `Messages sent to ${project} from the web and your other devices will run in a folder you allow, on this computer, as you. The agent's commands run there without asking.`
      )
    )
    for (const folder of folders) {
      const answer = await prompt.question(
        `Allow ${tone.strong(shown(folder))} for ${project}? [y/N] `
      )
      if (answer.trim().toLowerCase() === "y") chosen.push(folder)
    }
  } finally {
    prompt.close()
  }
  return chosen
}

/** As the project keeps it, and the local sandbox compares it: its real path. */
async function realFolder(folder: string): Promise<string> {
  const path = resolve(folder)
  const entry = await stat(path).catch(() => null)
  if (!entry?.isDirectory()) throw refusal(`[SixbCLI] ${path} isn't a folder.`)
  return realpath(path)
}

function refusal(message: string, exitCode = 1): CliError {
  return new CliError({ code: "connect", message }, exitCode)
}

/** A folder as a line can show it: under `~`, its middle elided past 72 characters. */
function shown(folder: string): string {
  const home = homedir()
  const path = folder.startsWith(home) ? `~${folder.slice(home.length)}` : folder
  if (path.length <= 72) return path
  const parts = path.split("/")
  const elided = `${parts.slice(0, 2).join("/")}/…/${parts.at(-1) ?? ""}`
  return elided.length <= 72 ? elided : `…/${parts.at(-1) ?? ""}`
}

function say(line: string): void {
  process.stderr.write(`${line}\n`)
}

function printJson(event: ComputerEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

function printLine(event: ComputerEvent): void {
  switch (event.type) {
    case "folders":
      say(
        event.folders.length > 0
          ? `  ${tone.muted("Running messages from the web in")} ${event.folders.map(shown).join(", ")}`
          : tone.warn("  No allowed folders exist now, so nothing runs here.")
      )
      return
    case "turn.started":
      say(`  ${tone.blue(glyph.live)} ${shown(event.folder)}  ${tone.faint(event.threadId)}`)
      return
    case "turn.ended":
      say(
        `  ${event.ran ? tone.ok(glyph.ok) : tone.fail(glyph.fail)} ${shown(event.folder)}  ${tone.faint(event.threadId)}`
      )
      return
    case "session.lost":
      say(`  ${tone.warn(glyph.warn)} ${shown(event.folder)}  ${tone.muted(event.message)}`)
      return
    case "session.back":
      say(`  ${tone.ok(glyph.ok)} ${shown(event.folder)}  ${tone.muted("back online")}`)
      return
    case "signed-out":
      say(tone.fail("  Your sign-in ended. Sign in again with sixb login, then reconnect."))
      return
    case "error":
      say(`  ${tone.fail(glyph.fail)} ${tone.muted(event.message)}`)
  }
}
