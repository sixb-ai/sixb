import { describe, expect, test } from "bun:test"
import { readMachine } from "../src/machine"

const GIB = 1024

describe("readMachine", () => {
  const files = (entries: Record<string, string>) => (path: string) => entries[path]
  const host = { cores: 16, memoryBytes: 48 * GIB * 1024 * 1024, env: {} }
  const container = files({
    "/proc/self/cgroup": "0::/\n",
    "/sys/fs/cgroup/memory.max": `${6 * GIB * 1024 * 1024}\n`,
  })

  test("shares a whole host's memory between the project's three services, not its cores", () => {
    expect(readMachine({ ...host, readFile: files({}) })).toEqual({
      cpus: 16,
      memoryMb: 16 * GIB,
    })
  })

  test("a process alone in its container has all of its memory", () => {
    // Red check: divide a cgroup's memory as the host's; the container's one process gets 2 GiB.
    expect(readMachine({ ...host, readFile: container }).memoryMb).toBe(6 * GIB)
  })

  test("a deployment says how many processes share the memory, the host's or a container's", () => {
    const shared = (SIXB_HOST_PROCESSES: string, readFile = files({})) =>
      readMachine({ ...host, env: { SIXB_HOST_PROCESSES }, readFile }).memoryMb

    expect(shared("1")).toBe(48 * GIB)
    expect(shared("4")).toBe(12 * GIB)
    expect(shared("2", container)).toBe(3 * GIB)
    expect(shared(" ")).toBe(16 * GIB)

    for (const value of ["0", "1.5", "three"]) {
      expect(() => shared(value)).toThrow(
        `SIXB_HOST_PROCESSES must be a positive integer, got '${value}'`
      )
    }
  })

  test("a cgroup v2 quota and limit, the lowest on the way to the root, win", () => {
    const machine = readMachine({
      ...host,
      readFile: files({
        "/proc/self/cgroup": "0::/system.slice/sixb-workers.service\n",
        "/sys/fs/cgroup/system.slice/sixb-workers.service/cpu.max": "150000 100000\n",
        "/sys/fs/cgroup/system.slice/sixb-workers.service/memory.max": "max\n",
        "/sys/fs/cgroup/system.slice/memory.max": `${4 * 1024 * 1024 * 1024}\n`,
        "/sys/fs/cgroup/cpu.max": "max 100000\n",
      }),
    })

    // 1.5 CPUs round up: two threads run at once, part of the time.
    expect(machine).toEqual({ cpus: 2, memoryMb: 4 * GIB })
  })

  test("a cgroup v1 container reads its quota and limit at the root of each controller", () => {
    const machine = readMachine({
      ...host,
      readFile: files({
        "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "300000\n",
        "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes": `${2 * 1024 * 1024 * 1024}\n`,
      }),
    })

    expect(machine).toEqual({ cpus: 3, memoryMb: 2 * GIB })
  })

  test("an unlimited cgroup v1 leaves the host's numbers", () => {
    const machine = readMachine({
      ...host,
      readFile: files({
        "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n",
        "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
      }),
    })

    expect(machine).toEqual({ cpus: 16, memoryMb: 16 * GIB })
  })
})
