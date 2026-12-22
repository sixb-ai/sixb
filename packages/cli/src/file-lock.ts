import { randomUUID } from "node:crypto"
import { readFile, rm, stat, writeFile } from "node:fs/promises"
import { hostname } from "node:os"

/** How often a waiting command looks again. A little chance keeps waiters from moving in step. */
const RETRY_MS = 15

/**
 * How old a lock grows before it is taken from its owner. Longer than any `work` may take: a
 * session's refresh, the longest, gives up after 20 seconds. Shorter than the minute the API still
 * accepts the refresh token an owner replaced, if it died before it saved the new one.
 */
const ABANDONED_AFTER_MS = 30_000

/**
 * Runs `work` while no other command holds the lock at `path`, in this process or another. A lock
 * is a file naming its owner, since Node and Bun share no kernel lock. One whose owner died, killed
 * before it could let go, is taken over at once; one from another machine or container sharing the
 * folder, once it is too old. Not reentrant: `work` must not take the same lock. Waiters go in no
 * order, so one that may not wait for long gives `waitMs`, and fails without running `work` after it.
 */
export async function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  waitMs = Number.POSITIVE_INFINITY
): Promise<T> {
  const owner = JSON.stringify({ host: hostname(), pid: process.pid, id: randomUUID() })
  const giveUpAt = performance.now() + waitMs
  while (!(await take(path, owner))) {
    if (performance.now() >= giveUpAt) {
      throw new Error("Other sixb commands kept this one waiting too long.")
    }
    const abandoned = await abandonedOwner(path)
    if (abandoned === null) await sleep(RETRY_MS + Math.random() * RETRY_MS)
    else await breakLock(path, abandoned)
  }

  try {
    return await work()
  } finally {
    if ((await ownerOf(path)) === owner) await rm(path, { force: true })
  }
}

async function take(path: string, owner: string): Promise<boolean> {
  try {
    await writeFile(path, owner, { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false
    throw error
  }
}

/** What the lock says of its owner, when that owner is gone; null while the lock is held or free. */
async function abandonedOwner(path: string): Promise<string | null> {
  const owner = await ownerOf(path)
  if (owner === null) return null
  if (isDeadHere(owner)) return owner

  const age = await stat(path).then(
    ({ mtimeMs }) => Date.now() - mtimeMs,
    () => 0
  )
  return age > ABANDONED_AFTER_MS ? owner : null
}

/**
 * Removes an abandoned lock. Waiters do it one at a time, looking again first: a second one, still
 * thinking of the owner it saw, would otherwise remove the lock the next command just took.
 */
async function breakLock(path: string, abandoned: string): Promise<void> {
  await withFileLock(`${path}.break`, async () => {
    if ((await ownerOf(path)) === abandoned) await rm(path, { force: true })
  })
}

async function ownerOf(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null
    throw error
  }
}

/** Whether `owner` ran on this machine and no longer does. A lock being written reads as neither. */
function isDeadHere(owner: string): boolean {
  let parsed: { readonly host?: unknown; readonly pid?: unknown }
  try {
    parsed = JSON.parse(owner)
  } catch {
    return false
  }
  if (parsed.host !== hostname() || typeof parsed.pid !== "number") return false
  try {
    process.kill(parsed.pid, 0)
    return false
  } catch (error) {
    return hasCode(error, "ESRCH")
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
