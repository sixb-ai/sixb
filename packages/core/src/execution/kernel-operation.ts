import type { KernelOperation } from "./types"

const KERNEL_OPERATION_TYPES: ReadonlySet<string> = new Set<KernelOperation["type"]>([
  "ontology.recover",
  "ontology.indexVectors",
  "artifacts.transcribeMedia",
  "agents.indexTurns",
  "ontology.loadSnapshot",
  "ontology.exportSnapshot",
  "ontology.migrate",
])

export function isKernelOperationType(type: unknown): type is KernelOperation["type"] {
  return typeof type === "string" && KERNEL_OPERATION_TYPES.has(type)
}

export function kernelOperationId(operation: KernelOperation): string {
  switch (operation.type) {
    case "ontology.recover":
      return operation.recoveryId
    case "ontology.indexVectors":
      return operation.indexingId
    case "artifacts.transcribeMedia":
      return operation.digest
    case "agents.indexTurns":
      return operation.threadId
    case "ontology.loadSnapshot":
    case "ontology.exportSnapshot":
      return operation.snapshotId
    case "ontology.migrate":
      return operation.runId
    default:
      return unknownOperation(operation)
  }
}

export function kernelOperationFromId(type: KernelOperation["type"], id: string): KernelOperation {
  switch (type) {
    case "ontology.recover":
      return { type, recoveryId: id }
    case "ontology.indexVectors":
      return { type, indexingId: id }
    case "artifacts.transcribeMedia":
      return { type, digest: id }
    case "agents.indexTurns":
      return { type, threadId: id }
    case "ontology.loadSnapshot":
    case "ontology.exportSnapshot":
      return { type, snapshotId: id }
    case "ontology.migrate":
      return { type, runId: id }
    default:
      return unknownOperation(type)
  }
}

function unknownOperation(_operation: never): never {
  throw new Error("[Sixb] Unknown kernel operation.")
}
