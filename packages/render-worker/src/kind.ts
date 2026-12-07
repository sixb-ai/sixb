import type { WorkerKind } from "@sixb/core/internal/workers"
import { RENDER_JOBS, RenderWorker } from "./worker"

/** Prints documents and renders videos in the project's sandboxes, so a project with none has none. */
export const renderWorkerKind: WorkerKind = {
  kind: "render",
  slots: 2,
  required: (host) => host.sandboxes !== undefined,
  // Without the origin it would still print PDFs, and fail every job that fetches a file only
  // after its retries, where nobody looks.
  unmetRequirement: (_host, context) =>
    context.apiPublicOrigin
      ? null
      : "requires --api-public-origin or SIXB_API_PUBLIC_ORIGIN (render sandboxes fetch their files from the API)",
  create: (host, { budget }) =>
    new RenderWorker(host, { concurrency: renderWorkerKind.slots, budget }),
  ready: (host, { waitedMs }) =>
    host.storage.jobs.countReady({ projectId: host.id, kinds: RENDER_JOBS, waitedMs }),
}
