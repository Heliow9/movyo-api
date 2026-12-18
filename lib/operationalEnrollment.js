const { isDeepStrictEqual } = require("node:util");
const { createMysqlOperationalChanges } = require("../db/mysqlOperationalChanges");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");

function enrollmentError(code, message) {
  return Object.assign(new Error(message), { code });
}

function compareBaseline(source, destination) {
  const changes = [];
  for (const [table, expected] of Object.entries(source)) {
    const existing = new Map(destination[table].map((row) => [row.id, row]));
    for (const row of expected) {
      if (existing.has(row.id)) {
        if (!isDeepStrictEqual(existing.get(row.id), row)) {
          throw enrollmentError("BASELINE_DIVERGED", `Há registros diferentes em ${table}.`);
        }
        existing.delete(row.id);
      } else {
        changes.push({ table, previous: null, current: row });
      }
    }
    if (existing.size) throw enrollmentError("BASELINE_DIVERGED", `A loja possui registros locais sem correspondência em ${table}.`);
  }
  return changes;
}

async function inspectDatabase(pool, restaurantId) {
  const [[db]] = await pool.query("SELECT @@server_uuid AS serverId, DATABASE() AS schemaName");
  const [[restaurant]] = await pool.execute("SELECT id FROM restaurantes WHERE id=? LIMIT 1", [restaurantId]);
  if (!restaurant) {
    throw enrollmentError("RESTAURANT_NOT_FOUND", "A conta do mesmo restaurante precisa existir nas duas bases.");
  }
  return db;
}

async function provisionOperationalStore({ cloudPool, storePool, restaurantId, writer }) {
  if (!/^[0-9a-f]{24}$/.test(restaurantId) || writer === "cloud" || !/^[a-zA-Z0-9_-]{1,64}$/.test(writer)) {
    throw enrollmentError("INVALID_ENROLLMENT", "Informe o restaurante e o identificador válido do servidor da loja.");
  }
  const [cloudDb, storeDb] = await Promise.all([inspectDatabase(cloudPool, restaurantId), inspectDatabase(storePool, restaurantId)]);
  if (cloudDb.serverId === storeDb.serverId && cloudDb.schemaName === storeDb.schemaName) {
    throw enrollmentError("SAME_DATABASE", "Use bancos distintos para a nuvem e para a loja.");
  }

  const cloud = createMysqlOperationalJournal(cloudPool);
  const local = createMysqlOperationalJournal(storePool);
  const cloudRows = createMysqlOperationalChanges(cloudPool);
  const localRows = createMysqlOperationalChanges(storePool);
  await Promise.all([cloud.initialize(), local.initialize()]);
  await Promise.all([cloudRows.checkWriterFence("cloud"), localRows.checkWriterFence(writer)]);

  const reservation = await cloud.transaction(restaurantId, async (tx) => {
    if (!["cloud", writer].includes(tx.authority.holder) || (await tx.listPending()).length) {
      throw enrollmentError("ENROLLMENT_BUSY", "A nuvem já possui uma transferência em andamento.");
    }
    const destination = await local.transaction(restaurantId, async (target) => {
      if (!["cloud", writer].includes(target.authority.holder) || (await target.listPending()).length ||
          target.authority.sequence > tx.authority.sequence) {
        throw enrollmentError("ENROLLMENT_BUSY", "A loja já possui operações ou outra transferência em andamento.");
      }
      return localRows.exportSnapshot(target.connection, restaurantId);
    });
    const source = await cloudRows.exportSnapshot(tx.connection, restaurantId);
    compareBaseline(source, destination);
    const next = tx.authority.holder === writer ? tx.authority
      : { ...tx.authority, holder: writer, generation: tx.authority.generation + 1 };
    await tx.storeAuthority(next);
    return { state: next, source };
  });

  return local.transaction(restaurantId, async (tx) => {
    if (!["cloud", writer].includes(tx.authority.holder) || (await tx.listPending()).length ||
        tx.authority.sequence > reservation.state.sequence || tx.authority.generation > reservation.state.generation) {
      throw enrollmentError("ENROLLMENT_BUSY", "A autoridade na loja mudou durante a transferência.");
    }
    const current = await localRows.exportSnapshot(tx.connection, restaurantId);
    const changes = compareBaseline(reservation.source, current);
    await tx.storeAuthority(reservation.state);
    if (changes.length) {
      await localRows.capture(tx.connection, restaurantId, () => localRows.apply(tx.connection, changes, restaurantId));
    }
    return { restaurantId, ...reservation.state, inserted: changes.length };
  });
}

module.exports = { provisionOperationalStore };
