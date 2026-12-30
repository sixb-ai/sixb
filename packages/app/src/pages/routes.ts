import type { ArtifactVersionRef } from "@sixb/core/artifacts"

// Where the built-in pages live, for links from one to another.

/** An object's page. Every object has one, whatever its type. */
export function objectHref(objectTypeId: string, primaryId: string): string {
  return `/objects/${encodeURIComponent(objectTypeId)}/${encodeURIComponent(primaryId)}`
}

/** The gallery of every artifact the reader can open. */
export const ARTIFACTS_HREF = "/artifacts"

/**
 * An artifact's own page, at a version or a restore point, and at a part, when given; with `open`,
 * a canvas's board named by `part` shows full screen.
 */
export function artifactHref(
  artifactId: string,
  options: {
    readonly version?: ArtifactVersionRef
    readonly part?: string
    readonly open?: boolean
  } = {}
): string {
  const params = new URLSearchParams()
  if (options.version !== undefined) params.set("v", String(options.version))
  if (options.part) params.set("part", options.part)
  if (options.part && options.open) params.set("open", "1")
  const query = params.toString()
  return `/artifacts/${encodeURIComponent(artifactId)}${query ? `?${query}` : ""}`
}

/** An object type's page in Console › Object types. */
export function objectTypeHref(objectTypeId: string): string {
  return `/console/object-types/${encodeURIComponent(objectTypeId)}`
}

/** A type's objects in Console › Objects. */
export function objectsOfTypeHref(objectTypeId: string): string {
  return `/console/objects?type=${encodeURIComponent(objectTypeId)}`
}

/** The Map in Console › Object types, on one type and its links when given. */
export function objectTypesMapHref(objectTypeId?: string): string {
  const params = new URLSearchParams({ view: "map" })
  if (objectTypeId) params.set("type", objectTypeId)
  return `/console/object-types?${params}`
}

/** A workflow's canvas in Console › Workflows. */
export function workflowHref(workflowId: string): string {
  return `/console/workflows/${encodeURIComponent(workflowId)}`
}

/** A workflow's canvas with one run over it, and one of its steps open. */
export function workflowCanvasHref(workflowId: string, runId: string, nodeId?: string): string {
  const params = new URLSearchParams({ run: runId })
  if (nodeId) params.set("node", `node:${nodeId}`)
  return `${workflowHref(workflowId)}?${params}`
}

/** A connector's page in Console › Connectors, with its syncs and webhooks. */
export function connectorHref(connectorId: string): string {
  return `/console/connectors/${encodeURIComponent(connectorId)}`
}

/** A sync's page in Console › Syncs, with its runs. */
export function syncHref(syncId: string): string {
  return `/console/syncs/${encodeURIComponent(syncId)}`
}

/** What each dataset takes in the lake, in Console › Datasets. */
export const datasetsStorageHref = "/console/datasets?view=storage"

/** A dataset's rows in Console › Datasets, at one version when given. */
export function datasetHref(datasetId: string, versionId?: string): string {
  const query = versionId ? `?${new URLSearchParams({ version: versionId })}` : ""
  return `/console/datasets/${encodeURIComponent(datasetId)}${query}`
}

/** A pipeline's canvas in Console › Pipelines, with one of its runs open when given. */
export function pipelineHref(pipelineId: string, runId?: string): string {
  const query = runId ? `?${new URLSearchParams({ run: runId })}` : ""
  return `/console/pipelines/${encodeURIComponent(pipelineId)}${query}`
}

/** Console › Schedules, with one open beside the list. */
export function scheduleHref(scheduleId: string): string {
  return `/console/schedules?${new URLSearchParams({ open: scheduleId })}`
}

/** A projection's page in Console › Projections, with its mapping and runs. */
export function projectionHref(projectionId: string): string {
  return `/console/projections/${encodeURIComponent(projectionId)}`
}

/** A workflow run's page, under Console › Workflows. */
export function workflowRunHref(runId: string): string {
  return `/console/workflows/runs/${encodeURIComponent(runId)}`
}

/** An action run's page, under Console › Actions. */
export function actionRunHref(runId: string): string {
  return `/console/actions/runs/${encodeURIComponent(runId)}`
}

/** A line of Console › Logs, with its panel open. `lineId` names it. */
export function logLineHref(lineId: string): string {
  return `/console/logs?${new URLSearchParams({ open: lineId })}`
}

/** Someone else's Agent conversation, read-only, in Settings › Activity. */
export function observedThreadHref(threadId: string): string {
  return `/settings/activity/threads/${encodeURIComponent(threadId)}`
}
