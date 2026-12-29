import { describe, expect, test } from "bun:test"
import {
  type BashIntent,
  classifyCommand,
  coerceBashInput,
  coerceBashOutput,
  commandPreview,
  commandTimeout,
  describeBash,
  foundConversations,
  modelMedia,
} from "../src/agent/bash/interpret"
import { conversationLines } from "../src/agent/bash/renderers"
import { fr } from "../src/agent/i18n/fr"
import { publishOutput, ran } from "./helpers/published"

function output(stdout: string, exitCode = 0) {
  return coerceBashOutput({
    exitCode,
    stdout,
    stderr: "",
    durationMs: 35,
    stdoutTruncated: false,
    stderrTruncated: false,
  })
}

describe("classifyCommand", () => {
  test("classifies every supported CLI operation from its fixed command path", () => {
    const cases = {
      "sixb status": "status",
      "sixb doctor": "status",
      "sixb context": "context",
      "sixb project show": "project.show",
      "sixb ontology list": "ontology.list",
      "sixb ontology get Customer": "ontology.get",
      "sixb objects inspect Customer cust-1": "objects.inspect",
      "sixb objects list --type Customer": "objects.list",
      "sixb objects get Customer cust-1": "objects.get",
      "sixb objects search acme": "objects.search",
      "sixb objects query --file query.json": "objects.query",
      "sixb objects count --file query.json": "objects.count",
      "sixb objects exists --file query.json": "objects.exists",
      "sixb objects facets --file query.json": "objects.facets",
      "sixb objects links Customer cust-1": "objects.links",
      "sixb telemetry latest Device fan-1 rpm": "telemetry.latest",
      "sixb telemetry history Device fan-1 rpm": "telemetry.history",
      "sixb telemetry query --file telemetry.json": "telemetry.query",
      "sixb actions list": "actions.list",
      "sixb actions get archiveCustomer": "actions.get",
      "sixb actions request archiveCustomer": "actions.request",
      "sixb action-runs list": "action-runs.list",
      "sixb action-runs get run-1": "action-runs.get",
      "sixb files upload report.pdf": "files.upload",
      "sixb files download action-run run-1 --path /result --output result.json": "files.download",
      "sixb workflows list": "workflows.list",
      "sixb workflows get renewCustomer": "workflows.get",
      "sixb workflows start renewCustomer": "workflows.start",
      "sixb workflow-runs list": "workflow-runs.list",
      "sixb workflow-runs get run-2": "workflow-runs.get",
      "sixb datasets rows orders --limit 50": "datasets.rows",
      "sixb sync-runs list --sync crm": "sync-runs.list",
      "sixb pipeline-runs get run-3": "pipeline-runs.get",
      "sixb models list --kind image": "models.list",
      "sixb models get bfl/flux-3-image-klein": "models.get",
      'sixb models text "Status?"': "models.text",
      'sixb models image "a van" --output out/van.png': "models.image",
      'sixb models speech "Hello." --output out/hello.mp3': "models.speech",
      "sixb models transcribe call.m4a": "models.transcribe",
      "sixb models calls files call_1": "models.calls",
      "sixb api get /api/project": "api.get",
      "sixb api post /api/custom --file body.json": "api.post",
      'sixb memory save user -m "Prefers bullets"': "memory.save",
      "sixb memory pull": "memory.pull",
    } as const

    for (const [command, expected] of Object.entries(cases)) {
      const intent = classifyCommand(command)
      expect(intent.kind).toBe("sixb")
      if (intent.kind === "sixb") expect(intent.command).toBe(expected)
    }
  })

  test.each<[string, string, BashIntent]>([
    [
      "tokenizes quoted opaque object ids without interpreting their path characters",
      `sixb objects get RepositoryIssue 'github:issue:sixb-ai/sixb#297'`,
      {
        kind: "sixb",
        command: "objects.get",
        args: ["RepositoryIssue", "github:issue:sixb-ai/sixb#297"],
      },
    ],
    [
      "recognizes an installed CLI by basename",
      "/opt/sixb/bin/sixb ontology list",
      { kind: "sixb", command: "ontology.list", args: [] },
    ],
    [
      "recognizes CLI commands after ordinary environment setup",
      "SIXB_DEBUG=1 sixb ontology list",
      { kind: "sixb", command: "ontology.list", args: [] },
    ],
    [
      "recognizes CLI commands after env",
      "env SIXB_DEBUG=1 sixb objects list --type Customer",
      { kind: "sixb", command: "objects.list", args: ["--type", "Customer"] },
    ],
    [
      "separates help from query execution",
      "sixb objects query --help",
      { kind: "sixb", command: "help", args: ["objects", "query"] },
    ],
    [
      "separates copyable query examples from query execution",
      "sixb objects query --example incoming",
      { kind: "sixb", command: "objects.query-example", args: ["--example", "incoming"] },
    ],
    [
      "treats help as an argument outside command positions",
      "sixb objects get Customer help",
      { kind: "sixb", command: "objects.get", args: ["Customer", "help"] },
    ],
    [
      "treats help as an option value outside command positions",
      "sixb objects query --file help",
      { kind: "sixb", command: "objects.query", args: ["--file", "help"] },
    ],
    [
      "keeps unknown Sixb operations recognizable without guessing their meaning",
      "sixb objects future --value x",
      { kind: "sixb", command: "unknown", args: ["objects", "future", "--value", "x"] },
    ],
    [
      "classifies a skill read with its skill name",
      `cat "$SIXB_SKILLS_DIR/sixb/SKILL.md"`,
      { kind: "read-skill", skillName: "sixb", reference: undefined },
    ],
    [
      "classifies a skill read with its reference",
      "cat /tmp/sandbox/.sixb/agent/skills/sixb/references/query-ir.md",
      { kind: "read-skill", skillName: "sixb", reference: "query-ir.md" },
    ],
    [
      "classifies a relative skill-path read",
      "cat skills/sixb/references/query-ir.md",
      { kind: "read-skill", skillName: "sixb", reference: "query-ir.md" },
    ],
    [
      "does not mistake a skill path in an argument for a skill read",
      "echo cat skills/sixb/references/query-ir.md",
      { kind: "generic", command: "echo cat skills/sixb/references/query-ir.md" },
    ],
    [
      "falls back to generic for plain commands",
      "ls -la /workspace",
      { kind: "generic", command: "ls -la /workspace" },
    ],
    [
      "falls back to generic for legacy curl commands",
      `curl -sS "$SIXB_API_URL/api/object-types"`,
      { kind: "generic", command: `curl -sS "$SIXB_API_URL/api/object-types"` },
    ],
    [
      "keeps the meaningful intent when commands are combined",
      "sixb ontology list | jq .",
      {
        kind: "compound",
        primary: { kind: "sixb", command: "ontology.list", args: [] },
        stepCount: 2,
      },
    ],
    [
      "does not split operators inside quotes",
      `echo "one && two"`,
      { kind: "generic", command: `echo "one && two"` },
    ],
    [
      "does not split operators inside heredocs",
      `cat > output.html <<'HTML'\n<script>ready && render()</script>\nHTML`,
      {
        kind: "generic",
        command: `cat > output.html <<'HTML'\n<script>ready && render()</script>\nHTML`,
      },
    ],
  ])("%s", (_reason, command, expected) => {
    expect(classifyCommand(command)).toEqual(expected)
  })
})

