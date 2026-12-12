// Stands in for `sixb`: `worker <kind> --size <size> <how it ends>`.
const how = process.argv.at(-1)

console.log(`started ${process.argv.slice(2).join(" ")}`)
console.error("a line on stderr")

if (how === "exit") process.exit(0)
if (how === "crash") process.exit(3)
if (how === "oom") process.kill(process.pid, "SIGKILL")
if (how === "memory") {
  console.log(`memory ${process.env.SIXB_WORKER_MEMORY_MB}`)
  process.exit(0)
}
// Grows past a small worker's 2 GB in a burst that holds its thread, then holds it.
if (how === "grow") {
  const held: Buffer[] = []
  while (held.length < 40) held.push(Buffer.alloc(64 * 1024 ** 2, 1))
  console.log("grown")
}
// Exits, leaving a process of its own that holds its output open.
if (how === "leave-output-open") {
  Bun.spawn(["sleep", "3"], { stdout: "inherit", stderr: "inherit" })
  process.exit(0)
}

// Runs until it is stopped or retired, then lets what it holds finish.
for (const signal of ["SIGTERM", "SIGUSR2"] as const) {
  process.on(signal, () => {
    console.log(signal === "SIGTERM" ? "draining" : "retiring")
    setTimeout(() => process.exit(0), 50)
  })
}
setInterval(() => {}, 1_000)
