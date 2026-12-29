import { describe, expect, test } from "bun:test"
import type { GetArtifactVersionResponse } from "@sixb/client"
import { getArtifactVersionQueryKey, listArtifactRestorePointsQueryKey } from "@sixb/client/hooks"
import { parseCsv } from "@sixb/core/artifacts"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router-dom"
import { ArtifactPanelRoot } from "../src/agent/artifact-panel"
import { AssistantBody } from "../src/agent/components/message-parts"
import type { NormalizedPart, NormalizedTool } from "../src/agent/parts"
import { toolArtifacts, unpublishedTitles } from "../src/agent/publish-artifact/interpret"
import { PublishArtifactToolView } from "../src/agent/publish-artifact/publish-artifact-tool-view"
import { builtInToolView } from "../src/agent/tool-views/built-in"
import { documentOpening, previewColumns } from "../src/artifacts/card-content"
import { versionChanges, versionGlance, versionSummary } from "../src/artifacts/card-details"
import { ArtifactCardFace } from "../src/artifacts/card-preview"
import { en as artifactsEn, fr as artifactsFr } from "../src/artifacts/messages"
import { fileSheetModel } from "../src/artifacts/renderers/sheet/model"
import { artifactVersion, failFileText, seedVersion, textFiles } from "./helpers/artifacts"
import { publishOutput, publishRan, ran, recorded } from "./helpers/published"

function publish(artifactId: string, version: number, title: string): NormalizedPart {
  return {
    kind: "tool",
    tool: {
      toolName: version === 1 ? "publish_artifact" : "publish_artifact_version",
      state: "output-available",
      input: { path: "work/review", title },
      output: { artifactId, version, kind: "document", title, warnings: [] },
    },
  }
}

/** An `update_artifact` call that wrote the artifact's current version, at `revision`. */
function update(artifactId: string, revision: number, title: string): NormalizedPart {
  return {
    kind: "tool",
    tool: {
      toolName: "update_artifact",
      state: "output-available",
      input: { id: artifactId, path: "work/review", title },
      output: { artifactId, version: 2, revision, open: true, kind: "sheet", title, warnings: [] },
    },
  }
}

function refused(input: Record<string, unknown>): NormalizedPart {
  return {
    kind: "tool",
    tool: {
      toolName: "id" in input ? "publish_artifact_version" : "publish_artifact",
      state: "output-error",
      input: { path: "work/review", ...input },
      errorText: "[SixbAgent] publish_artifact refused: there is nothing to publish.",
    },
  }
}

function render(node: ReactNode): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
  )
}

