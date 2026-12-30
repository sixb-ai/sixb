import type { ParamsConfig } from "../shared/params/types"
import { captureSourceAuth } from "./auth"
import { sandboxAuthInvalid, type SandboxConfig, staticSandboxRecipe } from "./configuration"
import { SandboxError } from "./errors"

/** Extract only the common recipe; provider credentials and infrastructure stay on the factory. */
export function sandboxConfig<TParams extends ParamsConfig>(
  options: SandboxConfig<TParams>
): SandboxConfig<TParams> {
  const auth =
    options.auth === undefined ? undefined : captureSourceAuth(options.auth, sandboxAuthInvalid)
  if (options.params !== undefined && options.resolve === undefined) {
    throw new SandboxError("[Sixb] Sandbox params require a resolve function.")
  }
  if (options.resolve !== undefined && typeof options.resolve !== "function") {
    throw new SandboxError("[Sixb] Sandbox resolve must be a function.")
  }
  if (
    options.resolve !== undefined &&
    (options.source !== undefined || options.setup !== undefined)
  ) {
    throw new SandboxError("[Sixb] Use either static source/setup or resolve, not both.")
  }
  const environment = staticSandboxRecipe(options)
  return Object.freeze({
    ...(auth ? { auth } : {}),
    ...environment,
    ...(options.params === undefined ? {} : { params: structuredClone(options.params) }),
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  })
}
