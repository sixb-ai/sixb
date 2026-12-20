import { randomUUID } from "node:crypto"
import { type FileHandle, open, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * What a run keeps out of memory while it waits, in a file of the system's temporary directory. It
 * holds the project's data: only this process's user may open it, and its name goes as soon as it
 * is open, so nothing is left of it once the process ends, however it ends.
 */
export class SpillFile {
  private readonly directory = tmpdir()
  private opening: Promise<{ readonly handle: FileHandle; readonly path: string | null }> | null =
    null
  private size = 0

  /** Writes the records one after the other, and returns where the first one starts. */
  async append(records: readonly Buffer[]): Promise<number> {
    const bytes = Buffer.concat(records)
    const at = this.size
    this.size += bytes.byteLength

    try {
      this.opening ??= openUnnamed(this.directory)
      const { handle } = await this.opening
      await writeWhole(handle, bytes, at)
    } catch (error) {
      throw new Error(
        "[Sixb] A projection run could not write the rows that wait for others to " +
          `'${this.directory}', where it needs ${Math.ceil(this.size / 2 ** 20)} MiB or more. ` +
          "Free that space, or set TMPDIR to a directory that has it. " +
          `(${error instanceof Error ? error.message : String(error)})`,
        { cause: error }
      )
    }
    return at
  }

  async read(at: number, length: number): Promise<Buffer> {
    if (!this.opening) throw new Error("[Sixb] Nothing was written to the spill file.")
    const { handle } = await this.opening

    const record = Buffer.allocUnsafe(length)
    for (let done = 0; done < length; ) {
      const { bytesRead } = await handle.read(record, done, length - done, at + done)
      if (bytesRead === 0) throw new Error("[Sixb] The spill file is shorter than what it holds.")
      done += bytesRead
    }
    return record
  }

  async close(): Promise<void> {
    // A file that did not open failed its write already.
    const opened = await this.opening?.catch(() => null)
    this.opening = null
    if (!opened) return

    await opened.handle.close()
    if (opened.path) await unlink(opened.path)
  }
}

/** Its path is null once it has no name any more: Windows may keep the name of an open file. */
async function openUnnamed(directory: string) {
  const path = join(directory, `sixb-projection-${randomUUID()}`)
  const handle = await open(path, "wx+", 0o600)
  const kept = await unlink(path).then(
    () => null,
    () => path
  )
  return { handle, path: kept }
}

async function writeWhole(handle: FileHandle, bytes: Buffer, at: number): Promise<void> {
  for (let done = 0; done < bytes.byteLength; ) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.byteLength - done, at + done)
    done += bytesWritten
  }
}
