import {
  createSixb,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryStorage,
  ref,
  stringEnum,
} from "@sixb/core"
import { officeOfManager } from "./tools"

export const sixb = createSixb({
  id: "ontology-registry",
  projectRoot: new URL(".", import.meta.url).pathname,
  storage: new InMemoryStorage(),
  lakeStorage: new InMemoryLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
  tools: [officeOfManager],
  users: {
    attributes: {
      jobTitle: { schema: "string", label: "Job title" },
      manager: ref.user(),
      office: stringEnum(["Lyon", "Paris"]),
      headcount: "integer",
    },
  },
})
