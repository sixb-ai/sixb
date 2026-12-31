import { describe, expect, test } from "bun:test"
import {
  type ChainStep,
  chainThrough,
  chainToObjectType,
  type DataFlow,
} from "../src/pages/console/data/source-chain"

type Sync = DataFlow["syncs"][number]
type Pipeline = DataFlow["pipelines"][number]
type Projection = DataFlow["projections"][number]
type Status = NonNullable<Sync["latestRun"]>["status"]

// Only what the chain reads: the API's answers carry much more.
function sync(
  id: string,
  dataset: string,
  status?: Status,
  accounts?: Partial<NonNullable<Sync["accounts"]>>
): Sync {
  return {
    id,
    connector: { id: id.split(".")[0], type: "test" },
    target: { dataset: { id: dataset } },
    latestRun: status ? { status } : null,
    ...(accounts
      ? { accounts: { synced: 0, running: 0, failing: 0, needsReconnecting: 0, ...accounts } }
      : {}),
  } as unknown as Sync
}

/** A pipeline from its steps, each `[inputs, output]`. */
function pipeline(id: string, steps: readonly (readonly [readonly string[], string])[]): Pipeline {
  return {
    id,
    latestRun: { status: "succeeded" },
    graph: {
      nodes: steps.map(([inputs, output]) => ({
        step: {
          inputs: inputs.map((input) => ({ dataset: { id: input } })),
          output: { id: output },
        },
      })),
    },
  } as unknown as Pipeline
}

function projection(id: string, datasetId: string, objectTypeId: string, status?: Status) {
  return {
    _tag: "ObjectProjectionDefinition",
    id,
    datasetId,
    objectTypeId,
    latestRun: status ? { status } : null,
  } as unknown as Projection
}

/** `connector crm > sync crm.deals (failed) > dataset raw +2`. */
function line(steps: readonly ChainStep[]): string {
  return steps
    .map(({ kind, id, state, others }) =>
      [kind, id, state && state !== "succeeded" ? `(${state})` : "", others ? `+${others}` : ""]
        .filter(Boolean)
        .join(" ")
    )
    .join(" > ")
}

const flow: DataFlow = {
  syncs: [sync("crm.deals", "raw.deals", "failed"), sync("crm.people", "raw.people", "succeeded")],
  pipelines: [
    pipeline("clean-deals", [
      [["raw.deals", "raw.people"], "work.joined"],
      [["work.joined"], "clean.deals"],
      [["work.joined"], "clean.rejected"],
    ]),
  ],
  projections: [
    projection("deals", "clean.deals", "Deal"),
    projection("deals-manual", "files.deals", "Deal", "succeeded"),
  ],
}

const whole = "connector crm > sync crm.deals (failed) > dataset raw.deals"