describe("describeBash", () => {
  test("describes help as checking project capabilities without CLI terminology", () => {
    const root = describeBash({ kind: "sixb", command: "help", args: [] }, null)
    const objects = describeBash(
      { kind: "sixb", command: "help", args: ["objects", "query"] },
      null
    )

    expect(root.title).toBe("Checked available project operations")
    expect(root.runningTitle).toBe("Checking available project operations")
    expect(objects.title).toBe("Checked how to work with project data")
    expect(objects.runningTitle).toBe("Checking how to work with project data")
    expect(`${root.title} ${objects.title}`).not.toContain("CLI")
  })

  test("keeps an unknown generic command out of the collapsed activity line", () => {
    const description = describeBash({ kind: "generic", command: "uname -a" }, output("files"))

    expect(description.title).toBe("Ran a command")
    expect(description.runningTitle).toBe("Running a command")
    expect(description.detail).toBeUndefined()
  })

  test("describes a generated file by intent instead of exposing its payload", () => {
    const html = describeBash(
      classifyCommand(
        `cat > "$SIXB_OUTPUT_PATH" <<'HTML'\n<!DOCTYPE html>\n<html>\n<body>Hi</body>\n</html>\nHTML`
      ),
      null
    )
    expect(html.title).toBe("Created an HTML file")
    expect(html.runningTitle).toBe("Creating an HTML file")
    expect(html.detail).toBeUndefined()
  })

  test.each([
    // Combined commands keep the meaningful step, including a fallback branch.
    ["cd packages/core && bun test tests", "Running tests"],
    ["bun test || echo failed", "Running tests"],
    ["uname -a && date", "Running 2 steps"],
    ["find packages | head -n 20", "Inspecting files"],
    // Operators inside quotes and heredocs do not split the command.
    [`printf '%s' 'one && two' && pwd`, "Checking the workspace location"],
    [
      `cat > output.html <<'HTML'\n<script>ready && render()</script>\nHTML`,
      "Creating an HTML file",
    ],
    // Common generic commands are described by intent.
    ["bun test packages/core/tests", "Running tests"],
    ["rg -n Customer packages", "Searching files"],
    ["ls -la /workspace", "Inspecting files"],
    ["find packages -name '*.ts'", "Inspecting files"],
    ["pwd", "Checking the workspace location"],
    ["head -n 20 README.md", "Reading a file"],
    ["TEST_MODE=1 bun test", "Running tests"],
    // Generic commands are classified by executable, not by words in their arguments.
    ["echo bun test", "Running a command"],
    ["echo ls packages", "Running a command"],
    ["echo head README.md", "Running a command"],
    [`echo "cat > report.txt"`, "Running a command"],
    ["(bun test || true)", "Running a command"],
  ])("describes `%s` as %s", (command, runningTitle) => {
    expect(describeBash(classifyCommand(command), null).runningTitle).toBe(runningTitle)
  })

  // Guard proof: drop the data groups from CLI_COMMANDS; these read "Ran a Sixb command".
  test("names what the agent read from datasets, syncs and pipelines", () => {
    const title = (command: string) => describeBash(classifyCommand(command), null).title
    expect(title("sixb datasets rows customer_orders --limit 50")).toBe(
      "Read rows of the customer orders dataset"
    )
    expect(title("sixb syncs get crm")).toBe("Inspected the crm sync")
    expect(title("sixb pipeline-runs list --pipeline daily")).toBe("Listed pipeline runs")
  })

  // Guard proof: drop the `history` branch from classifySixbCommand; these read "Checked
  // available project operations".
  test("names what the agent read from its earlier conversation", () => {
    const described = (command: string) => describeBash(classifyCommand(command), null)

    expect(described("sixb history").title).toBe("Read the earlier conversation")
    expect(described("sixb history --offset 20 --limit 10").title).toBe(
      "Read the earlier conversation"
    )

    const message = described("sixb history 12")
    expect(message.icon).toBe("transcript")
    expect(message.title).toBe("Read message 12")
    expect(message.runningTitle).toBe("Reading message 12")
  })

  // Guard proof: drop the `search` branch or the `--thread` check from classifySixbCommand and
  // describeSixb; a search reads "Read message search", another conversation "Read message 4".
  test("names a search of earlier conversations, and reading one, in the user's words", () => {
    const search = describeBash(
      classifyCommand('sixb history search "reminder for late invoices" --since 2026-11-01'),
      output("2 earlier conversations found, the closest first.")
    )
    expect(search).toEqual({
      icon: "conversations",
      title: "Searched your earlier conversations",
      runningTitle: "Searching your earlier conversations",
      detail: "“reminder for late invoices”",
    })
    expect(
      describeBash(classifyCommand("sixb history search late invoices"), null, fr)
    ).toMatchObject({
      title: "Recherche effectuée dans vos conversations précédentes",
      runningTitle: "Recherche dans vos conversations précédentes",
      detail: "« late invoices »",
    })

    const described = (command: string) => describeBash(classifyCommand(command), null)
    expect(described("sixb history --thread thr_1 4")).toMatchObject({
      title: "Read message 4 of an earlier conversation",
      runningTitle: "Reading message 4 of an earlier conversation",
    })
    expect(described("sixb history --thread=thr_1 --offset 20").title).toBe(
      "Read an earlier conversation"
    )
    expect(described("sixb history --offset 20").title).toBe("Read the earlier conversation")

    expect(described("sixb threads search late invoices").title).toBe(
      "Searched your earlier conversations"
    )
    expect(described("sixb threads messages thr_1 --seq 4").title).toBe(
      "Read message 4 of an earlier conversation"
    )
    expect(described("sixb threads messages thr_1 --offset 20").title).toBe(
      "Read an earlier conversation"
    )
    expect(described("sixb threads messages --offset 20").title).toBe(
      "Read the earlier conversation"
    )
    // Listing threads or their runs reads no conversation: a plain command row.
    for (const command of ["list", "get thr_1", "runs thr_1", "approvals thr_1"]) {
      expect(described(`sixb threads ${command}`).icon).toBe("terminal")
    }
  })

  // Guard proof: return null from pagedHistoryCommand; the piped search becomes a compound step,
  // whose view is the raw command and its output.
  test("shows a search piped into head as the search itself", () => {
    expect(classifyCommand(`sixb history search "quote email" 2>&1 | head -50`)).toEqual({
      kind: "sixb",
      command: "history.search",
      args: ["quote email"],
    })
    expect(classifyCommand("sixb history --thread thr_1 | tail -20")).toMatchObject({
      kind: "sixb",
      command: "history",
    })
    expect(classifyCommand(`sixb threads search "quote email" 2>&1 | head -50`)).toEqual({
      kind: "sixb",
      command: "threads.search",
      args: ["quote email"],
    })
    expect(classifyCommand("sixb threads messages thr_1 | tail -20")).toMatchObject({
      kind: "sixb",
      command: "threads.messages",
    })

    // Anything else in the pipe changes the text, so the step stays a compound one.
    expect(classifyCommand(`sixb history search "quote" | grep Q-879`).kind).toBe("compound")
    expect(classifyCommand("sixb objects list Quote | head -5").kind).toBe("compound")
  })

  // Guard proof: return null from foundConversations; the step then shows the raw listing.
  test("reads the conversations a search found from the text the Agent reads", () => {
    const listing = [
      "2 earlier conversations found, the closest first.",
      "",
      '── thread_acme · "Reminder · Acme"',
      "started 2026-11-20T15:04Z · last message 2026-11-21T09:10Z · shared",
      "  #3 · 2026-11-20T15:04Z · Request: Draft a reminder for invoice 1042. Answer: Done.",
      '    Published: "Acme reminder" (artifact:art_1)',
      "    Read it: sixb threads messages thread_acme --offset 2 --limit 4",
      "",
      "── thread_q3 · untitled",
      "started 2026-11-12T08:00Z",
      "  #1 · 2026-11-12T08:00Z · Summarize Q3.",
      "    Read it: sixb threads messages thread_q3 --offset 0 --limit 2",
      "",
      "A whole conversation: sixb threads messages <id>.",
    ].join("\n")

    expect(foundConversations(listing)).toEqual([
      {
        id: "thread_acme",
        title: "Reminder · Acme",
        at: "2026-11-21T09:10Z",
        shared: true,
        asked: "Draft a reminder for invoice 1042.",
      },
      { id: "thread_q3", at: "2026-11-12T08:00Z", shared: false },
    ])
    expect(foundConversations("No earlier conversation matches.\n")).toEqual([])
    expect(foundConversations('{"error":"unexpected"}')).toBeNull()
  })

  // Guard proof: return both lines from conversationLines; a title cut from the request repeats it.
  test("names a conversation by its request alone when its title only cuts it short", () => {
    expect(
      conversationLines({
        title: "Draft a short, warm email to the customer whose quote is ...",
        asked: "Draft a short, warm email to the customer whose quote is waiting on approval",
      })
    ).toEqual({
      title: "Draft a short, warm email to the customer whose quote is waiting on approval",
    })
    expect(conversationLines({ title: "Acme renewal", asked: "Draft the reminder" })).toEqual({
      title: "Acme renewal",
      asked: "Draft the reminder",
    })
  })

  // Guard proof: name the dataset from intent.args[0] again; it reads "the limit dataset".
  test("names the dataset when an option comes before its id", () => {
    const { title } = describeBash(
      classifyCommand("sixb datasets rows --limit 2 customer_orders"),
      null
    )
    expect(title).toBe("Read rows of the customer orders dataset")
  })

  // Guard proof: read the status from the output's root again; neither run shows one.
  test("shows the status of a pipeline or workflow run from its detail", () => {
    const pipelineRun = describeBash(
      classifyCommand("sixb pipeline-runs get run-3"),
      output('{"run":{"id":"run-3","status":"succeeded"},"steps":[]}')
    )
    const workflowRun = describeBash(
      classifyCommand("sixb workflow-runs get run-2"),
      output('{"run":{"id":"run-2","status":"failed"},"nodes":[]}')
    )
    expect(pipelineRun.detail).toBe("succeeded")
    expect(workflowRun.detail).toBe("failed")
  })

  // On a branch, the step says the writeback was simulated. Guard proof: drop it from
  // `actionRunDetail`; the run reads as the subject alone.
  test("says an action run's writeback was simulated on a branch", () => {
    const request = (run: string) =>
      describeBash(classifyCommand("sixb actions request dispatchWorkOrder"), output(run)).detail
    const subject = '"subject":{"kind":"object","objectTypeId":"ServiceCase","primaryId":"sc-1"}'

    expect(request(`{"status":"succeeded",${subject},"writeback":{"status":"simulated"}}`)).toBe(
      "service case sc-1 · simulated writeback"
    )
    expect(request(`{"status":"succeeded",${subject},"writeback":{"status":"succeeded"}}`)).toBe(
      "service case sc-1"
    )
  })

  test("says what a memory save remembered, and when it saved nothing", () => {
    const intent = classifyCommand('sixb memory save user -m "Prefers short bullet summaries"')
    const saved = describeBash(
      intent,
      output('{"repo":"user","saved":true,"revision":4,"changed":["MEMORY.md"]}')
    )
    expect(saved).toEqual({
      icon: "memory",
      title: "Saved to memory",
      runningTitle: "Saving to memory",
      detail: "Prefers short bullet summaries",
    })
    expect(describeBash(intent, output('{"repo":"user","saved":false,"changed":[]}')).title).toBe(
      "Checked memory"
    )
    expect(
      describeBash(intent, output('{"error":"Agent memory is not available."}', 1)).title
    ).toBe("Couldn't save to memory")
  })

  test("says a save another conversation got ahead of has newer memory to merge", () => {
    const conflict = JSON.stringify({
      repo: "user",
      saved: false,
      conflicts: [
        { path: "MEMORY.md", theirs: "MEMORY.md.theirs" },
        { path: "team_structure.md", theirs: "team_structure.md.theirs" },
      ],
    })
    expect(
      describeBash(classifyCommand('sixb memory save user -m "VAT"'), output(conflict, 1))
    ).toMatchObject({
      icon: "memory",
      title: "Found newer memory to merge",
      detail: "team structure",
    })
  })

  test("describes reading and editing memory files by the file, not the shell command", () => {
    const describe = (command: string, stdout = "") => {
      const { icon, title, detail } = describeBash(classifyCommand(command), output(stdout))
      return { icon, title, detail }
    }
    // Notes are named in words; the index, MEMORY.md, is the memory itself.
    const read = (detail?: string) => ({ icon: "memory" as const, title: "Read memory", detail })
    const updated = (detail?: string) => ({
      icon: "memory" as const,
      title: "Updated memory",
      detail,
    })

    expect(describe('cat "$SIXB_MEMORY_DIR/user/MEMORY.md"')).toEqual(read())
    expect(describe('cat "$SIXB_MEMORY_DIR/user/MEMORY.md.theirs"')).toEqual(read())
    expect(describe('cat "$SIXB_MEMORY_DIR/user/team_structure.md"')).toEqual(
      read("team structure")
    )
    expect(describe('cat "$SIXB_MEMORY_DIR/user/metrics/keep_rate.sql"')).toEqual(
      read("keep_rate.sql")
    )
    expect(describe("grep -rn VAT .sixb/agent/memory/user/projects/")).toEqual(read("projects"))
    expect(
      describe(`printf '%s\\n' '- Excluding VAT' >> "$SIXB_MEMORY_DIR/user/projects/payments.md"`)
    ).toEqual(updated("payments"))
    expect(describe(`sed -i 's/gross/net/' "\${SIXB_MEMORY_DIR}/user/MEMORY.md"`)).toEqual(
      updated()
    )
    expect(describe('rm "$SIXB_MEMORY_DIR/user/MEMORY.md.theirs"')).toEqual(updated())
    expect(describe("cat > \"$SIXB_MEMORY_DIR/user/team.md\" <<'EOF'\n# Team\nEOF")).toEqual(
      updated("team")
    )
    expect(
      describe("apply_patch <<'PATCH'\n*** Update File: .sixb/agent/memory/user/MEMORY.md\nPATCH")
    ).toEqual(updated())
    // The project's memory says so.
    expect(describe('cat "$SIXB_MEMORY_DIR/project/vocabulary.md"')).toEqual({
      icon: "memory",
      title: "Read project memory",
      detail: "vocabulary",
    })
    expect(
      describe(
        'sixb memory save project -m "A dossier is a Case"',
        '{"repo":"project","saved":true,"revision":3,"changed":["vocabulary.md"]}'
      )
    ).toEqual({ icon: "memory", title: "Saved to project memory", detail: "A dossier is a Case" })
    // An edit followed by its save reads as the save.
    expect(
      describe(
        `printf '%s\\n' '- VAT' >> "$SIXB_MEMORY_DIR/user/MEMORY.md" && sixb memory save user -m "VAT"`,
        '{"repo":"user","saved":true,"revision":2,"changed":["MEMORY.md"]}'
      ).title
    ).toBe("Saved to memory")
    // So does a save on the line after a heredoc edit. Reproduce by dropping
    // sixbStepsAroundHeredocs from classifyCommand: the save reads as "Updated memory".
    expect(
      describe(
        `cat >> "$SIXB_MEMORY_DIR/user/MEMORY.md" <<'EOF'\n- VAT (added 2026-10-21)\nEOF\nsixb memory save user -m "VAT"`,
        '{"repo":"user","saved":true,"revision":2,"changed":["MEMORY.md"]}'
      ).title
    ).toBe("Saved to memory")
    expect(
      describe("cat > \"$SIXB_MEMORY_DIR/user/team.md\" <<'EOF'\n# Team\nsixb x\nEOF")
    ).toEqual(updated("team"))
  })

  test("summarizes the ontology with a count", () => {
    const parsed = output(`[{"id":"Customer"},{"id":"Project"},{"id":"Invoice"}]`)
    const description = describeBash({ kind: "sixb", command: "ontology.list", args: [] }, parsed)
    expect(description.title).toBe("Explored the ontology")
    expect(description.detail).toBe("3 object types")
  })

  test("summarizes a query result count with a humanized type label", () => {
    const parsed = output(`{"objects":[{"primaryId":"a"},{"primaryId":"b"}],"hasMore":false}`)
    const description = describeBash(
      { kind: "sixb", command: "objects.get", args: ["workOrder", "a", "b"] },
      parsed
    )
    expect(description.title).toBe("Found 2 work orders")
    // Both the list and the query envelopes are counted; a response without objects is not.
    const list = { kind: "sixb", command: "objects.list", args: ["--type", "workOrder"] } as const
    expect(describeBash(list, output(`[{},{},{}]`)).title).toBe("Found 3 work orders")
    expect(describeBash(list, output(`{"count":9}`)).title).toBe("Queried objects")
  })

  test("summarizes a count response value", () => {
    const description = describeBash(
      { kind: "sixb", command: "objects.count", args: ["--file", "query.json"] },
      output(`{"count":142}`)
    )
    expect(description.title).toBe("Counted objects")
    expect(description.detail).toBe("142")
  })

  test("summarizes an action run from its status and subject", () => {
    const json = JSON.stringify({
      actionId: "archiveCustomer",
      status: "succeeded",
      subject: { kind: "object", objectTypeId: "customer", primaryId: "cust-001" },
    })
    const description = describeBash(
      { kind: "sixb", command: "action-runs.get", args: ["run-1"] },
      output(json)
    )
    expect(description.title).toBe("Archive customer succeeded")
    expect(description.detail).toBe("customer cust-001")
  })

  test("summarizes a requested action from the finished run it returns", () => {
    const intent = { kind: "sixb", command: "actions.request", args: ["archiveCustomer"] } as const
    const run = (status: string) =>
      output(
        JSON.stringify({
          actionId: "archiveCustomer",
          status,
          subject: { kind: "object", objectTypeId: "customer", primaryId: "cust-001" },
        })
      )

    expect(describeBash(intent, run("succeeded"))).toMatchObject({
      title: "Archive customer succeeded",
      runningTitle: "Running the archive customer action",
      detail: "customer cust-001",
    })
    expect(describeBash(intent, run("failed")).title).toBe("Archive customer failed")
    expect(describeBash(intent, output("not json")).title).toBe("Ran the archive customer action")
  })

  test("summarizes an object inspection graph", () => {
    const description = describeBash(
      {
        kind: "sixb",
        command: "objects.inspect",
        args: ["Customer", "github:customer:acme/1#owner"],
      },
      output(`{"graph":{"objectCount":4,"linkCount":3}}`)
    )
    expect(description.title).toBe("Inspected github:customer:acme/1#owner")
    expect(description.detail).toBe("4 objects · 3 links")
  })
})

