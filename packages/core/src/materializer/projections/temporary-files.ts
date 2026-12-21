import { randomUUID } from "node:crypto"
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * Where a projection run keeps what grows with its source out of memory: files of the system's
 * temporary directory. They hold the project's data: only this process's user may open them, and
 * their name goes as soon as they are open, so nothing is left of them once the process ends,
 * however it ends.
 */
export const TEMPORARY_FILE_MODE = 0o600

/** A path no file holds yet, to create with `wx`. */
export function temporaryFilePath(directory: string): string {
  return join(directory, `sixb-projection-${randomUUID()}`)
}

/** The error of a file the run could not write: the directory is full or cannot be written to. */
export function temporarySpaceError(
  holding: string,
  directory: string,
  bytes: number,
  error: unknown
): Error {
  return new Error(
    `[Sixb] A projection run could not write ${holding} to '${directory}', where it needs ` +
      `${Math.ceil(bytes / 2 ** 20)} MiB or more. Free that space, or set TMPDIR to a directory ` +
      `that has it. (${error instanceof Error ? error.message : String(error)})`,
    { cause: error }
  )
}

/**
 * Windows has no `/dev/fd` to map a file through once its name is gone: there, what would go to a
 * mapped file stays on the heap.
 */
export const CAN_MAP_TEMPORARY_FILES = process.platform !== "win32"

/**
 * A file of `bytes`, all zeros, mapped in memory and shared with it: the system writes its pages
 * out to the disk and drops them when memory runs short, instead of the process holding them.
 *
 * Its space is written out before it is mapped. A write through a mapping that finds the disk full
 * kills the process (SIGBUS); a write to the file fails, and the error names the directory. The
 * file loses its name as soon as it is created, and is mapped through its descriptor: a crash at
 * any point leaves nothing behind.
 *
 * Bun unmaps the file once it collects the array: dropping every view of it is how to release it.
 */
export function mapTemporaryFile(bytes: number, holding: string): Uint8Array<ArrayBuffer> {
  const fd = reserveTemporaryFile(bytes, holding)
  try {
    return Bun.mmap(`/dev/fd/${fd}`, { shared: true })
  } finally {
    closeSync(fd)
  }
}

/** The descriptor of a file of `bytes` zeros with no name. */
function reserveTemporaryFile(bytes: number, holding: string): number {
  const directory = tmpdir()
  let fd: number | null = null
  try {
    const path = temporaryFilePath(directory)
    fd = openSync(path, "wx+", TEMPORARY_FILE_MODE)
    unlinkSync(path)

    const zeros = Buffer.alloc(Math.min(bytes, RESERVATION_WRITE_BYTES))
    for (let done = 0; done < bytes; ) {
      done += writeSync(fd, zeros, 0, Math.min(zeros.byteLength, bytes - done), done)
    }
    return fd
  } catch (error) {
    if (fd !== null) closeSync(fd)
    throw temporarySpaceError(holding, directory, bytes, error)
  }
}

const RESERVATION_WRITE_BYTES = 8 * 1024 * 1024
