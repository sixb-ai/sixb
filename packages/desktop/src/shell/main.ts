// The desktop shell's main process. `writeDesktopApp` compiles this file into the generated
// Electron app; nothing imports it.
import { existsSync, readFileSync } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import { hostname } from "node:os"
import { isAbsolute, join } from "node:path"
import {
  app,
  autoUpdater,
  BrowserWindow,
  dialog,
  type Event,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  MenuItem,
  type MessageBoxOptions,
  nativeTheme,
  net,
  session,
  shell,
} from "electron"
import { offerToMoveToApplications } from "./applications"
import { COMPUTER_CHANNELS, UPDATE_CHANNELS } from "./bridge"
import { createNavigationState, isWebUrl, nextNavigationStep, type ShellConfig } from "./navigation"
import { DesktopRunner, RUNNER_BINARY, runnerEnvironment, startRunnerProcess } from "./runner"
import { keepUpToDate, ReadyUpdate } from "./updates"
import {
  hasHiddenTitleBar,
  HIDDEN_TITLE_BAR_CSS,
  isApiPage,
  isAppUrl,
  mayNavigate,
  pageWebPreferences,
  WINDOW_BACKGROUND,
} from "./window"

// Chromium's code for a load that was replaced by another one, which is not a failure.
const ERR_ABORTED = -3

// Not `__dirname`: the bundler replaces it with this source file's directory at compile time,
// which is not where the compiled app lives.
const appDir = app.getAppPath()
const config = JSON.parse(readFileSync(join(appDir, "shell.json"), "utf-8")) as ShellConfig
const loadingPage = join(appDir, "index.html")
const icon = existsSync(join(appDir, "icon.png")) ? join(appDir, "icon.png") : undefined
const inset = hasHiddenTitleBar(process.platform)
const state = createNavigationState()

app.setName(config.name)

function createWindow(): void {
  const win = new BrowserWindow({
    title: config.name,
    width: 1280,
    height: 832,
    titleBarStyle: inset ? "hiddenInset" : "default",
    icon,
    // Opens once the loading page has painted, over a background of that page's color.
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors
      ? WINDOW_BACKGROUND.dark
      : WINDOW_BACKGROUND.light,
    webPreferences: pageWebPreferences(join(appDir, "preload.js")),
  })
  const contents = win.webContents
  win.once("ready-to-show", () => win.show())

  // A load that fails or is replaced also rejects; `did-fail-load` below is what answers it.
  const load = (url: string) => void win.loadURL(url).catch(() => {})

  function onNavigation(url: string, event?: Event): void {
    const step = nextNavigationStep(config, state, url)
    if (step?.kind === "load") {
      event?.preventDefault()
      load(step.url)
      return
    }
    if (step?.kind === "open-external") void shell.openExternal(step.url)
    if (event && !mayNavigate(config, url)) {
      event.preventDefault()
      if (isWebUrl(url)) void shell.openExternal(url)
    }
  }

  contents.on("will-navigate", (event, url) => onNavigation(url, event))
  contents.on("will-redirect", (event, url) => onNavigation(url, event))
  contents.on("did-navigate", (_event, url) => onNavigation(url))

  // Links that ask for a new window belong in the user's browser, not in a second shell window.
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) void shell.openExternal(url)
    return { action: "deny" }
  })

  if (inset) {
    contents.on("dom-ready", () => void contents.insertCSS(HIDDEN_TITLE_BAR_CSS))
  }

  // A page with unsaved changes holds the window open, and Electron says nothing: closing, quitting
  // and restarting into an update would seem broken.
  contents.on("will-prevent-unload", (event) => {
    const response = dialog.showMessageBoxSync(win, {
      type: "question",
      message: "Leave without saving your changes?",
      buttons: ["Leave", "Stay"],
      defaultId: 1,
      cancelId: 1,
    })
    // Prevented, the page doesn't get to hold it.
    if (response === 0) event.preventDefault()
    else restartingToUpdate = false
  })

  // The loading page stays on screen until the app's first response replaces it. If the app
  // cannot be reached, it comes back saying so.
  contents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== ERR_ABORTED) {
      void win.loadFile(loadingPage, { hash: "unreachable" })
    }
  })
  void win.loadFile(loadingPage).then(() => load(config.appUrl))
}

