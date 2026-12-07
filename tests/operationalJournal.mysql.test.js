const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { createRequire } = require("node:module");
const { createOperationalJournal } = require("../lib/operationalJournal");
const { recoverCloudWriter } = require("../lib/operationalRecovery");
const { createCloudRecoveryHandler, createStoreRecoveryUpstream } = require("../lib/operationalRecoveryPeer");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");

const labFile = process.env.MOVYO_JOURNAL_TEST_DATABASE_FILE;
test("MySQL: grava uma vez por operação, preserva o resultado e desfaz uma falha parcial", { skip: !labFile }, async () => {
  const fromApi = createRequire(path.join(process.env.MOVYO_JOURNAL_TEST_API_ROOT, "package.json"));
  const mysql = fromApi("mysql2/promise");
  const { db } = JSON.parse(fs.readFileSync(labFile, "utf8"));
  const pool = mysql.createPool({
    host: "127.0.0.1", port: 33417, user: "movyo_lab", password: db, database: "movyo_lan_lab",
    connectionLimit: 6,
  });
  const restaurantId = randomUUID();
  try {
    const repository = createMysqlOperationalJournal(pool);
    await repository.initialize();
    await pool.query(`CREATE TABLE IF NOT EXISTS movyo_journal_smoke_effects (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, restaurant_id CHAR(36) NOT NULL,
      effect VARCHAR(80) NOT NULL
    ) ENGINE=InnoDB`);
    const journal = createOperationalJournal(repository);
    const cloud = { restaurantId, writer: "cloud", generation: 1 };
    const storeGeneration = await journal.handoff(cloud, "store");
    const store = { restaurantId, writer: "store", generation: storeGeneration.generation };
    const apply = async (connection, data) => {
      const [row] = await connection.execute(
        "INSERT INTO movyo_journal_smoke_effects (restaurant_id, effect) VALUES (?, ?)", [restaurantId, data.type]
      );
      return { id: row.insertId };
    };
    const types = ["pedido.criar", "comanda.adicionar", "caixa.suprimento", "estoque.baixar"];
    const send = (command) => ({ ...store, command, operationId: randomUUID(), payload: { type: command } });
    for (const type of types) {
      const message = send(type);
      const results = await Promise.all(Array.from({ length: 4 }, () => journal.run(message, apply)));
      assert.equal(results.filter((result) => !result.replayed).length, 1);
      assert.deepEqual(results.map(({ result }) => result.id), Array(4).fill(results[0].result.id));
      await assert.rejects(journal.run({ ...message, payload: { type: "different" } }, apply), { code: "OPERATION_MISMATCH" });
    }
    const failed = send("rollback");
    await assert.rejects(journal.run(failed, async (...args) => {
      await apply(...args);
      throw new Error("abort after write");
    }), /abort after write/);
    await assert.rejects(journal.run({ ...send("blocked"), ...cloud }, apply), { code: "WRITER_NOT_AUTHORIZED" });
    const [records] = await pool.execute(
      "SELECT effect FROM movyo_journal_smoke_effects WHERE restaurant_id = ? ORDER BY effect", [restaurantId]
    );
    assert.deepEqual(records.map(({ effect }) => effect), [...types].sort());
    const pending = await journal.pending(store);
    assert.deepEqual(pending.map(({ sequence }) => sequence), [1, 2, 3, 4]);
    await assert.rejects(journal.handoff(store, "cloud"), { code: "PENDING_OPERATIONS" });
    await journal.confirm(store, 4);
    assert.equal((await journal.handoff(store, "cloud")).generation, 3);
  } finally {
    await pool.end();
  }
});

