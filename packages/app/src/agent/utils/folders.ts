/** A folder as its owner reads it: their home folder as `~`. */
export function shownFolder(folder: string): string {
  return folder.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
}

/**
 * A folder by its name, as a place reads everywhere in running text: its path is only the menu's
 * second line and a tooltip.
 */
export function folderName(folder: string): string {
  return folder.split("/").filter(Boolean).at(-1) ?? folder
}
