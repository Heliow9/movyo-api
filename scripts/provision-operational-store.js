const { readFileSync } = require("node:fs");
const mysql = require("mysql2/promise");
const { provisionOperationalStore } = require("../lib/operationalEnrollment");
const { createMysqlOperationalChanges } = require("../db/mysqlOperationalChanges");

async function main() {
  const [path, mode] = process.argv.slice(2);
  if (!path || !["--check", "--apply"].includes(mode)) {
    throw new Error("Uso: node scripts/provision-operational-store.js <arquivo-de-configuracao> --check|--apply");
  }
  const config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const { restaurantId, writer } = config;
  if (!/^[a-f0-9]{24}$/.test(restaurantId) || writer === "cloud" || !/^[a-zA-Z0-9_-]{1,64}$/.test(writer) ||
      !config.cloud?.database || !config.store?.database) {
    throw new Error("Restaurante, escritor ou banco de dados ausente na configuração.");
  }
  const pools = [mysql.createPool(config.cloud), mysql.createPool(config.store)];
  const [cloudPool, storePool] = pools;
  try {
    if (mode === "--check") {
      const [cloud, store] = await Promise.all(pools.map(async (pool, index) => {
        const [[row]] = await pool.query("SELECT @@server_uuid AS serverId, DATABASE() AS schemaName");
        const [[account]] = await pool.execute("SELECT id FROM restaurantes WHERE id=? LIMIT 1", [restaurantId]);
        await createMysqlOperationalChanges(pool).checkWriterFence(index === 0 ? "cloud" : writer);
        return { ...row, accountReady: Boolean(account) };
      }));
      if (cloud.serverId === store.serverId && cloud.schemaName === store.schemaName) throw new Error("Os bancos precisam ser distintos.");
      if (!cloud.accountReady || !store.accountReady) throw new Error("A conta do restaurante precisa existir nas duas bases.");
      console.log(JSON.stringify({ restaurantId, writer, cloud: cloud.schemaName, store: store.schemaName, ready: true }));
      return;
    }
    const result = await provisionOperationalStore({ cloudPool, storePool, restaurantId, writer });
    console.log(JSON.stringify(result));
  } finally {
    await Promise.all(pools.map((pool) => pool.end()));
  }
}

main().catch((error) => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
