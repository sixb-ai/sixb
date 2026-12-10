import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { conversationMessages } from "../src/agent"
import type { AgentMessage } from "../src/agent/types"

const appSrc = join(import.meta.dir, "../src")

/** The repo's files and the packages a module's runtime imports reach, following the repo's own. */
function reached(entry: string): { files: string[]; packages: string[] } {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts", trimUnusedImports: true }),
    tsx: new Bun.Transpiler({ loader: "tsx", trimUnusedImports: true }),
  }
  const files = new Set<string>()
  const packages = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (files.has(file)) continue
    files.add(file)

    const transpiler = file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      const resolved = Bun.resolveSync(path, dirname(file))
      if (resolved.includes("/node_modules/")) {
        packages.add(
          path
            .split("/")
            .slice(0, path.startsWith("@") ? 2 : 1)
            .join("/")
        )
      } else if (/\.(ts|tsx)$/.test(resolved)) {
        queue.push(resolved)
      } else {
        packages.add(resolved)
      }
    }
  }
  return { files: [...files], packages: [...packages].sort() }
}

describe("@sixb/app/agent", () => {
  // Reproduce by importing `toolViewProps` in agent/conversation.ts from tool-views/registry.tsx
  // again, `folderName` in useAgentConversation from components/computer-place.tsx, or by
  // exporting a component from src/agent.ts: a native app then loads the web chat.
  test("loads no component, and no package but React and TanStack Query", () => {
    const { files, packages } = reached(join(appSrc, "agent.ts"))
    const components = files
      .filter((file) => file.startsWith(appSrc) && !file.endsWith(".ts"))
      .map((file) => relative(appSrc, file))

    expect(components).toEqual([])
    expect(packages).toEqual(["@tanstack/react-query", "react"])
  })

  // Reproduce by restoring the `typeof window === "undefined"` check in `contentUrl`
  // (artifacts/file-source.ts): it reads `window.location.origin`, which React Native lacks.
  test("builds a conversation with saved files where `window` has no location", () => {
    const message: AgentMessage = {
      id: "msg_1",
      projectId: "proj",
      threadId: "thr_1",
      runId: null,
      seq: 1,
      role: "user",
      parts: [{ type: "file", fileRef: { blobId: "blob_1", digest: "sha256:1", sizeBytes: 3 } }],
      annotations: [],
      contentVersion: 1,
      createdAt: "2026-12-10T09:00:00.000Z",
    }
    const window = Object.getOwnPropertyDescriptor(globalThis, "window")
    // React Native's global object: a `window`, but no location or document.
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true })

    try {
      const [built] = conversationMessages({ messages: [message], presentation: { kind: "idle" } })
      const part = built?.parts[0]

      expect(part?.type === "file" ? part.source?.inlineUrl : undefined).toStartWith(
        "/api/agent-threads/thr_1/messages/msg_1/files/content?"
      )
    } finally {
      if (window) Object.defineProperty(globalThis, "window", window)
      else Reflect.deleteProperty(globalThis, "window")
    }
  })
})
