import { existsSync, writeFileSync } from "node:fs"

/** What the shell asks of Electron and the person to move itself. */
export interface ApplicationsMove {
  isInApplications(): boolean
  /** Whether the person wants the app moved. */
  ask(): Promise<boolean>
  /** Moves and relaunches the app: true once this copy is on its way out. */
  move(): boolean
  /** Written when the person says no, so they're asked once. */
  readonly declinedFile: string
}

/**
 * Run from the disk image or Downloads, the app can't replace itself with a new version, and leaves
 * the disk image mounted. Moving relaunches it from Applications, and then this copy must not
 * start. Whatever goes wrong here, the app still opens.
 */
export async function offerToMoveToApplications(app: ApplicationsMove): Promise<boolean> {
  try {
    if (app.isInApplications() || existsSync(app.declinedFile)) return false
    if (await app.ask()) return app.move()
    writeFileSync(app.declinedFile, "")
  } catch (error) {
    console.error("[SixbDesktop] Could not move the app to Applications.", error)
  }
  return false
}