/** Beside the app's archive once packaged, and beside the generated app before that. */
const runnerDir = app.isPackaged
  ? join(process.resourcesPath, "runner")
  : join(appDir, "..", "runner")
const runnerProgram = join(runnerDir, RUNNER_BINARY)
let runnerEnv: NodeJS.ProcessEnv = process.env
const runner = existsSync(runnerProgram)
  ? new DesktopRunner({
      start: () =>
        startRunnerProcess(
          // Its data: the window's sign-in is in there, as cookies the agent's commands mustn't read.
          [
            runnerProgram,
            config.apiOrigin,
            `${config.name} on ${hostname()}`,
            app.getPath("userData"),
          ],
          runnerEnv
        ),
      // The runner holds the sign-in, and only says where to approve it: on the API, as the window's.
      onSignIn: (url) => {
        if (isApiPage(config, url)) void shell.openExternal(url)
        else console.error(`[SixbDesktop] Refused to open a sign-in away from the API: ${url}`)
      },
      onProblem: (message) => console.error(`[SixbDesktop] ${message}`),
    })
  : null

const update = new ReadyUpdate({
  agentIsWorking: () => runner?.isWorking() ?? false,
  ask: async () => {
    const options: MessageBoxOptions = {
      type: "question",
      message: "The agent is still working on this computer.",
      detail: "Restarting to update stops it.",
      buttons: ["Restart", "Not Now"],
      defaultId: 1,
      cancelId: 1,
    }
    const owner = BrowserWindow.getFocusedWindow()
    const { response } = owner
      ? await dialog.showMessageBox(owner, options)
      : await dialog.showMessageBox(options)
    return response === 0
  },
  install: restartToUpdate,
})

/** Set while the window closes for an update to take over. */
let restartingToUpdate = false

/**
 * Closes the window first, which a page with unsaved changes can call off. `quitAndInstall` closes it
 * too, but once called off it stays in wait: closing the window an hour later would restart the app.
 */
function restartToUpdate(): void {
  const windows = BrowserWindow.getAllWindows()
  if (windows.length === 0) return autoUpdater.quitAndInstall()
  restartingToUpdate = true
  for (const win of windows) win.close()
}

/**
 * In the app's own menu too, below About: a project's page may not offer the update, and one that
 * fails to load can't.
 */
function offerUpdateInMenu(): void {
  const menu = Menu.getApplicationMenu()
  menu?.items[0]?.submenu?.insert(
    1,
    new MenuItem({ label: "Restart to Update", click: () => void update.restart() })
  )
  // macOS shows an item added to a menu once the menu is set again.
  Menu.setApplicationMenu(menu)
}

/** Answer one of the bridge's methods, asking whoever calls for the app's own origin first. */
function answerPage(
  channel: string,
  answer: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAppUrl(config, event.senderFrame?.url ?? "")) {
      throw new Error("[SixbDesktop] Only the app may ask for this.")
    }
    return answer(event, ...args)
  })
}

/** What a page named as a folder: it gets here unchecked, so nothing is taken on its word. */
async function namedFolder(value: unknown): Promise<string | null> {
  if (typeof value !== "string" || !isAbsolute(value)) return null
  const folder = await realpath(value).catch(() => null)
  if (!folder) return null
  return (await stat(folder)).isDirectory() ? folder : null
}

