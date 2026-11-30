import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { createSixbTemplateDependencyErrors } from "./create-sixb-template-policy"
import {
  artifactScope,
  declarationScope,
  findAliasDrift,
  findUndeclaredImports,
  resolutionBoundaryFile,
  sourceScope,
} from "./package-boundaries"
import {
  discoverPublishablePackages,
  type ExportTarget,
  type PackageJson,
  type PublishablePackage,
  packageName,
  topologicalPublishOrder,
} from "./publishable-packages"
import {
  coreInternalConsumerErrors,
  workspaceDependencyPolicyErrors,
} from "./workspace-dependency-policy"
import { assertWorkspaceLockfileVersions } from "./workspace-lockfile-policy"

const root = process.cwd()
const packages = await discoverPublishablePackages(root)

await assertWorkspaceLockfileVersions(root, packages)
await assertSourceAliasesMirrorExports(packages)
assertWorkspaceDependencyPolicy(packages)
await assertCoreInternalConsumerPolicy(packages)
await assertCreateSixbTemplatePolicy(packages)

// A cycle makes the release unpublishable, because a package cannot go to the registry before
// something it depends on. Failing here beats finding out halfway through a publish run.
topologicalPublishOrder(packages)

for (const packageInfo of packages) {
  validatePackage(packageInfo)
  await assertNoShadowedSources(packageInfo)
  await assertImportsAreDeclared(packageInfo)
  await dryRunPack(packageInfo)
}

console.log(`[SixbPublish] Verified ${packages.length} publishable packages.`)

/**
 * The root `paths` map and `exports.bun` must name the same file for every source-first subpath.
 *
 * Not a property of any tarball, which is why it sits beside the version and cycle checks rather
 * than in the per-package loop: those are the repo-wide invariants a release depends on, and this
 * one decides whether the bundles we build here hold one copy of each module or two.
 *
 * The config is read as a module so a comment in it stays legal — `Bun.file().json()` is strict,
 * and three of these configs already carry comments explaining themselves.
 */
async function assertSourceAliasesMirrorExports(all: PublishablePackage[]): Promise<void> {
  const tsconfig = await import(pathToFileURL(join(root, "tsconfig.json")).href)
  const paths = tsconfig.default?.compilerOptions?.paths ?? {}

  const drift = findAliasDrift(all, paths)
  if (drift.length === 0) return

  const detail = drift
    .map(
      ({ specifier, expected, actual }) =>
        `  ${specifier}\n    tsconfig: ${actual ?? "(none)"}\n    exports.bun: ${expected}`
    )
    .join("\n")
  throw new Error(
    `[SixbPublish] The root tsconfig paths map no longer mirrors exports.bun:\n${detail}\n` +
      "Point each one at the file its `bun` condition names. A specifier the map has forgotten " +
      "resolves through `exports.import` instead, which puts a second copy of that module in the " +
      "same bundle."
  )
}

/**
 * A script shipped beside a module of the same name shadows it for every consumer. `exports.bun`
 * points at `src`, and Bun resolves `./media` inside `node_modules` to `media.cjs` before
 * `media.ts`, while the workspace resolves it to `media.ts`: the package works here and fails to
 * load once installed.
 */
async function assertNoShadowedSources(packageInfo: PublishablePackage): Promise<void> {
  const sources = await Array.fromAsync(
    new Bun.Glob("src/**/*.{ts,tsx,js,cjs,mjs}").scan({ cwd: packageInfo.dir })
  )
  const modules = new Set(
    sources.filter((path) => /\.tsx?$/.test(path)).map((path) => path.replace(/\.tsx?$/, ""))
  )

  const shadowing = sources.filter(
    (path) => /\.[cm]?js$/.test(path) && modules.has(path.replace(/\.[cm]?js$/, ""))
  )
  if (shadowing.length > 0) {
    throw new Error(
      `[SixbPublish] ${packageName(packageInfo)} ships ${shadowing.join(", ")} beside a TypeScript module of the same name, which it shadows once installed. Rename the script.`
    )
  }
}

