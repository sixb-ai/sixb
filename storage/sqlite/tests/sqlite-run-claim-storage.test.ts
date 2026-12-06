import { runRunClaimStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { getSqliteStorageTestingAdapter } from "../src/testing"

runRunClaimStorageContractSuite("SqliteStorage run claims", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
  forgetExecution(storage, table, id) {
    getSqliteStorageTestingAdapter(storage)
      .db.query(
        `UPDATE ${table} SET execution_token = NULL, execution_lease_expires_at = NULL WHERE id = ?`
      )
      .run(id)
  },
  // A lease that lapsed long ago, which no API call can leave behind. Leases are ISO strings.
  expireLease(storage, table, id, leaseExpiresAt) {
    getSqliteStorageTestingAdapter(storage)
      .db.query(`UPDATE ${table} SET execution_lease_expires_at = ? WHERE id = ?`)
      .run(leaseExpiresAt.toISOString(), id)
  },
})
