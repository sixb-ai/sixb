import { describe, expect, test } from "bun:test"
import {
  AppPackagesMissingError,
  type CustomAppDevMount,
  type CustomAppMount,
} from "@sixb/app/server"
import { prepareDevApp } from "../src/commands/dev-runner"

describe("sixb dev's app", () => {
  // A project without React still gets its API in dev. Regression proof: let prepareDevApp rethrow
  // AppPackagesMissingError and the first case rejects.
  test("a project missing the app's packages keeps dev running, with the install command", async () => {
    const prepared = await prepareDevApp({
      ...unused,
      createDevMount: () => Promise.reject(new AppPackagesMissingError(["react", "react-dom"])),
    })

    expect(prepared.mount).toBeNull()
    expect(prepared.watchesSources).toBe(false)
    expect(prepared.warning).toBe(
      "The app needs react, react-dom in this project. Install them with: bun add react react-dom"
    )
  })

  test("any other failure still stops dev", async () => {
    const failing = {
      ...unused,
      createDevMount: () => Promise.reject(new Error("Bundle failed")),
    }
    await expect(prepareDevApp(failing)).rejects.toThrow("Bundle failed")

    const mount = { watchesSources: true } as CustomAppDevMount
    expect(
      await prepareDevApp({ ...unused, createDevMount: () => Promise.resolve(mount) })
    ).toEqual({
      mount,
      watchesSources: true,
    })
  })

  // A branch runs with production's NODE_ENV, which Bun's dev bundler inlines into the page: React's
  // production jsxDEV is undefined and the page fails. Regression proof: serve a branch through
  // `createDevMount` again and this case fails.
  test("on a branch, the app is built and mounted as production serves it", async () => {
    const calls: string[] = []
    const handler: CustomAppMount = {
      fetch: async () => new Response("ok"),
    }
    const prepared = await prepareDevApp(
      {
        createDevMount: () =>
          Promise.reject(new Error("a branch never compiles the app for development")),
        build: async (build) => {
          calls.push(`build ${build?.outdir}`)
          return { success: true, outdir: build?.outdir ?? "" }
        },
        createHandler: async (options) => {
          calls.push(`handler ${options?.outdir}`)
          return handler
        },
      },
      { builtIn: "/project/.sixb/branch/app" }
    )

    expect(calls).toEqual(["build /project/.sixb/branch/app", "handler /project/.sixb/branch/app"])
    // The supervisor restarts the runtime when the app changes, which builds it again.
    expect(prepared.watchesSources).toBe(false)
    expect(prepared.mount).toBe(handler)
  })

  test("on a branch, a build that fails stops dev with its logs", async () => {
    const failing = {
      ...unused,
      build: async () => ({ success: false, outdir: "", logs: ["app/page.tsx: Unexpected }"] }),
    }

    const error = await prepareDevApp(failing, {
      builtIn: "/project/.sixb/branch/app",
    }).catch((caught: unknown) => caught)
    expect(String(error)).toContain("app/page.tsx: Unexpected }")
  })
})

/** What a case does not reach. */
const unused = {
  createDevMount: () => Promise.reject(new Error("not reached")),
  build: () => Promise.reject(new Error("not reached")),
  createHandler: () => Promise.reject(new Error("not reached")),
}
