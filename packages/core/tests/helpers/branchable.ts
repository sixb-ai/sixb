import {
  type BranchedProviders,
  hostBranch,
  hostBranchLogin,
  openOnBranch,
} from "../../src/branch-mode"
import type { Branches, BranchLogin } from "../../src/provider-branches"

/**
 * `provider`, branched by handing out `branch` when opened: what a real provider does in its own
 * storage. `onOpen` hears the name each open asks for, and the login it brings. Every other member is the provider's own.
 */
export function branchable<T extends object>(
  provider: T,
  branch: T,
  onOpen?: (name: string, login?: BranchLogin) => void
): T {
  const branches: Branches<T> = {
    create: async () => undefined,
    open: async (name, login) => {
      onOpen?.(name, login)
      return unbranched(branch)
    },
    list: async () => [],
    drop: async () => {},
  }

  return new Proxy(provider, {
    get(target, key) {
      if (key === "branches") return branches
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** `provider` as `branches.open` returns one: without `branches`, as a branch is not branched. */
export function unbranched<T extends object>(provider: T): T {
  return new Proxy(provider, {
    get(target, key) {
      if (key === "branches") return undefined
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * `options` with its storage, lake storage and blob storage opened on the branch this process runs
 * as, as createSixb() opens them: each provider opens on itself, so the gates are what a test
 * sees, on providers it holds. Only a process on a branch has one: see `tests/on-branch/`.
 */
export async function onBranch<T extends BranchedProviders>(options: T): Promise<T> {
  return openHere({
    ...options,
    storage: branchable(options.storage, options.storage),
    lakeStorage: branchable(options.lakeStorage, options.lakeStorage),
    blobStorage: branchable(options.blobStorage, options.blobStorage),
  })
}

/** `options`, its providers (each `branchable`) opened on the branch this process runs as. */
export async function openHere<T extends BranchedProviders>(options: T): Promise<T> {
  const branch = hostBranch()
  if (!branch) throw new Error("No SIXB_BRANCH: run this file through tests/on-branch.test.ts.")

  return { ...options, ...(await openOnBranch(branch, options, hostBranchLogin())) }
}