function validatePackage(packageInfo: PublishablePackage): void {
  const name = packageName(packageInfo)
  const { packageJson } = packageInfo

  if (!packageJson.version?.trim()) {
    throw new Error(`[SixbPublish] ${name} has no version.`)
  }

  // `main` and `types` describe an importable package root. A command package (a `bin`, or only
  // subpaths, such as the entry `@sixb/cli` runs from `@sixb/project-cli`) has none to describe.
  const commandOnly =
    (Boolean(packageJson.bin) || packageJson.exports !== undefined) &&
    !hasRootExport(packageJson.exports)

  if (!commandOnly && !packageJson.main?.startsWith("./dist/")) {
    throw new Error(`[SixbPublish] ${name} must publish main from ./dist/.`)
  }

  if (!commandOnly && !packageJson.types?.startsWith("./dist/")) {
    throw new Error(`[SixbPublish] ${name} must publish types from ./dist/.`)
  }

  if (!commandOnly && !packageJson.exports) {
    throw new Error(`[SixbPublish] ${name} must define package exports.`)
  }

  if (!packageJson.files?.includes("dist")) {
    throw new Error(`[SixbPublish] ${name} must whitelist dist in files.`)
  }

  if (packageJson.license !== "MIT") {
    throw new Error(`[SixbPublish] ${name} must declare the MIT license.`)
  }

  if (packageJson.publishConfig?.access !== "public") {
    throw new Error(`[SixbPublish] ${name} must set publishConfig.access to public.`)
  }

  // npm renders these on the package page, and an empty one reads as abandoned.
  if (!packageJson.description?.trim()) {
    throw new Error(`[SixbPublish] ${name} must declare a description.`)
  }

  if (packageJson.repository?.directory !== packageInfo.dir) {
    throw new Error(
      `[SixbPublish] ${name} must set repository.directory to ${packageInfo.dir} ` +
        `(found ${packageJson.repository?.directory ?? "nothing"}).`
    )
  }

  for (const required of ["README.md", "LICENSE"]) {
    if (!packageJson.files?.includes(required)) {
      throw new Error(`[SixbPublish] ${name} must whitelist ${required} in files.`)
    }
  }

  assertOnlyBunReadsSource(name, packageJson.exports)

  // A `workspace:` range that names a third party cannot be resolved when this package is packed.
  // Sixb edges are checked against the repo's exact/ranged/peer policy above.
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
    for (const [dependency, range] of Object.entries(packageJson[field] ?? {})) {
      const isSixbWorkspace = dependency.startsWith("@sixb/") || dependency === "create-sixb"
      if (range.startsWith("workspace:") && !isSixbWorkspace) {
        throw new Error(
          `[SixbPublish] ${name} has non-Sixb workspace dependency ${dependency} in ${field}.`
        )
      }
    }
  }
}

function assertWorkspaceDependencyPolicy(all: PublishablePackage[]): void {
  const errors = all.flatMap(workspaceDependencyPolicyErrors)
  if (errors.length === 0) return

  throw new Error(`[SixbPublish] Workspace dependency policy failed:\n  ${errors.join("\n  ")}`)
}

async function assertCoreInternalConsumerPolicy(all: PublishablePackage[]): Promise<void> {
  const errors = await coreInternalConsumerErrors(root, all)
  if (errors.length === 0) return

  throw new Error(
    `[SixbPublish] Core internal compatibility policy failed:\n  ${errors.join("\n  ")}`
  )
}

async function assertCreateSixbTemplatePolicy(all: PublishablePackage[]): Promise<void> {
  const template = (await Bun.file(
    join(root, "packages/create-sixb/template/package.json")
  ).json()) as PackageJson
  const errors = createSixbTemplateDependencyErrors(template, all)
  if (errors.length === 0) return

  throw new Error(
    `[SixbPublish] create-sixb template dependency policy failed:\n  ${errors.join("\n  ")}`
  )
}

/**
 * Only the `bun` condition may resolve TypeScript out of `src`.
 *
 * Bun runs TypeScript directly, which is why `bun` points at source and consumers get real stack
 * traces. Every other condition is read by something that does not compile `node_modules` — a web
 * bundler, Node, `tsc` — so pointing one at `./src/*.ts` is a hard failure for that consumer. Four
 * `browser` conditions in `@sixb/core` shipped exactly that. Non-TypeScript assets such as
 * `globals.css` are fine to serve from source; bundlers handle those.
 */
function assertOnlyBunReadsSource(name: string, exports: ExportTarget | undefined): void {
  const offenders: string[] = []
  visitExportTargets(exports, [], (conditions, target) => {
    if (!target.startsWith("./src/") || !/\.tsx?$/.test(target)) return
    if (conditions.at(-1) === "bun") return
    offenders.push(`${conditions.join(".") || "(unconditional)"} -> ${target}`)
  })

  if (offenders.length > 0) {
    throw new Error(
      `[SixbPublish] ${name} serves TypeScript source to a non-Bun consumer:\n  ${offenders.join("\n  ")}`
    )
  }
}

function visitExportTargets(
  target: ExportTarget | undefined,
  conditions: string[],
  visit: (conditions: string[], target: string) => void
): void {
  if (!target) return
  if (typeof target === "string") {
    visit(conditions, target)
    return
  }
  if (Array.isArray(target)) {
    for (const item of target) visitExportTargets(item, conditions, visit)
    return
  }
  for (const [condition, value] of Object.entries(target)) {
    // Subpath keys (".", "./x") are not conditions; only nested keys are.
    visitExportTargets(
      value,
      condition.startsWith(".") ? conditions : [...conditions, condition],
      visit
    )
  }
}

