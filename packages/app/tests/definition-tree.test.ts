import { expect, test } from "bun:test"
import {
  definitionTree,
  folderPath,
  shortName,
  type TreeFolder,
  type TreeRow,
} from "../src/pages/console/definitions/tree"

interface Item {
  readonly id: string
  readonly folder?: string
}

const syncs: readonly Item[] = [
  { id: "sync-github-labels", folder: "github" },
  { id: "sync-github-commits", folder: "github" },
  { id: "sync-gmail-messages", folder: "google/gmail" },
  { id: "sync-gmail-receipts", folder: "google/gmail" },
  { id: "sync-google-calendars", folder: "google" },
  { id: "sync-frankfurter-usd-rates", folder: "frankfurter" },
  { id: "digest", folder: "reports/digest" },
  { id: "orders" },
]

/** `v github` for a folder, then what it holds, a level in. */
function drawn(branch: {
  readonly folders: readonly TreeFolder<Item>[]
  readonly rows: readonly TreeRow<Item>[]
}): readonly string[] {
  return [
    ...branch.folders.flatMap((folder) => [
      `v ${folder.name} ${folder.all.length}`,
      ...drawn(folder).map((line) => `  ${line}`),
    ]),
    ...branch.rows.map((row) => (row.within ? `${row.within} / ${row.name}` : row.name)),
  ]
}

test("folders come first, each with what it holds, and a folder of one is one row", () => {
  expect(drawn(definitionTree(syncs, "sync"))).toEqual([
    "v github 2",
    "  commits",
    "  labels",
    "v google 3",
    "  v gmail 2",
    "    messages",
    "    receipts",
    "  calendars",
    "frankfurter / usd-rates",
    "orders",
    // Its own folder says no more than its name.
    "reports / digest",
  ])
})

test("a row shown away from its folders says which it is in", () => {
  const google = definitionTree(syncs, "sync").folders[1]
  const paths = google?.all.map((row) => [folderPath(row, "google"), row.name])
  expect(paths).toEqual([
    ["gmail", "messages"],
    ["gmail", "receipts"],
    ["", "calendars"],
  ])
})

test("a name leaves out its kind and its folders, and is never left empty", () => {
  const short = (id: string, folder?: string) => shortName({ id, folder }, "sync")

  expect(short("sync-github-pull-requests", "github")).toBe("pull-requests")
  expect(short("mercury.raw_customers", "mercury")).toBe("raw_customers")
  expect(short("sync-business-quotes", "business-system")).toBe("quotes")
  expect(short("sync-controls-alarms", "building-controls")).toBe("alarms")
  expect(short("githubber", "github")).toBe("githubber")
  expect(short("sync-", "github")).toBe("sync-")
  expect(short("sync-all")).toBe("all")
  expect(short("read-mail-thread", "mail/read-mail-thread")).toBe("read-mail-thread")
})