// What earlier threads hold: calls to the tools the Agent published with before `sixb artifacts`.
describe("what a turn published with a tool", () => {
  const parts: NormalizedPart[] = [
    publish("art_review0001", 1, "Q3 review draft"),
    { kind: "text", text: "Drafted it; tightening the numbers." },
    publish("art_brief00001", 1, "Board brief"),
    publish("art_review0001", 2, "Q3 review"),
    { kind: "text", text: "Both are ready." },
  ]

  test("is one row per artifact, at the last version the turn published", () => {
    expect(toolArtifacts(parts).map((artifact) => [artifact.artifactId, artifact.version])).toEqual(
      [
        ["art_review0001", 2],
        ["art_brief00001", 1],
      ]
    )

    const html = render(<AssistantBody parts={parts} />)
    expect(html).toContain('aria-label="Published in this response"')
    expect(html.match(/aria-label="Open /g)).toHaveLength(2)
    expect(html).toContain('aria-label="Open Q3 review"')
    // The turn created both, so each row says what it is, not which version.
    expect(toolArtifacts(parts).map((artifact) => artifact.created)).toEqual([true, true])
    expect(html).not.toContain("Q3 review draft")
    // The rows close the answer, after its text.
    expect(html.indexOf("Both are ready.")).toBeLessThan(html.indexOf("Published in this response"))
  })

  test("keeps every publish in the work, with its version, warnings, or refusal", () => {
    const warned: NormalizedTool = {
      toolName: "publish_artifact",
      state: "output-available",
      input: { title: "Q3 review" },
      output: {
        artifactId: "art_review0001",
        version: 3,
        kind: "document",
        title: "Q3 review",
        warnings: [{ code: "contrast", message: "Low contrast text.", part: "risks" }],
      },
    }
    const refused: NormalizedTool = {
      toolName: "publish_artifact",
      state: "output-error",
      input: { title: "Q3 review" },
      errorText:
        "[SixbAgentWorker] publish_artifact refused: document.md shows the image 'chart.svg', which is not one of the artifact's files.",
    }

    const published = render(<PublishArtifactToolView tool={warned} />)
    expect(published).toContain("Published Q3 review")
    expect(published).toContain("· v3")
    expect(published).toContain("risks: Low contrast text.")

    const failed = render(<PublishArtifactToolView tool={refused} />)
    expect(failed).toContain("Couldn&#x27;t publish Q3 review")
    expect(failed).toContain(
      "document.md shows the image &#x27;chart.svg&#x27;, which is not one of the artifact&#x27;s files."
    )
    expect(failed).not.toContain("[SixbAgentWorker]")
  })
})

describe("an artifact the Agent opens", () => {
  test("is a calm step once opened, and says why when it could not be", () => {
    const opened: NormalizedTool = {
      toolName: "open_artifact",
      state: "output-available",
      input: { id: "art_brief00001" },
      output: { artifactId: "art_brief00001", title: "Kick-off", readOnly: true },
    }
    const refused: NormalizedTool = {
      toolName: "open_artifact",
      state: "output-error",
      input: { id: "art_brief00001" },
      errorText:
        "[SixbAgent] open_artifact refused: there is no artifact 'art_brief00001' you can read.",
    }

    expect(render(builtInToolView(opened))).toContain("Opened Kick-off")
    const failed = render(builtInToolView(refused))
    expect(failed).toContain("Couldn&#x27;t open an artifact")
    expect(failed).toContain("there is no artifact &#x27;art_brief00001&#x27; you can read.")
    expect(failed).not.toContain("[SixbAgent]")
  })
})

describe("what a turn wrote to the current version", () => {
  test("is the turn's last write, by revision, and its row names no version", () => {
    // Reproduce by comparing writes by version: the version stays 2, so the first write stays.
    const parts = [
      update("art_review0001", 5, "Q3 review draft"),
      update("art_review0001", 7, "Q3 review"),
    ]
    expect(toolArtifacts(parts).map((artifact) => [artifact.title, artifact.revision])).toEqual([
      ["Q3 review", 7],
    ])
    expect(toolArtifacts(parts)[0]?.created).toBe(false)

    const row = render(
      <PublishArtifactToolView tool={(parts[1] as { tool: NormalizedTool }).tool} />
    )
    expect(row).toContain("Updated Q3 review")
    // The current version changes until someone creates it: its number says nothing yet.
    expect(row).not.toContain("· v2")
  })

  // Removal proof: read an update by its tool name alone in isUpdate; publish_artifact with an id
  // then reads as a new artifact, "Published".
  test("is an update when publish_artifact names the artifact by its id", () => {
    const tool = {
      ...(update("art_review0001", 3, "Q3 review") as { tool: NormalizedTool }).tool,
      toolName: "publish_artifact",
    }
    expect(toolArtifacts([{ kind: "tool", tool }])[0]?.created).toBe(false)
    expect(render(<PublishArtifactToolView tool={tool} />)).toContain("Updated Q3 review")
    // "null" for no id is a new artifact.
    const created = { ...tool, input: { id: "null", path: "work/review", title: "Q3 review" } }
    expect(toolArtifacts([{ kind: "tool", tool: created }])[0]?.created).toBe(true)
  })
})

describe("an artifact's rows across turns", () => {
  test("only the row of the version that is open reads as open", () => {
    // Reproduce by letting useIsOpen match on the artifact alone: both rows read as open.
    const html = render(
      <MemoryRouter>
        <ArtifactPanelRoot
          scopeKey="thread"
          routeTarget={{ type: "artifact", artifactId: "art_review0001", version: 3 }}
          onRouteTargetChange={() => {}}
        >
          <AssistantBody parts={[publish("art_review0001", 2, "Q3 review")]} />
          <AssistantBody parts={[publish("art_review0001", 3, "Q3 review")]} />
        </ArtifactPanelRoot>
      </MemoryRouter>
    )
    const pressed = [...html.matchAll(/aria-pressed="(true|false)"/g)].map((match) => match[1])
    expect(pressed).toEqual(["false", "true"])
  })
})

describe("what a turn's commands published", () => {
  const review = { id: "art_review0001", title: "Q3 review" }

  // Reproduce: read the rows from what the calls printed in AssistantBody; the piped publish then
  // shows nothing, and the pull shows a row.
  test("is what Sixb recorded, whatever the commands printed", () => {
    const { created: _created, ...pulled } = JSON.parse(publishOutput(review).stdout)
    const parts = [
      ran("sixb artifacts pull art_other00001 other", { stdout: `${JSON.stringify(pulled)}\n` }),
      ran("sixb artifacts publish review 2>/dev/null | jq -r .id", { stdout: "art_review0001\n" }),
    ]
    expect(render(<AssistantBody parts={parts} />)).not.toContain("Published in this response")

    const artifacts = [
      recorded(review),
      recorded({ id: "art_brief00001", title: "Board brief", revision: 4, created: false }),
    ]
    const html = render(<AssistantBody parts={parts} artifacts={artifacts} />)
    expect(html.match(/aria-label="Open /g)).toHaveLength(2)
    expect(html).toContain('aria-label="Open Q3 review"')
    expect(html).toContain('aria-label="Open Board brief"')
    // A revision names no version: the open one changes until someone creates it.
    expect(html).toContain(">Updated<")
  })

  test("names what they could not publish, until a later one does", () => {
    const refused = (command: string) =>
      ran(command, { stderr: '{"error":{"message":"document.md is missing."}}\n', exitCode: 1 })
    const first = refused("sixb artifacts publish work/review --kind document --title 'Q3 review'")

    expect(unpublishedTitles([first])).toEqual(["Q3 review"])
    expect(render(<AssistantBody parts={[first]} />)).toContain("Couldn&#x27;t publish Q3 review")
    expect(unpublishedTitles([first, publishRan("work/review", review)])).toEqual([])
    // Made again from another folder.
    expect(unpublishedTitles([first, publishRan("again", review)])).toEqual([])
    // Made again by a command that kept its result elsewhere.
    expect(unpublishedTitles([first, ran("sixb artifacts publish work/review > out")])).toEqual([])
    // A pipe ends as its last command does. Reproduce: read a failure by its exit code alone.
    const piped = ran("sixb artifacts publish work/review --title 'Q3 review' 2>&1 | head -20", {
      stdout: '{"error":{"message":"document.md is missing."}}\n',
    })
    expect(unpublishedTitles([piped])).toEqual(["Q3 review"])
    // Cut off while its check ran: it had published.
    const { stderr } = publishOutput(review)
    const cutOff = ran("sixb artifacts publish review", { stderr, exitCode: 137, timedOut: true })
    expect(unpublishedTitles([cutOff])).toEqual([])
    // A revision that failed after the first version still failed: its folder says which.
    expect(
      unpublishedTitles([
        publishRan("work/review", review),
        refused("cd work && sixb artifacts publish review"),
      ])
    ).toEqual(["Q3 review"])
  })

  // Guard proof: ignore `recorded` in unpublishedTitles; the row and "Couldn't publish" then show
  // the same artifact.
  test("trusts the record over a call that ended badly without saying why", () => {
    const publish = "sixb artifacts publish work/review --title 'Q3 review' >/dev/null 2>&1"
    const silent = ran(`${publish}; grep -q done log`, { exitCode: 1 })
    expect(unpublishedTitles([silent])).toEqual(["Q3 review"])

    const html = render(<AssistantBody parts={[silent]} artifacts={[recorded(review)]} />)
    expect(html).toContain('aria-label="Open Q3 review"')
    expect(html).not.toContain("Couldn&#x27;t publish")

    // Another one is no proof of this one, nor is an earlier version of what was refused since.
    const other = recorded({ id: "art_brief00001", title: "Board brief" })
    expect(unpublishedTitles([silent], [other])).toEqual(["Q3 review"])
    const refused = ran("sixb artifacts publish work/review --title 'Q3 review'", {
      stderr: '{"error":{"message":"document.md is missing."}}\n',
      exitCode: 1,
    })
    expect(unpublishedTitles([refused], [recorded(review)])).toEqual(["Q3 review"])
  })
})

describe("what a turn could not publish", () => {
  test("is said where the row would be, once the turn is over", () => {
    // Reproduce by dropping the NotPublished blocks from AssistantBody: only the work, collapsed,
    // would show the refusals, and the answer may still claim the deliverable is ready.
    const parts: NormalizedPart[] = [
      refused({ kind: "document", title: "Q3 review" }),
      refused({ kind: "document", title: "Q3 review" }),
      { kind: "text", text: "I prepared the Q3 review." },
    ]
    expect(render(<AssistantBody parts={parts} />)).toContain("Couldn&#x27;t publish Q3 review")
    expect(render(<AssistantBody parts={parts} live />)).not.toContain("Couldn&#x27;t publish")
    expect(unpublishedTitles(parts)).toEqual(["Q3 review"])
  })

  test("is only what no later publish replaced", () => {
    expect(
      unpublishedTitles([
        refused({ kind: "document", title: "Q3 review" }),
        publish("art_review0001", 1, "Q3 review"),
      ])
    ).toEqual([])
    // A revision that failed after the first version still failed.
    expect(
      unpublishedTitles([
        publish("art_review0001", 1, "Q3 review"),
        refused({ id: "art_review0001", title: "Q3 review, final" }),
      ])
    ).toEqual(["Q3 review, final"])
  })
})

interface CachedArtifact {
  readonly files?: GetArtifactVersionResponse["files"]
  readonly failed?: readonly string[]
  readonly outline?: GetArtifactVersionResponse["outline"]
}

/**
 * An artifact whose version 1 the cache already holds, as its large `card` or as the `row` of the
 * response that published it. The texts are read, and the `failed` paths could not be.
 */
function cached(
  shape: "card" | "row",
  kind: "document" | "sheet" | "file",
  texts: Record<string, string>,
  options: CachedArtifact = {}
): string {
  const artifactId = "art_preview001"
  const queryClient = new QueryClient({
    // A failed read stays failed, as it is once the card's own attempt has failed.
    defaultOptions: {
      queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY, retryOnMount: false },
    },
  })
  const files = options.files ?? textFiles(texts)
  const version = artifactVersion({
    artifactId,
    title: "Q3 numbers",
    entry:
      kind === "sheet"
        ? "workbook.json"
        : kind === "document"
          ? "document.md"
          : (files[0]?.path ?? ""),
    files,
    outline:
      options.outline ??
      (kind === "sheet"
        ? { kind, sheets: [{ name: "Summary", rows: 2, columns: [] }], charts: [] }
        : kind === "document"
          ? { kind, headings: [] }
          : { kind, mediaType: files[0]?.file.mediaType ?? "" }),
  })
  seedVersion(queryClient, version, texts)
  for (const path of options.failed ?? []) failFileText(queryClient, version, path)
  const parts: NormalizedPart[] = [
    {
      kind: "tool",
      tool: {
        toolName: "publish_artifact",
        state: "output-available",
        input: { title: "Q3 numbers" },
        output: { artifactId, version: 1, kind, title: "Q3 numbers", warnings: [] },
      },
    },
  ]
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      {shape === "card" ? (
        <ArtifactCardFace kind={kind} title="Q3 numbers" version={version} loading={false} />
      ) : (
        <AssistantBody parts={parts} />
      )}
    </QueryClientProvider>
  )
}

describe("an artifact's row", () => {
  const row = cached.bind(null, "row")

  test("draws a document from its outline, without fetching the document", () => {
    // Reproduce by titling the thumbnail from the document's text: a document that did not load
    // shows its artifact's title.
    const html = row(
      "document",
      { "document.md": "" },
      {
        failed: ["document.md"],
        outline: {
          kind: "document",
          headings: [
            { depth: 1, text: "Northwind renewal", slug: "northwind-renewal" },
            { depth: 2, text: "Risks", slug: "risks" },
          ],
        },
      }
    )
    expect(html).toContain(">Northwind renewal<")
    expect(html).toContain(">Q3 numbers<")
    expect(html).toContain(">Document<")
  })

  test("draws a sheet's chart, and says how many there are", () => {
    const html = row(
      "sheet",
      {
        "workbook.json": JSON.stringify({
          sheets: [{ name: "Spend", columns: {} }],
          charts: [{ name: "spend", type: "pie", sheet: "Spend", x: "Part", y: "Cost" }],
        }),
        "sheets/Spend.csv": "Part,Cost\nMotors,30\nFilters,10\n",
      },
      {
        outline: {
          kind: "sheet",
          sheets: [{ name: "Spend", rows: 2, columns: [] }],
          charts: ["spend"],
        },
      }
    )
    expect(html.match(/<circle /g)).toHaveLength(2)
    // A donut's legend needs room to be read. Reproduce by leaving `legend` on in WorkbookFace.
    expect(html).not.toContain("Motors")
    expect(html).toContain(">Sheet · 1 chart<")
  })

  test("stops loading when a file is too large to read or did not load, and shows its format", () => {
    // Reproduce by showing the pulsing lines whenever the text is missing: the row pulses for good.
    const html = row(
      "file",
      {},
      { files: textFiles({ "notes.txt": "Call the depot." }), failed: ["notes.txt"] }
    )
    expect(html).not.toContain("animate-pulse")
    expect(html).toContain(">txt<")
    expect(html).toContain(">TXT<")
  })

  test("links to the artifact's page where there is no panel to open it in", () => {
    expect(row("document", { "document.md": "# Q3" })).toMatch(
      /<a href="[^"]*art_preview001[^"]*"[^>]*aria-label="Open Q3 numbers"/
    )
  })
})

describe("an artifact card's preview", () => {
  const card = cached.bind(null, "card")

  test("shows a sheet's first rows, formatted for a glance", () => {
    const html = card("sheet", {
      "workbook.json": JSON.stringify({
        sheets: [{ name: "Summary", columns: { Revenue: "currency", Margin: "percent" } }],
      }),
      "sheets/Summary.csv":
        "Quarter,Notes,Revenue,Margin\nQ4 2025,Renewals,4120000,0.269\nQ3 2026,Enterprise,5560000,0.351\n",
    })
    expect(html).toContain(">Quarter<")
    expect(html).toContain(">$4.12M<")
    expect(html).toContain(">35.1%<")
    // Notes is text, and the preview has room for three columns: the numbers win. Reproduce by
    // taking the first three columns in previewColumns: Notes shows, and Margin does not.
    expect(html).not.toContain(">Renewals<")
    expect(html).toContain(">Sheet · 2 rows<")
  })

  test("draws a sheet's chart from every row, and gives its last value", () => {
    // A year of rows runs past what a table preview reads. Reproduce by building the chart's model
    // from tableStart: the chart stops at row 233, and its latest value reads 1,233.
    const csv = [
      "Day,Visits",
      ...Array.from({ length: 365 }, (_, day) => `${day + 1},${1001 + day}`),
    ]
    const html = card("sheet", {
      "workbook.json": JSON.stringify({
        sheets: [{ name: "Daily", columns: { Visits: "number" } }],
        charts: [{ name: "visits", type: "line", sheet: "Daily", x: "Day", y: "Visits" }],
      }),
      "sheets/Daily.csv": `${csv.join("\n")}\n`,
    })
    expect(html).toContain(">1,365<")
    const points = /<polyline points="([^"]*)"/.exec(html)?.[1]?.split(" ")
    expect(points).toHaveLength(365)
  })

  test("shows a file as its format when its text is too large to preview or did not load", () => {
    // Reproduce by keying the skeleton's pulse on the text alone, as before: neither file is ever
    // read, so both cards pulse for good.
    const tooLarge = card(
      "file",
      {},
      {
        files: [
          {
            path: "export.csv",
            file: {
              blobId: "blob-0",
              digest: `sha256:${"0".repeat(64)}`,
              sizeBytes: 6 * 1024 * 1024,
              mediaType: "text/csv",
            },
          },
        ],
      }
    )
    expect(tooLarge).not.toContain("animate-pulse")
    expect(tooLarge).toContain(">export.csv<")
    expect(tooLarge).toContain(">6 MB<")

    const failed = card(
      "file",
      {},
      { files: textFiles({ "notes.txt": "Call the depot." }), failed: ["notes.txt"] }
    )
    expect(failed).not.toContain("animate-pulse")
    expect(failed).toContain(">notes.txt<")
  })

  test("reads a file artifact named theme.json as the file, not as its theme", () => {
    // Reproduce by applying useArtifactTheme to every kind in VersionPreview: the card turns dark.
    const html = card("file", { "theme.json": '{ "mode": "dark" }' })
    expect(html).toContain("mode")
    expect(html).not.toContain("text-card-foreground dark")
  })

  test("sets a document's title and lede", () => {
    const html = card("document", {
      "document.md":
        "# Q3 report\n\nRevenue grew **18%** on [renewals](#renewals).\n\n## Revenue\n",
    })
    expect(html).toContain(">Q3 report<")
    expect(html).toContain(">Revenue grew 18% on renewals.<")
  })

  test("reads a document's opening as its page does", () => {
    expect(documentOpening("Intro\n\n# Title\n\nThe lede,\nwrapped.\n\nMore.")).toEqual({
      title: "Title",
      lede: "The lede, wrapped.",
    })
    // A lede may open in bold, the way the Agent writes a report's front matter. Reproduce by
    // letting a leading `*` end the lede, as a list marker would: the preview is only the title.
    expect(
      documentOpening("# Q3 review\n\n**Northline**  \n**Period:** July to September\\\nEnd.")
    ).toEqual({ title: "Q3 review", lede: "Northline Period: July to September End." })
    // What follows the title is the lede only when it is a paragraph.
    expect(documentOpening("# Title\n\n![Chart](chart.svg)\n\nText.")).toEqual({ title: "Title" })
    expect(documentOpening("# Title\n\n- one\n- two")).toEqual({ title: "Title" })
    expect(documentOpening("No heading at all.")).toEqual({})
  })

  test("keeps the column naming each row, then numbers, in the sheet's order", () => {
    const model = (csv: string) => fileSheetModel("table.csv", parseCsv(csv))
    expect(previewColumns(model("Part,SKU,Category,On hand,Cost\nA,B,C,1,2\n"))).toEqual([0, 3, 4])
    expect(previewColumns(model("Region,Visits,Owner,Notes\nNorth,1,Ana,x\n"))).toEqual([0, 1, 2])
    expect(previewColumns(model("Name\nA\n"))).toEqual([0])
  })
})

