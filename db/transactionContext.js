const { AsyncLocalStorage } = require("node:async_hooks");

const context = new AsyncLocalStorage();
const currentMysqlConnection = () => context.getStore()?.connection || null;
const withoutMysqlConnection = (run) => context.exit(run);

async function withMysqlConnection(connection, run) {
  const scope = { connection };
  return context.run(scope, async () => {
    try { return await run(); }
    finally { scope.connection = null; }
  });
}

module.exports = { currentMysqlConnection, withMysqlConnection, withoutMysqlConnection };
