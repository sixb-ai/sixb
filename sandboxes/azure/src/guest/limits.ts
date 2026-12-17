/**
 * The most a command's result keeps of each of its streams, so the supervisor holds a bounded
 * result in memory and on disk whatever the command prints.
 */
export const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024

/**
 * The most stdout Azure's `executeShellCommand` returns: past it, it ends the command with 137.
 * A supervisor reply larger than this, its result as JSON, is read as a file instead.
 */
export const MAX_REPLY_BYTES = 1024 * 1024