describe("coerceBashOutput", () => {
  test("decodes JSON stdout only when the command succeeded", () => {
    expect(output(`{"count":5}`)).toMatchObject({ ok: true, json: { count: 5 } })
    const failed = output(`{"count":5}`, 1)
    expect(failed?.ok).toBe(false)
    expect(failed?.json).toBeUndefined()
    expect(output("plain text output")?.json).toBeUndefined()
  })

  // Removal proof: read stderr whole in coerceBashOutput; the model's notice then shows as the
  // command's error.
  test("reads a timed-out command as failed, without the notice meant for the model", () => {
    const notice =
      "[SixbAgent] The command was stopped after 2 minutes, its timeout. Pass a larger timeoutMs, up to 600000, to give it longer."
    const parsed = coerceBashOutput({
      exitCode: 137,
      stdout: "{}",
      stderr: `warning: slow\n${notice}`,
      durationMs: 120_000,
      timedOut: true,
    })

    expect(parsed).toMatchObject({ ok: false, timedOut: true, stderr: "warning: slow" })
    expect(parsed?.json).toBeUndefined()
    expect(coerceBashOutput({ exitCode: 137, stderr: notice, timedOut: true })?.stderr).toBe("")
  })

  test("names how long a command had, as the bash tool gives it", () => {
    const timeout = (input: Record<string, unknown>) =>
      commandTimeout(coerceBashInput({ command: "bun test", ...input }))

    expect(timeout({})).toBe("2 min")
    expect(timeout({ timeoutMs: 300_000 })).toBe("5 min")
    expect(timeout({ timeoutMs: 90_000 })).toBe("90 s")
    expect(timeout({ timeoutMs: 3_600_000 })).toBe("10 min")
  })
})

