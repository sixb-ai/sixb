import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createCustomApp } from "../src/createCustomApp"
import { devApp } from "./helpers/serve-app"

const roots: string[] = []

async function linkDependencies(projectRoot: string): Promise<void> {
  const appRoot = resolve(import.meta.dir, "..")
  const packages = [
    "@sixb/app",
    "@sixb/client",
    "@tanstack/react-query",
    "react",
    "react-dom",
    "react-router-dom",
  ]

  for (const name of packages) {
    const packageDir =
      name === "@sixb/app" ? appRoot : dirname(Bun.resolveSync(`${name}/package.json`, appRoot))
    const target = join(projectRoot, "node_modules", ...name.split("/"))
    await mkdir(dirname(target), { recursive: true })
    await symlink(packageDir, target, process.platform === "win32" ? "junction" : "dir")
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test("keeps root-relative public URLs in development CSS", async () => {
  const root = await mkdtemp(join(tmpdir(), "sixb-app-dev-css-"))
  roots.push(root)
  const publicDir = join(root, "app", "public", "fonts")
  await mkdir(publicDir, { recursive: true })
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({ extends: resolve(import.meta.dir, "../../../tsconfig.json") })
  )
  await linkDependencies(root)
  await writeFile(join(root, "app", "page.tsx"), "export default function Page() { return null }\n")
  await writeFile(
    join(root, "app", "globals.css"),
    '@font-face { font-family: Brand; src: url("/fonts/font.woff2") format("woff2"); }\n'
  )
  await writeFile(join(publicDir, "font.woff2"), "font")

  const app = await createCustomApp({
    rootDir: root,
    authEnabled: false,
    builtInPages: false,
  })
  const server = await devApp(app)

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/`)
    expect(response.status).toBe(200)
    const html = await response.text()
    const sharedMain = await readFile(join(root, ".sixb", "generated", "shared-main.tsx"), "utf-8")
    expect(sharedMain.replace(/\\+/g, "/")).toContain('import "../../app/globals.css"')
    const stylesheetPath = html.match(/href="([^"]+\.css(?:\?[^"]*)?)"/)?.[1]
    expect(stylesheetPath).toBeDefined()

    const stylesheet = await fetch(new URL(stylesheetPath!, server.url))
    expect(stylesheet.status).toBe(200)
    expect(await stylesheet.text()).toContain('url("/fonts/font.woff2")')

    const font = await fetch(`http://127.0.0.1:${server.port}/fonts/font.woff2`)
    expect(font.status).toBe(200)
    expect(await font.text()).toBe("font")
  } finally {
    await server.stop()
  }
}, 30_000)
