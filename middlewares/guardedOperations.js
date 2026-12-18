const { pool } = require("../db/mysql");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");
const { withMysqlConnection } = require("../db/transactionContext");
const { createOperationalJournal } = require("../lib/operationalJournal");
const { createOperationRoute } = require("./operationRoute");
const { createOperationalSyncRuntime } = require("../lib/operationalSyncRuntime");

const repository = createMysqlOperationalJournal(pool);
const journal = createOperationalJournal(repository);
const syncRuntime = createOperationalSyncRuntime({
  pool, cloudConfig: process.env.MOVYO_OPERATION_SYNC_CLOUD, storeConfig: process.env.MOVYO_OPERATION_SYNC_STORE,
});
let initialized;

function guardedOperation(command, handler) {
  const globallyEnabled = process.env.MOVYO_OPERATION_RECEIPTS === "1";
  if (!globallyEnabled && !syncRuntime) return handler;
  const guarded = createOperationRoute({
    command, handler, journal, withConnection: withMysqlConnection,
    captureChanges: syncRuntime?.captureChanges,
    resolveScope: syncRuntime?.resolveScope || (async (req) => {
      if (!initialized) {
        initialized = repository.initialize().catch((error) => {
          initialized = null;
          throw error;
        });
      }
      await initialized;
      const generation = await repository.transaction(String(req.restauranteId), (tx) => tx.authority.generation);
      return { writer: process.env.MOVYO_OPERATION_WRITER || "cloud", generation };
    }),
  });
  return async (req, res, next) => {
    try {
      if (globallyEnabled || await syncRuntime?.enabledFor(String(req.restauranteId))) return guarded(req, res, next);
      if (syncRuntime?.resolveScope) return res.status(403).json({ code: "RESTAURANTE_MISMATCH" });
      return handler(req, res, next);
    } catch(error) { return next(error); }
  };
}

module.exports = { guardedOperation, syncRuntime };
