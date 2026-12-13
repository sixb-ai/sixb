import type { DeployWorkerKind } from "@sixb/core/deploy"
import type { WorkerKind } from "../src/lib/worker-registry"

type Expect<T extends true> = T
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/**
 * `sixb.deploy.ts` names the same worker kinds `sixb serve worker` runs. Reproduce: add a
 * worker kind to `WORKER_KINDS` in core only, and `typecheck:tests` fails here.
 */
type _deployNamesEveryWorkerKind = Expect<Equal<DeployWorkerKind, WorkerKind>>
