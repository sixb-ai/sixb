// Stands in for `sixb`: `worker <kind> --size <size> <how it ends>`.
const how = process.argv.at(-1)

console.log(`started ${process.argv.slice(2).join(" ")}`)
console.error("a line on stderr")

if (how === "exit") process.exit(0)
if (how === "crash") process.exit(3)
if (how === "oom") process.kill(process.pid, "SIGKILL")

// Runs until asked to stop, then lets what it holds finish.
process.on("SIGTERM", () => {
  console.log("draining")
  setTimeout(() => process.exit(0), 50)
})
setInterval(() => {}, 1_000)