describe("helpers", () => {
  test("folds multiline command payloads into a stable first-line preview", () => {
    const preview = commandPreview(
      "cat > output.html <<'HTML'\n<html>\n<body>large</body>\n</html>"
    )
    expect(preview).toBe("cat > output.html <<'HTML'\n… 3 more lines")
    expect(preview).not.toContain("large")
  })
})

describe("model calls", () => {
  // Removal proof: drop the models group from CLI_COMMANDS; these read as an unknown Sixb command.
  test.each([
    ['sixb models image "a van" --output out/van.png', "Made an image", "Making an image"],
    ['sixb models image "a van" --n 2 --output out/', "Made 2 images", "Making 2 images"],
    [
      'sixb models image "make it blue" --image photos/site.png --output out/blue.png',
      "Edited an image",
      "Editing an image",
    ],
    [
      'sixb models speech "Hello." --output out/hello.mp3',
      "Created a voice clip",
      "Creating a voice clip",
    ],
    ["sixb models transcribe calls/dispatch.m4a", "Transcribed audio", "Transcribing audio"],
    ['sixb models text "Status?"', "Asked another model", "Asking another model"],
    ["sixb models list", "Checked the available models", "Checking the available models"],
  ])("describes `%s` by what it makes", (command, title, runningTitle) => {
    const description = describeBash(classifyCommand(command), null)
    expect([description.title, description.runningTitle]).toEqual([title, runningTitle])
  })

  test("reads what a call takes and makes, not which model made it", () => {
    const image = modelMedia(
      classifyCommand(
        'mkdir -p out && sixb models image "make it blue" --model google/gemini --image photos/site.png --aspect-ratio 16:9 --output out/blue.png'
      ),
      output(JSON.stringify({ callId: "call_1", model: "google/gemini", files: ["out/blue.jpg"] }))
    )
    expect(image).toEqual({
      kind: "image",
      prompt: "make it blue",
      sources: ["site.png"],
      count: 1,
      aspect: 16 / 9,
      callId: "call_1",
      files: ["blue.jpg"],
    })
    expect(
      modelMedia(classifyCommand('sixb models image "tall" --size 1024x1536 --output a.png'), null)
    ).toMatchObject({ aspect: 1024 / 1536 })
    expect(
      modelMedia(
        classifyCommand("sixb models transcribe calls/dispatch.m4a"),
        output(JSON.stringify({ callId: "call_2", text: "Running late." }))
      )
    ).toEqual({
      kind: "transcript",
      source: "dispatch.m4a",
      text: "Running late.",
      callId: "call_2",
    })
    expect(modelMedia(classifyCommand("sixb objects list --type Customer"), null)).toBeNull()
  })
})

