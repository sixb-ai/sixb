import type { CustomAppHandlerOptions, CustomAppInstance } from "../../src/createCustomApp"

export interface TestAppServer {
  readonly port: number
  readonly url: string
  stop(): Promise<void>
}

/** Serves a built app on loopback as `sixb serve web` mounts it, without the API beside it. */
export async function startApp(
  app: Pick<CustomAppInstance, "createHandler">,
  options: CustomAppHandlerOptions = {}
): Promise<TestAppServer> {
  const mount = await app.createHandler(options)
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: mount.fetch })
  const port = server.port ?? 0
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      await server.stop(true)
    },
  }
}

/** Serves the dev bundle on loopback as `sixb dev` mounts it, without the API beside it. */
export async function devApp(
  app: Pick<CustomAppInstance, "createDevMount">
): Promise<TestAppServer & { readonly watchesSources: boolean }> {
  const mount = await app.createDevMount()
  const options = () =>
    ({
      hostname: "127.0.0.1",
      port: 0,
      development: true,
      routes: mount.routes(),
      fetch: mount.fetch,
    }) as Parameters<typeof Bun.serve>[0]
  let server: ReturnType<typeof Bun.serve> | null = Bun.serve(options())
  const port = server.port ?? 0
  mount.attach({
    internalOrigin: `http://127.0.0.1:${port}`,
    reload: () => server?.reload(options()),
  })
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    watchesSources: mount.watchesSources,
    async stop() {
      const active = server
      server = null
      try {
        await mount.stop()
      } finally {
        await active?.stop(true)
      }
    },
  }
}
