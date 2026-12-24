import type { Branches, BranchLogin } from "../provider-branches"

/**
 * `branches`, opening each branch with the login its creation returned, as the runtime on it does:
 * a provider that makes none is opened without.
 */
export function withBranchLogins<T>(branches: Branches<T>): Branches<T> {
  const logins = new Map<string, BranchLogin | undefined>()

  return {
    async create(name, login) {
      const own = await branches.create(name, login)
      logins.set(name, own ?? login)
      return own
    },
    open: (name, login) => branches.open(name, login ?? logins.get(name)),
    list: () => branches.list(),
    drop: (name) => branches.drop(name),
  }
}
