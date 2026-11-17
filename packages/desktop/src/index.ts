import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type DesktopAppOptions, desktopDir, writeDesktopApp, writeRunner } from "./generate"
import { bundleIdentifier } from "./identity"
import {
  type AppleSigning,
  appleSigning,
  makeDiskImage,
  notarize,
  RUNNER_ENTITLEMENTS,
  signFile,
} from "./mac"
import {
  INSTALLER,
  MAC_FEED,
  macUpdateArchive,
  type ReleasePlatform,
  renderMacFeed,
} from "./release"
import { run } from "./run"

export type { DesktopAppOptions } from "./generate"
export type { ReleasePlatform } from "./release"

export interface DesktopWindow {
  /** Resolves with Electron's exit code once the user quits it. */
  readonly exited: Promise<number>
  close(): void
}

export interface DesktopBuildOptions extends DesktopAppOptions {
  /** Fail before building unless the build can be signed, as `sixb desktop release` asks. */
  readonly requireSignature?: boolean
}

export interface DesktopBuild {
  /** What people download: the disk image on macOS, the app's folder elsewhere. */
  readonly path: string
  /** Whether it was signed, and on macOS notarized, so that it opens without a warning. */
  readonly signed: boolean
  /** What `sixb desktop release` publishes. Null on the systems releases aren't made for yet. */
  readonly release: DesktopReleaseFiles | null
}

/** One system's release: files the deployment serves as they are, at `/__sixb/desktop/<platform>/`. */
export interface DesktopReleaseFiles {
  readonly platform: ReleasePlatform
  readonly version: string
  readonly dir: string
}

const packageRequire = createRequire(import.meta.url)
// From the package's `src`, like the shell: see `SHELL_SOURCE_DIR`.
const PACKAGER_SCRIPT = fileURLToPath(new URL("../src/packager.mjs", import.meta.url))

/** Opens the app in a desktop window. `sixb dev --desktop` calls this. */
export async function openDesktopApp(options: DesktopAppOptions): Promise<DesktopWindow> {
  const app = await writeDesktopApp(options)
  // The window is still worth opening without it, for a project not using the agent: conversations
  // run in the cloud. A build, which people get, fails instead.
  await writeRunner(options).catch((error: unknown) => {
    console.error("[SixbDesktop] Conversations will run in the cloud.", error)
  })
  // Chromium writes plenty to stderr when all is well, so it goes to a file, named if the window
  // quits on its own with an error.
  const log = join(dirname(app.dir), "electron.log")
  const electron = Bun.spawn([electronBinary(), app.dir], {
    stdio: ["ignore", "ignore", Bun.file(log)],
  })
  let closing = false
  const exited = electron.exited.then((code) => {
    if (code !== 0 && !closing) {
      console.error(`[SixbDesktop] The desktop window quit with exit code ${code}. See ${log}.`)
    }
    return code
  })
  return {
    exited,
    close: () => {
      closing = true
      electron.kill()
    },
  }
}

/**
 * Packages the app for this machine's system, and on macOS writes the release: a universal app in a
 * disk image, the archive it updates itself from, and the feed that names it. Signed and notarized
 * when the Apple variables are set. `sixb desktop build` and `sixb desktop release` call this.
 */
export async function buildDesktopApp(options: DesktopBuildOptions): Promise<DesktopBuild> {
  const mac = process.platform === "darwin"
  if (options.requireSignature && !mac) {
    throw new Error("[SixbDesktop] Desktop releases are made on macOS for now.")
  }
  const signing = mac ? await appleSigning() : null
  if (options.requireSignature && !signing) {
    throw new Error(
      "[SixbDesktop] Releasing for macOS needs Apple signing credentials. Set APPLE_API_KEY, " +
        "APPLE_API_KEY_ID and APPLE_API_ISSUER, and APPLE_CERTIFICATE unless the Developer ID " +
        "certificate is in your keychain."
    )
  }
  try {
    return await packageForThisSystem(options, signing)
  } finally {
    await signing?.dispose()
  }
}