describe("artifact commands", () => {
  const described = (command: string, result?: Parameters<typeof ran>[1]) => {
    const { title, runningTitle } = describeBash(
      classifyCommand(command),
      result ? coerceBashOutput(ran(command, result).tool.output) : null
    )
    return result ? title : runningTitle
  }

  // Removal proof: rank a publish with the other `sixb` commands in compoundIntentPriority; the
  // first then reads as a check, and the second as an upload.
  test("a script that publishes is described by what it published", () => {
    const review = { id: "art_review0001", title: "Q3 review" }
    const publish =
      "sixb artifacts publish --no-check review && sixb artifacts check art_review0001"
    expect(described(publish)).toBe("Publishing an artifact")
    expect(described(publish, publishOutput(review))).toBe("Published Q3 review")
    expect(
      described(
        "cat > review/document.md <<'EOF'\n# Q3\nEOF\nsixb artifacts publish review --title 'Q3 review'\nsixb files upload a.csv",
        publishOutput({ ...review, revision: 2, created: false })
      )
    ).toBe("Updated Q3 review")

    const refused = { stderr: '{"error":{"message":"No files."}}', exitCode: 1 }
    expect(described("sixb artifacts publish review --title 'Q3 review'", refused)).toBe(
      "Couldn't publish Q3 review"
    )
    // It was published before its check was cut off.
    const { stderr } = publishOutput(review)
    expect(described(publish, { stderr, exitCode: 137, timedOut: true })).toBe(
      "Published Q3 review"
    )
  })

  // Removal proof: read a publish that says nothing as one that worked in describePublish; both of
  // the first two then claim it published.
  test("a publish says it published only when its output does", () => {
    const publish = "sixb artifacts publish review --title 'Q3 review'"
    const { stdout, stderr } = publishOutput({ id: "art_review0001", title: "Q3 review" })
    expect(described(`${publish} 2>&1 | head -20`, { stdout: '{"error":{"message":"No."}}' })).toBe(
      "Couldn't publish Q3 review"
    )
    expect(described(`${publish} 2>/dev/null | jq -r .id`, { stdout: "art_review0001\n" })).toBe(
      "Ran publish for Q3 review"
    )
    // How the call ended may be the word of another command in it.
    expect(described(`${publish} >/dev/null 2>&1; grep -q x log`, { exitCode: 1 })).toBe(
      "Ran publish for Q3 review"
    )

    expect(described(`${publish} | jq -r .id`, { stdout: "art_review0001\n", stderr })).toBe(
      "Published Q3 review"
    )
    // As `jq .` prints them, one after the other.
    const spread = [stderr, stdout].map((line) => JSON.stringify(JSON.parse(line), null, 2))
    expect(described(`${publish} 2>&1 | jq .`, { stdout: spread.join("\n") })).toBe(
      "Published Q3 review"
    )
  })

  // Removal proof: leave the refusal out of the notes in describePublish; the step reads as if both
  // were published.
  test("a script that published one and was refused another says both", () => {
    const { stdout, stderr } = publishOutput({ id: "art_review0001", title: "Q3 review" })
    const call = ran("sixb artifacts publish review; sixb artifacts publish brief", {
      stdout,
      stderr: `${stderr}{"error":{"message":"document.md is missing."}}\n`,
      exitCode: 1,
    })
    const { command } = call.tool.input as { command: string }
    const { title, notes } = describeBash(
      classifyCommand(command),
      coerceBashOutput(call.tool.output)
    )
    expect(title).toBe("Published Q3 review")
    expect(notes).toEqual(["document.md is missing."])
  })

  test("reads, checks and lookups say so", () => {
    const pull = "sixb artifacts pull art_review0001 review"
    expect(described(pull)).toBe("Opening an artifact")
    expect(described(pull, { stdout: '{"id":"art_review0001","title":"Q3 review"}' })).toBe(
      "Opened Q3 review"
    )
    expect(described(pull, { exitCode: 1 })).toBe("Couldn't open an artifact")
    expect(described("sixb artifacts check art_review0001")).toBe("Checking an artifact")
    expect(described("sixb artifacts parts art_review0001")).toBe("Looking up artifacts")
  })
})
