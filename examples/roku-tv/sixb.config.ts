import { LocalBlobStorage } from "@sixb/blob-local"
import { createSixb } from "@sixb/core"
import { LocalLakeStorage } from "@sixb/lake-local"
import { SqliteStorage } from "@sixb/sqlite"

const blobStorage = new LocalBlobStorage({ basePath: ".sixb" })

export const sixb = createSixb({
  id: "roku-tv",
  storage: new SqliteStorage({ path: ".sixb" }),
  lakeStorage: new LocalLakeStorage({ path: ".sixb/lake" }),
  blobStorage,
  auth: {
    disabled: true,
    id: "roku-tv",
    kind: "disabled",
    allowDisabledInProduction: true,
  },
})