describe("where data comes from and goes", () => {
  test("is traced to the connector through a pipeline's own steps", () => {
    const { steps, moreProjections } = chainToObjectType(flow, "Deal")

    expect(line(steps)).toBe(
      `${whole} +1 > pipeline clean-deals > dataset clean.deals > projection deals (never)`
    )
    expect(moreProjections).toBe(1)
    expect(chainToObjectType(flow, "Person")).toEqual({ steps: [], moreProjections: 0 })
  })

  test("reads the same from a sync, a dataset, a pipeline and a projection", () => {
    const rest = "projection deals (never) > objectType Deal"

    expect(line(chainThrough(flow, "sync", "crm.deals"))).toBe(
      `${whole} > pipeline clean-deals > dataset clean.deals +1 > ${rest}`
    )
    expect(line(chainThrough(flow, "dataset", "raw.deals"))).toBe(
      `${whole} > pipeline clean-deals > dataset clean.deals +1 > ${rest}`
    )
    expect(line(chainThrough(flow, "pipeline", "clean-deals"))).toBe(
      `${whole} +1 > pipeline clean-deals > dataset clean.deals > ${rest}`
    )
    expect(line(chainThrough(flow, "projection", "deals"))).toBe(
      `${whole} +1 > pipeline clean-deals > dataset clean.deals > ${rest}`
    )
  })

  test("follows the output that fills objects, wherever the pipeline lists it", () => {
    const steps = chainThrough(
      {
        ...flow,
        pipelines: [
          pipeline("split", [
            [["raw.deals"], "clean.rejected"],
            [["raw.deals"], "clean.deals"],
          ]),
        ],
      },
      "sync",
      "crm.deals"
    )

    expect(line(steps)).toBe(
      `${whole} > pipeline split > dataset clean.deals +1 > projection deals (never) > objectType Deal`
    )
  })

  // Regression proof: walk the whole way below each output to choose one, and this takes minutes.
  test("is found at once through a long line of pipelines", () => {
    const long: DataFlow = {
      syncs: [],
      pipelines: Array.from({ length: 40 }, (_, index) =>
        pipeline(`p${index}`, [[[`d${index}`], `d${index + 1}`]])
      ),
      projections: [projection("deals", "d40", "Deal")],
    }
    expect(chainThrough(long, "dataset", "d0")).toHaveLength(83)
  })

  test("names a pipeline once around a dataset between its steps", () => {
    expect(line(chainThrough(flow, "dataset", "work.joined"))).toBe(
      `${whole} +1 > pipeline clean-deals > dataset work.joined > dataset clean.deals +1 > projection deals (never) > objectType Deal`
    )
  })

  test("counts whatever else writes a dataset, a sync or a pipeline", () => {
    const merged: DataFlow = {
      syncs: [sync("crm.deals", "raw.deals", "failed")],
      pipelines: [
        pipeline("backfill", [[["files.deals"], "raw.deals"]]),
        pipeline("clean", [[["raw.deals"], "clean.deals"]]),
        pipeline("import", [[["files.old"], "clean.deals"]]),
      ],
      projections: [],
    }

    expect(line(chainThrough(merged, "dataset", "clean.deals"))).toBe(
      "connector crm > sync crm.deals (failed) +1 > dataset raw.deals > pipeline clean +1 > dataset clean.deals"
    )
  })

  test("comes from the writer that fails, unless told which one", () => {
    const merged: DataFlow = {
      syncs: [sync("eu.orders", "orders", "succeeded"), sync("us.orders", "orders", "failed")],
      pipelines: [],
      projections: [],
    }

    expect(line(chainThrough(merged, "dataset", "orders"))).toBe(
      "connector us > sync us.orders (failed) +1 > dataset orders"
    )
    expect(line(chainThrough(merged, "dataset", "orders", "eu.orders"))).toBe(
      "connector eu > sync eu.orders +1 > dataset orders"
    )
  })

  // Red check: start a pipeline's way at the dataset it writes. The first to write it is named.
  test("goes through the pipeline asked for, whatever else writes its dataset", () => {
    const merged: DataFlow = {
      syncs: [sync("us.orders", "raw.us", "failed"), sync("eu.orders", "orders", "succeeded")],
      pipelines: [
        pipeline("orders-eu", [[["raw.eu"], "orders"]]),
        pipeline("orders-us", [[["raw.us"], "orders"]]),
      ],
      projections: [projection("orders", "orders", "Order", "succeeded")],
    }

    expect(line(chainThrough(merged, "pipeline", "orders-us"))).toBe(
      "connector us > sync us.orders (failed) > dataset raw.us > pipeline orders-us > dataset orders > projection orders > objectType Order"
    )
  })

  test("ends where pipelines feed each other", () => {
    const loop: DataFlow = {
      syncs: [],
      pipelines: [pipeline("there", [[["a"], "b"]]), pipeline("back", [[["b"], "a"]])],
      projections: [],
    }

    expect(line(chainThrough(loop, "dataset", "a"))).toBe(
      "pipeline there > dataset b > pipeline back > dataset a"
    )
    expect(line(chainThrough(loop, "pipeline", "back"))).toBe(
      "pipeline there > dataset b > pipeline back > dataset a"
    )
  })

  test("says how a sync does for all its accounts, not the one that ran last", () => {
    const state = (accounts: Partial<NonNullable<Sync["accounts"]>>) =>
      chainThrough(
        { ...flow, syncs: [sync("mail.inbox", "raw.mail", "succeeded", accounts)] },
        "sync",
        "mail.inbox"
      )[1]?.state

    expect(state({ synced: 3 })).toBe("succeeded")
    expect(state({ synced: 3, running: 1 })).toBe("running")
    expect(state({ synced: 3, running: 1, needsReconnecting: 1 })).toBe("failed")
    expect(state({})).toBe("never")
  })
})