async function packageForThisSystem(
  options: DesktopAppOptions,
  signing: AppleSigning | null
): Promise<DesktopBuild> {
  const mac = process.platform === "darwin"
  const app = await writeDesktopApp(options, { updates: signing !== null })
  const runner = await writeRunner(options, { universal: mac })
  const out = desktopDir(options.projectRoot, "dist")
  await rm(out, { recursive: true, force: true })

  const packaged = await packageApp({
    dir: app.dir,
    name: app.name,
    out,
    appBundleId: bundleIdentifier(options.appUrl),
    appVersion: app.version,
    electronVersion: (packageRequire("electron/package.json") as { readonly version: string })
      .version,
    ...(mac
      ? {
          // One download for every Mac, so nobody has to know which chip theirs has.
          arch: "universal",
          // macOS asks before a page first listens, as for dictation, and shows this as the reason.
          extendInfo: {
            NSMicrophoneUsageDescription: `${app.name} uses the microphone when you dictate.`,
            // The updater would otherwise install any version the deployment serves but this one.
            ElectronSquirrelPreventDowngrades: true,
          },
        }
      : {}),
    ...(mac && app.icon ? { icon: await macIcon(app.icon) } : {}),
    // Beside the app's archive, not in it: a program has to be a file of its own to run.
    ...(runner ? { extraResource: [runner] } : {}),
    ...(signing
      ? {
          osxSign: {
            identity: signing.identity,
            ...(signing.keychain ? { keychain: signing.keychain } : {}),
            // A build that people get unsigned would warn them. Better that it fails here.
            continueOnError: false,
          },
          runnerEntitlements: RUNNER_ENTITLEMENTS,
        }
      : {}),
  })
  if (!mac) return { path: packaged, signed: false, release: null }

  const name = (await readdir(packaged)).find((entry) => entry.endsWith(".app"))
  if (!name) throw new Error(`[SixbDesktop] The packaged app is missing from ${packaged}.`)
  const bundle = join(packaged, name)
  // Packaging breaks the ad-hoc signature Electron ships with. macOS calls a downloaded app with a
  // broken signature damaged, and offers no way to open it; signed ad hoc, it can be allowed.
  if (!signing) {
    await run(["codesign", "--force", "--deep", "--sign", "-", bundle], "Could not sign the app.")
  }

  const dir = join(desktopDir(options.projectRoot, "release"), "darwin")
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const dmg = join(dir, INSTALLER.darwin)
  await makeDiskImage(bundle, app.name, dmg)
  if (signing) {
    await signFile(dmg, signing)
    await notarize(dmg, signing)
  }
  // `ditto`, not `zip`: it keeps the bundle's symlinks, and with them its signature.
  await run(
    ["ditto", "-c", "-k", "--keepParent", bundle, join(dir, macUpdateArchive(app.version))],
    "Could not archive the app.",
    { timeoutMs: 600_000 }
  )
  await writeFile(
    join(dir, MAC_FEED),
    renderMacFeed({ appUrl: options.appUrl, version: app.version, publishedAt: new Date() })
  )
  return {
    path: dmg,
    signed: signing !== null,
    release: { platform: "darwin", version: app.version, dir },
  }
}

/**
 * The packager wants `.icns`: every size macOS shows, scaled from the 1024-pixel icon, in one file.
 * `sips` and `iconutil` ship with every Mac. Written beside the app, not in it: everything in the
 * app's directory ships inside the bundle.
 */
async function macIcon(png: string): Promise<string> {
  const desktop = dirname(dirname(png))
  const iconset = join(desktop, "icon.iconset")
  await rm(iconset, { recursive: true, force: true })
  await mkdir(iconset)
  const sizes = [16, 32, 128, 256, 512].flatMap((points) => [
    { name: `icon_${points}x${points}.png`, pixels: points },
    { name: `icon_${points}x${points}@2x.png`, pixels: points * 2 },
  ])
  await Promise.all(
    sizes.map(({ name, pixels }) =>
      run(
        ["sips", "-z", `${pixels}`, `${pixels}`, png, "--out", join(iconset, name)],
        "Could not scale the icon."
      )
    )
  )
  const icns = join(desktop, "icon.icns")
  await run(["iconutil", "-c", "icns", iconset, "-o", icns], "Could not convert the icon.")
  return icns
}

/**
 * Runs `@electron/packager` into `options.out`, which starts empty, and resolves with the one
 * directory it wrote there. Under Electron's own binary, which doubles as the Node the packager was
 * written for: under Bun, the packager fails whenever it verifies a download (its checksum
 * dependency does not load).
 */
async function packageApp(
  options: { readonly out: string } & Record<string, unknown>
): Promise<string> {
  const packager = Bun.spawn(
    [electronBinary(), PACKAGER_SCRIPT, JSON.stringify({ ...options, quiet: true })],
    {
      stdio: ["ignore", "inherit", "inherit"],
      // Without the second, Electron's file system reads the `app.asar` the packager writes as a
      // directory.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ASAR: "1" },
    }
  )
  if ((await packager.exited) !== 0) {
    throw new Error("[SixbDesktop] Packaging failed. See the output above.")
  }
  const [written] = await readdir(options.out)
  if (!written) throw new Error(`[SixbDesktop] The packager wrote nothing to ${options.out}.`)
  return join(options.out, written)
}

// Outside Electron, `require("electron")` is the path of the binary its install script fetched.
function electronBinary(): string {
  try {
    return packageRequire("electron") as string
  } catch {
    const electronDir = dirname(packageRequire.resolve("electron/package.json"))
    throw new Error(
      "[SixbDesktop] Electron's binary is missing: its install script did not run. " +
        `Run \`bun ${join(electronDir, "install.js")}\`, then try again.`
    )
  }
}