function installComputerAccess(running: DesktopRunner): void {
  answerPage(COMPUTER_CHANNELS.about, () => running.about())
  answerPage(COMPUTER_CHANNELS.folders, () => running.folders())
  answerPage(COMPUTER_CHANNELS.pickFolder, async (event) => {
    const options = {
      title: "Choose a folder",
      message:
        "Choose where the agent works. Messages you send from here or the web run in this folder, " +
        "as you, and its commands run without asking.",
      buttonLabel: "Work Here",
      properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[],
    }
    const owner = BrowserWindow.fromWebContents(event.sender)
    const { canceled, filePaths } = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
    const folder = canceled ? null : await namedFolder(filePaths[0])
    if (folder) running.allow(folder)
    return folder
  })
  answerPage(COMPUTER_CHANNELS.allowFolder, async (event, value) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    const ask = (options: MessageBoxOptions) =>
      owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options)
    const folder = await namedFolder(value)
    if (!folder) {
      // Its button would otherwise do nothing, with nothing to say why.
      await ask({
        type: "warning",
        message: "That folder isn't on this computer now.",
        detail: "Put it back, or continue in the cloud.",
      })
      return false
    }
    const { response } = await ask({
      type: "question",
      message: `Let the agent work in ${folder}?`,
      detail:
        "Messages you send from here or the web, in any conversation in this folder, run on this " +
        "computer, as you. The agent's commands run there without asking.",
      buttons: ["Allow", "Cancel"],
      // A page can ask at any moment: the Return they were about to press isn't their answer.
      defaultId: 1,
      cancelId: 1,
    })
    if (response !== 0) return false
    running.allow(folder)
    return true
  })
  answerPage(COMPUTER_CHANNELS.forgetFolder, async (_event, value) => {
    if (typeof value === "string") running.forget(value)
  })
}

/** Offers to move the app to Applications: true when it moved, and this copy is quitting. */
function moveToApplications(): Promise<boolean> {
  return offerToMoveToApplications({
    isInApplications: () => app.isInApplicationsFolder(),
    ask: async () => {
      const { response } = await dialog.showMessageBox({
        type: "question",
        message: `Move ${config.name} to Applications?`,
        buttons: ["Move to Applications", "Don't Move"],
        defaultId: 0,
        cancelId: 1,
      })
      return response === 0
    },
    move: () => app.moveToApplicationsFolder(),
    declinedFile: join(app.getPath("userData"), "stays-outside-applications"),
  })
}

void app.whenReady().then(async () => {
  // A packaged app carries its icon in its bundle. Run from source, it would show Electron's.
  if (icon && !app.isPackaged) app.dock?.setIcon(icon)

  if (app.isPackaged && process.platform === "darwin") {
    if (await moveToApplications()) return
    keepUpToDate(config, {
      updater: autoUpdater,
      version: app.getVersion(),
      fetch: (url) => net.fetch(url, { cache: "no-store" }),
      onReady: () => {
        update.markReady()
        offerUpdateInMenu()
      },
    })
  }

  // Judged by the frame that asks, which may be another site's embedded in the app.
  session.defaultSession.setPermissionRequestHandler(
    (_contents, _permission, callback, details) => {
      callback(isAppUrl(config, details.requestingUrl))
    }
  )

  answerPage(UPDATE_CHANNELS.ready, () => update.ready())
  answerPage(UPDATE_CHANNELS.restart, () => update.restart())
  if (runner) {
    installComputerAccess(runner)
    void runnerEnvironment(runnerDir, process.env).then((env) => {
      runnerEnv = env
      runner.start()
    })
  } else {
    answerPage(COMPUTER_CHANNELS.about, () => null)
    answerPage(COMPUTER_CHANNELS.folders, () => [])
  }

  createWindow()
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Waits for the runner, so that a turn running here records its end before the app is gone.
let runnerStopped = false
app.on("before-quit", (event) => {
  if (!runner || runnerStopped) return
  event.preventDefault()
  void runner.stop().finally(() => {
    runnerStopped = true
    app.quit()
  })
})

app.on("window-all-closed", () => {
  if (restartingToUpdate) autoUpdater.quitAndInstall()
  else if (process.platform !== "darwin") app.quit()
})