function hasRootExport(exports: unknown): boolean {
  if (typeof exports === "string" || Array.isArray(exports)) return true
  if (!exports || typeof exports !== "object") return false

  const keys = Object.keys(exports)
  return keys.includes(".") || keys.every((key) => !key.startsWith("."))
}

/**
 * A package may only import what it declares.
 *
 * This is the assertion that does not depend on how the build happens to resolve things. A bundler
 * that absorbs a sibling instead of leaving it external emits that sibling's third-party imports
 * from the wrong package, and they show up here as names this manifest never promised — which is
 * also how a plainly forgotten dependency shows up. `tsc` cannot see either one: the root
 * `tsconfig.json` maps every `@sixb/*` specifier to source, so an undeclared sibling type-checks.
 *
 * Both directions matter. `dist` is what non-Bun consumers load; `src` ships in the tarball and
 * `exports.bun` points Bun consumers straight at it.
 */
async function assertImportsAreDeclared(packageInfo: PublishablePackage): Promise<void> {
  const name = packageName(packageInfo)
  const packageRoot = join(root, packageInfo.dir)

  for (const scope of [sourceScope, artifactScope, declarationScope]) {
    const undeclared = await findUndeclaredImports(packageRoot, packageInfo.packageJson, scope)
    if (undeclared.length === 0) continue

    const detail = undeclared
      .map(({ specifier, file }) => `  ${specifier} (${scope.directory}/${file})`)
      .join("\n")
    throw new Error(
      `[SixbPublish] ${name} imports packages it does not declare:\n${detail}\n` +
        "Declare them, or — when they belong to a sibling — check that the sibling is a declared " +
        "workspace dependency so the build keeps it external instead of absorbing its source."
    )
  }
}

async function dryRunPack(packageInfo: PublishablePackage): Promise<void> {
  const proc = Bun.spawn([process.execPath, "pm", "pack", "--dry-run"], {
    cwd: join(root, packageInfo.dir),
    stdout: "pipe",
    stderr: "pipe",
  })

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])

  if (exitCode !== 0) {
    throw new Error(
      `[SixbPublish] Failed to pack ${packageName(packageInfo)}.\n${stdout}${stderr}`.trim()
    )
  }

  const packedPaths = parsePackedPaths(`${stdout}\n${stderr}`)
  if (packedPaths.size === 0) {
    throw new Error(`[SixbPublish] ${packageName(packageInfo)} pack output listed no files.`)
  }

  if ([...packedPaths].some((path) => path.split("/").includes("tests"))) {
    throw new Error(`[SixbPublish] ${packageName(packageInfo)} pack output includes tests.`)
  }

  // The build writes this; only `files` can lose it, and losing it is silent — the artifact keeps
  // working everywhere except the one consumer whose own aliases reach into it.
  const boundary = join(artifactScope.directory, resolutionBoundaryFile)
  if (!packedPaths.has(boundary)) {
    throw new Error(
      `[SixbPublish] ${packageName(packageInfo)} does not ship ${boundary}, so a consumer's ` +
        "tsconfig paths map applies inside its dist."
    )
  }

  for (const target of packageTargets(packageInfo.packageJson)) {
    if (!targetIsPacked(target, packedPaths)) {
      throw new Error(
        `[SixbPublish] ${packageName(packageInfo)} target ${target} is missing from the tarball.`
      )
    }
  }
}

function parsePackedPaths(output: string): Set<string> {
  const paths = new Set<string>()
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^packed\s+\S+\s+(.+)$/)
    if (match?.[1]) paths.add(match[1])
  }
  return paths
}

function packageTargets(packageJson: PackageJson): string[] {
  const targets = new Set<string>()
  addPackageTarget(packageJson.main, targets)
  addPackageTarget(packageJson.types, targets)

  if (typeof packageJson.bin === "string") {
    addPackageTarget(packageJson.bin, targets)
  } else {
    for (const target of Object.values(packageJson.bin ?? {})) {
      addPackageTarget(target, targets)
    }
  }

  collectExportTargets(packageJson.exports, targets)
  return [...targets].sort((a, b) => a.localeCompare(b))
}

function collectExportTargets(target: ExportTarget | undefined, targets: Set<string>): void {
  if (!target) return
  if (typeof target === "string") {
    addPackageTarget(target, targets)
    return
  }
  if (Array.isArray(target)) {
    for (const item of target) collectExportTargets(item, targets)
    return
  }
  for (const item of Object.values(target)) collectExportTargets(item, targets)
}

function addPackageTarget(target: string | undefined, targets: Set<string>): void {
  if (target?.startsWith("./")) targets.add(target)
}

function targetIsPacked(target: string, packedPaths: Set<string>): boolean {
  const path = target.slice(2)
  if (!path.includes("*")) return packedPaths.has(path)

  const pattern = new RegExp(
    `^${path
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`
  )
  return [...packedPaths].some((packedPath) => pattern.test(packedPath))
}
