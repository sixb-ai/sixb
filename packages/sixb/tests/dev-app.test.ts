import { describe, expect, test } from "bun:test"
import {
  AppPackagesMissingError,
  type CustomAppDevServer,
  type CustomAppServer,
} from "@sixb/app/server"
import { startDevApp } from "../src/commands/dev-runner"

const options = { host: "127.0.0.1", port: 3000 }

describe("sixb dev's app", () => {
  // A project without React still gets its API in dev. Regression proof: let startDevApp rethrow
  // AppPackagesMissingError and the first case rejects.
  test("a project missing the app's packages keeps dev running, with the install command", async () => {
    const started = await startDevApp(
      {
        ...unused,
        dev: () => Promise.reject(new AppPackagesMissingError(["react", "react-dom"])),
      },
      options
    )

    expect(started.server).toBeNull()
    expect(started.warning).toBe(
      "The app needs react, react-dom in this project. Install them with: bun add react react-dom"
    )
  })

  test("any other failure still stops dev", async () => {
    const failing = { ...unused, dev: () => Promise.reject(new Error("Bundle failed")) }
    await expect(startDevApp(failing, options)).rejects.toThrow("Bundle failed")

    const server = { watchesSources: true } as CustomAppDevServer
    expect(await startDevApp({ ...unused, dev: () => Promise.resolve(server) }, options)).toEqual({
      server,
    })
  })

  // A branch runs with production's NODE_ENV, which Bun's dev bundler inlines into the page: React's
  // production jsxDEV is undefined and the page fails. Regression proof: serve a branch through
  // `dev` again and this case fails.
  test("on a branch, the app is built and served as production serves it", async () => {
    const calls: string[] = []
    const served = { host: "127.0.0.1", port: 3000, url: "http://127.0.0.1:3000" }
    const started = await startDevApp(
      {
        dev: () => Promise.reject(new Error("a branch never compiles the app for development")),
        build: async (build) => {
          calls.push(`build ${build?.outdir}`)
          return { success: true, outdir: build?.outdir ?? "" }
        },
        start: async (start) => {
          calls.push(`start ${start?.outdir} ${start?.port}`)
          return { ...served, stop: async () => {} } satisfies CustomAppServer
        },
      },
      options,
      { builtIn: "/project/.sixb/branch/app" }
    )

    expect(calls).toEqual([
      "build /project/.sixb/branch/app",
      "start /project/.sixb/branch/app 3000",
    ])
    // The supervisor restarts the runtime when the app changes, which builds it again.
    expect(started.server?.watchesSources).toBe(false)
    expect(started.server?.url).toBe(served.url)
  })

  test("on a branch, a build that fails stops dev with its logs", async () => {
    const failing = {
      ...unused,
      build: async () => ({ success: false, outdir: "", logs: ["app/page.tsx: Unexpected }"] }),
    }

    const error = await startDevApp(failing, options, {
      builtIn: "/project/.sixb/branch/app",
    }).catch((caught: unknown) => caught)
    expect(String(error)).toContain("app/page.tsx: Unexpected }")
  })
})

/** What a case does not reach. */
const unused = {
  dev: () => Promise.reject(new Error("not reached")),
  build: () => Promise.reject(new Error("not reached")),
  start: () => Promise.reject(new Error("not reached")),
}