describe("an artifact a turn revised", () => {
  const version = (
    outline: GetArtifactVersionResponse["outline"],
    files: GetArtifactVersionResponse["files"] = [],
    entry = "workbook.json"
  ) => artifactVersion({ artifactId: "art_preview001", title: "Q3 numbers", entry, files, outline })
  const sheets = (names: string[], charts: string[] = []) =>
    version({
      kind: "sheet",
      sheets: names.map((name) => ({ name, rows: 4, columns: [] })),
      charts,
    })
  const sections = (names: string[]) =>
    version({
      kind: "document",
      headings: [
        { depth: 1, text: "Q3 review", slug: "q3-review" },
        ...names.map((name) => ({ depth: 2, text: name, slug: name.toLowerCase() })),
      ],
    })

  test("is a row that says which version it is", () => {
    const parts = [
      publish("art_review0001", 1, "Q3 review"),
      publish("art_review0001", 3, "Q3 review"),
    ]
    expect(toolArtifacts(parts)[0]?.created).toBe(true)
    const revision = [publish("art_review0001", 3, "Q3 review")]
    expect(toolArtifacts(revision)[0]?.created).toBe(false)
    const html = render(<AssistantBody parts={revision} />)
    expect(html).toContain(">Version 3<")
    expect(html).toContain('aria-label="Open Q3 review"')
  })

  test("says what the turn changed: its restore point against what it left", () => {
    // Reproduce by comparing the version with the one before it: version 1 is not this turn's, and
    // nothing is said.
    const queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
    const artifactId = "art_preview001"
    const before = sheets(["Overview"])
    const after = { ...sheets(["Overview", "Charts"]), version: 2, revision: 7, frozen: false }
    queries.setQueryData(listArtifactRestorePointsQueryKey({ path: { artifactId } }), {
      restorePoints: [
        {
          artifactId,
          revision: 5,
          version: 2,
          frozen: false,
          title: "Q3 numbers",
          author: { type: "user", id: "user-1" },
          updatedAt: "2026-10-02T12:00:00.000Z",
          reason: "turn",
          turnRunId: "run_2",
          createdAt: "2026-10-02T12:05:00.000Z",
        },
      ],
    })
    queries.setQueryData(
      getArtifactVersionQueryKey({ path: { artifactId, version: "r5" } }),
      before
    )
    queries.setQueryData(getArtifactVersionQueryKey({ path: { artifactId, version: "2" } }), after)
    queries.setQueryData(getArtifactVersionQueryKey({ path: { artifactId, version: "1" } }), {
      ...sheets(["Overview", "Charts"]),
    })

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queries}>
        <AssistantBody parts={[update(artifactId, 7, "Q3 numbers")]} runId="run_2" />
      </QueryClientProvider>
    )
    expect(html).toContain(">Added Charts<")
  })

  test("says all of what a turn changed when someone edited between its writes", () => {
    // Reproduce by taking the point right after the turn's own in useTurnChange: only what the
    // turn's first write changed is compared, which left the sheets as they were.
    const queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
    const artifactId = "art_preview001"
    const point = (revision: number, more: { reason: "turn" | "edit"; turnRunId?: string }) => ({
      artifactId,
      revision,
      version: 2,
      frozen: false,
      title: "Q3 numbers",
      author: { type: "user" as const, id: "user-1" },
      updatedAt: "2026-10-02T12:00:00.000Z",
      createdAt: "2026-10-02T12:05:00.000Z",
      ...more,
    })
    queries.setQueryData(listArtifactRestorePointsQueryKey({ path: { artifactId } }), {
      restorePoints: [
        point(6, { reason: "edit" }),
        point(5, { reason: "turn", turnRunId: "run_2" }),
      ],
    })
    for (const [ref, sheet] of [
      ["r5", sheets(["Overview"])],
      ["r6", sheets(["Overview"])],
      ["2", { ...sheets(["Overview", "Charts"]), version: 2, revision: 8, frozen: false }],
    ] as const) {
      queries.setQueryData(
        getArtifactVersionQueryKey({ path: { artifactId, version: ref } }),
        sheet
      )
    }

    const html = renderToStaticMarkup(
      <QueryClientProvider client={queries}>
        <AssistantBody parts={[update(artifactId, 8, "Q3 numbers")]} runId="run_2" />
      </QueryClientProvider>
    )
    expect(html).toContain(">Added Charts<")
  })

  test("says what its version added and removed, read from the structure", () => {
    expect(
      versionChanges(
        sheets(["Overview", "Cases"]),
        sheets(["Overview", "Cases", "Charts"], ["a", "b", "c"]),
        artifactsEn
      )
    ).toEqual(["Added Charts", "Added 3 charts"])
    expect(versionChanges(sheets(["A", "B", "C"]), sheets(["A"]), artifactsEn)).toEqual([
      "Removed 2 sheets",
    ])
    expect(
      versionChanges(
        sections(["Summary", "Risks"]),
        sections(["Summary", "Visuals", "Exposure"]),
        artifactsEn
      )
    ).toEqual(["Added 2 sections", "Removed Risks"])
    // Edits inside a section leave the structure as it was.
    expect(versionChanges(sections(["Summary"]), sections(["Summary"]), artifactsEn)).toEqual([])
  })

  test("says one thing about an artifact in its row", () => {
    expect(versionGlance(sheets(["Overview", "Cases"], ["a"]), artifactsEn)).toBe("Sheet · 1 chart")
    expect(versionGlance(sheets(["Overview", "Cases"]), artifactsEn)).toBe("Sheet · 2 sheets")
    expect(versionGlance(sheets(["Overview"]), artifactsEn)).toBe("Sheet · 4 rows")
    expect(versionGlance(sheets(["Overview"]), artifactsFr)).toBe("Feuille · 4 lignes")
    expect(versionGlance(sections(["Summary", "Risks"]), artifactsEn)).toBe("Document")
    expect(versionGlance(version({ kind: "slides", slides: [{}, {}] }), artifactsEn)).toBe(
      "Slides · 2 slides"
    )
    expect(versionGlance(version({ kind: "canvas", items: [] }), artifactsEn)).toBe("Canvas")
    expect(
      versionGlance(version({ kind: "file", mediaType: "" }, [], "notes.md"), artifactsEn)
    ).toBe("MD")
  })

  test("describes what an artifact holds by its kind", () => {
    expect(versionSummary(sheets(["Overview", "Cases"], ["a"]), artifactsEn, "en")).toBe(
      "Sheet · 2 sheets · 1 chart"
    )
    expect(versionSummary(sheets(["Overview"]), artifactsEn, "en")).toBe("Sheet · 4 rows")
    expect(versionSummary(sections(["Summary", "Risks"]), artifactsEn, "en")).toBe(
      "Document · 2 sections"
    )
    const pdf = version(
      { kind: "file", mediaType: "application/pdf" },
      [
        {
          path: "report.pdf",
          file: {
            blobId: "b",
            digest: `sha256:${"0".repeat(64)}`,
            sizeBytes: 24_576,
            mediaType: "application/pdf",
          },
        },
      ],
      "report.pdf"
    )
    expect(versionSummary(pdf, artifactsEn, "en")).toBe("PDF · 24 KB")
  })
})