test("MySQL: duas bases retomam a replicação em ordem e preservam IDs e saldos", { skip: !labFile }, async () => {
  const fromApi = createRequire(path.join(process.env.MOVYO_JOURNAL_TEST_API_ROOT, "package.json"));
  const mysql = fromApi("mysql2/promise");
  const { root, db } = JSON.parse(fs.readFileSync(labFile, "utf8"));
  const connection = { host: "127.0.0.1", port: 33417 };
  const admin = await mysql.createConnection({ ...connection, user: "root", password: root });
  try {
    const [[server]] = await admin.query("SELECT @@datadir AS directory");
    assert.equal(path.resolve(server.directory), path.resolve(path.dirname(labFile), "lab-data"));
    await admin.query("CREATE DATABASE IF NOT EXISTS movyo_journal_cloud_smoke");
    await admin.query("GRANT ALL ON movyo_journal_cloud_smoke.* TO 'movyo_lab'@'localhost'");
  } finally {
    await admin.end();
  }
  const makePool = (database) => mysql.createPool({ ...connection, user: "movyo_lab", password: db, database });
  const localPool = makePool("movyo_lan_lab");
  const cloudPool = makePool("movyo_journal_cloud_smoke");
  const restaurantId = randomUUID();
  try {
    const prepare = async (pool) => {
      const repository = createMysqlOperationalJournal(pool);
      await repository.initialize();
      await pool.query(`CREATE TABLE IF NOT EXISTS journal_replica_effects (
        entity_id CHAR(24) PRIMARY KEY, restaurant_id CHAR(36) NOT NULL,
        command_name VARCHAR(80) NOT NULL, value DECIMAL(12,2) NOT NULL
      ) ENGINE=InnoDB`);
      const service = createOperationalJournal(repository);
      await service.handoff({ restaurantId, writer: "cloud", generation: 1 }, "store");
      return service;
    };
    const local = await prepare(localPool);
    const cloud = await prepare(cloudPool);
    const scope = { restaurantId, writer: "store", generation: 2 };
    const commands = [["pedido.criar", 12.50], ["comanda.adicionar", 7.25], ["caixa.suprimento", 7.41], ["estoque.baixar", -2]];
    const apply = async (transaction, payload, context) => {
      const id = context.entityId(payload.command);
      await transaction.execute(
        "INSERT INTO journal_replica_effects VALUES (?, ?, ?, ?)", [id, restaurantId, payload.command, payload.value]
      );
      return { id };
    };
    for (const [command, value] of commands) {
      await local.run({ ...scope, operationId: randomUUID(), command, payload: { command, value } }, apply);
    }
    const pending = await local.pending(scope);
    await assert.rejects(cloud.receive(pending[1], apply), { code: "OUT_OF_ORDER" });
    await cloud.receive(pending[0], apply);
    // A confirmação se perdeu. A fila local ainda contém o primeiro comando.
    assert.equal((await local.pending(scope)).length, 4);
    const token = randomUUID();
    const controller = createCloudRecoveryHandler({
      journal: cloud,
      credentials: new Map([[restaurantId, { writer: "store", tokenDigest: createHash("sha256").update(token).digest() }]]),
      applyByCommand: new Map(commands.map(([command]) => [command, apply])),
    });
    const fetchImpl = async (url, init) => {
      assert.equal(url.origin, "https://cloud.movyo.test");
      assert.equal(init.redirect, "error");
      const body = JSON.parse(init.body);
      const req = { body, params: { action: url.pathname.split("/").pop() }, get: (name) => init.headers[name] };
      const res = {
        code: 200, status(code) { this.code = code; return this; },
        json(value) { return new Response(JSON.stringify(value), { status: this.code }); },
      };
      return controller(req, res, (error) => { throw error; });
    };
    const clientOptions = { origin: "https://cloud.movyo.test", fetchImpl };
    const upstream = createStoreRecoveryUpstream({ ...clientOptions, token });
    const other = createStoreRecoveryUpstream({ ...clientOptions, token: randomUUID() });
    await assert.rejects(other.receive(pending[0]), { code: "RECOVERY_FORBIDDEN" });
    await assert.rejects(upstream.receive({ ...pending[0], restaurantId: randomUUID() }), { code: "RECOVERY_FORBIDDEN" });
    await assert.rejects(upstream.finish(scope, undefined), { code: "UNKNOWN_SEQUENCE" });
    await assert.rejects(upstream.finish(scope, 4), { code: "SEQUENCE_MISMATCH" });
    const received = await recoverCloudWriter({ journal: local, upstream, scope });
    assert.deepEqual(received, { holder: "cloud", generation: 3, sequence: 4 });
    const snapshot = async (pool) => (await pool.execute(
      "SELECT entity_id, command_name, value FROM journal_replica_effects WHERE restaurant_id = ? ORDER BY command_name",
      [restaurantId]
    ))[0];
    assert.deepEqual(await cloudPool.query("SELECT DATABASE()").then((result) => Object.values(result[0][0])), ["movyo_journal_cloud_smoke"]);
    const records = await snapshot(cloudPool);
    assert.equal(records.length, 4);
    assert.deepEqual(records, await snapshot(localPool));
    assert.deepEqual(await recoverCloudWriter({ journal: local, upstream, scope }), received);
  } finally {
    await Promise.all([localPool.end(), cloudPool.end()]);
  }
});
