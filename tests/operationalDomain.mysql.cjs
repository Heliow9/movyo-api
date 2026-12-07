const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const api = createRequire(path.join(process.env.MOVYO_JOURNAL_TEST_API_ROOT, "package.json"));
const { db } = JSON.parse(readFileSync(process.env.MOVYO_JOURNAL_TEST_DATABASE_FILE, "utf8"));
Object.assign(process.env, {
  MYSQL_HOST: "127.0.0.1", MYSQL_PORT: "33417", MYSQL_DATABASE: "movyo_lan_lab",
  MYSQL_USER: "movyo_lab", MYSQL_PASSWORD: db, MOVYO_OPERATION_RECEIPTS: "1",
  MOVYO_OPERATION_WRITER: "cloud",
});
const { pool } = api("./db/mysql");
const Pedido = api("./models/Pedido");
const Mesa = api("./models/mesaModel");
const Operador = api("./models/OperadorCaixa");
const Caixa = api("./models/CaixaSessao");
const Insumo = api("./models/Insumo");
const Auth = api("./services/cancelamentoAutorizacaoService");
const { createMysqlOperationalChanges } = require("../db/mysqlOperationalChanges");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");
const { createOperationalJournal } = require("../lib/operationalJournal");
const { createOperationRoute } = require("../middlewares/operationRoute");
const { recoverCloudWriter } = require("../lib/operationalRecovery");
const { createStoreRecoveryUpstream } = require("../lib/operationalRecoveryPeer");
const { createOperationalSyncRuntime } = require("../lib/operationalSyncRuntime");
const { provisionOperationalStore } = require("../lib/operationalEnrollment");
const restauranteId = randomBytes(12).toString("hex");
const id = () => randomBytes(12).toString("hex");
const item = (nome, preco) => ({ produto: id(), nome, quantidade: 1, precoUnitario: preco, precoTotal: preco });

function call(fn, body, params = {}, operationId = randomUUID(), user = {}) {
  let response;
  const req = { userId: restauranteId, restauranteId, role: "restaurante", params, body, ...user,
    get: () => operationId };
  const res = {
    code: 200, status(code) { this.code = code; return this; },
    set() { return this; },
    json(data) { response = { status: this.code, data }; return this; },
  };
  return Promise.resolve(fn(req, res)).then(() => response);
}

before(async () => {
  const [rows] = await pool.query("SELECT @@port port, DATABASE() db, @@datadir dir");
  assert.equal(rows[0].port, 33417);
  assert.equal(rows[0].db, "movyo_lan_lab");
  assert.match(rows[0].dir, /[\\/]tmp[\\/]movyo-lan[\\/]lab-data[\\/]$/i);
  if (process.env.MOVYO_REPLICATION_LAB === "1") {
    for (const model of [Pedido, Mesa, Caixa, Insumo, api("./models/AuditLog"),
      api("./models/CaixaMovimento"), api("./models/MovimentoEstoque")]) await model.sync();
    await createMysqlOperationalChanges(pool).installCapture({ replace: true });
  }
  const operador = await Operador.create({ restauranteId, nome: "Operador laboratório", pin: "5518" });
  await Caixa.create({ restauranteId, operadorId: operador._id, abertoEm: new Date() });
});
after(() => pool.end());

test("rotas de balcão, comanda, caixa e estoque processam repetição uma única vez", {
  skip: process.env.MOVYO_CANCELLATION_ONLY === "1",
}, async () => {
  const { guardedOperation } = api("./middlewares/guardedOperations");
  const balcao = api("./controllers/balcaoController");
  const mesaController = api("./controllers/mesaController");
  const caixa = api("./controllers/caixaController");
  const estoque = api("./controllers/estoque/movimentos.controller");
  const comanda = await Pedido.create({ restaurante: restauranteId, origem: "mesa" });
  const mesa = await Mesa.create({ restauranteId, numero: "95", pedidoAtualId: comanda._id });
  const insumo = await Insumo.create({ restauranteId, nome: "Teste LAN", unidadePadrao: "un", baseUnit: "un" });
  const commandList = [
    [balcao.abrirPedidoBalcao, "balcao.abrir", { restauranteId, itens: [item("Balcão", 10)] }, {}],
    [mesaController.adicionarItensMesaPainel, "comanda.adicionar", { itens: [item("Comanda", 15)] }, { mesaId: mesa._id }],
    [caixa.movimentarCaixa, "caixa.movimento", { tipo: "suprimento", valor: 7.41 }, { restauranteId }],
    [estoque.criarMovimentoManual, "estoque.movimento", { tipo: "entrada", quantidade: 5 }, { id: insumo._id }],
  ];
  for (const [handler, command, body, params] of commandList) {
    const execute = guardedOperation(command, handler);
    const key = randomUUID();
    const results = await Promise.all([call(execute, body, params, key), call(execute, body, params, key)]);
    assert.ok(results[0].status < 400, command + ": " + JSON.stringify(results[0]));
    assert.deepEqual(results[0], results[1]);
  }
  const [orders] = await pool.query("SELECT id FROM pedidos WHERE restaurante=? AND origem='balcao'", [restauranteId]);
  assert.equal(orders.length, 1);
  assert.equal((await Pedido.findById(comanda._id)).itens.length, 1);
  const [cash] = await pool.query("SELECT id FROM caixa_movimentos WHERE restauranteId=? AND tipo='suprimento'", [restauranteId]);
  assert.equal(cash.length, 1);
  assert.equal((await Insumo.findById(insumo._id)).quantidadeBase, 5);
  const [moves] = await pool.query("SELECT id FROM movimentos_estoque WHERE restauranteId=? AND insumoId=?", [restauranteId, insumo._id]);
  assert.equal(moves.length, 1);
});

test("PIN e versão do pedido bloqueiam cancelamento incorreto ou repetido", async () => {
  const { cancelarItemPedido, cancelarPedido, listarPedidosPorRestaurante } = api("./controllers/pedidoController");
  const user = { role: "garcom", garcom: { permissoes: { cancelarPedido: true } }, garcomId: id() };
  const pedido = await Pedido.create({
    restaurante: restauranteId, itens: [item("A", 20), item("B", 10)], descontoValor: 3,
    valorDesconto: 3, totalBruto: 30, total: 32, valorTotal: 32, taxaEntrega: 5,
  });
  const params = { pedidoId: pedido._id, itemIndex: "0" };
  const body = { pinGerente: "5518", itensEsperados: pedido.itens };
  await assert.rejects(Auth.autorizarCancelamento({ ...user, body: { pinGerente: "0000" } }, restauranteId), { code: "PIN_GERENTE_INVALIDO" });
  assert.equal((await call(cancelarItemPedido, { ...body, pinGerente: "9999" }, params, undefined, user)).status, 403);
  assert.equal((await call(cancelarPedido, { pinGerente: "9999" }, params, undefined, user)).status, 403);
  assert.equal((await call(cancelarItemPedido, { pinGerente: "5518" }, params, undefined, user)).status, 428);
  const outcomes = await Promise.all([call(cancelarItemPedido, body, params, undefined, user), call(cancelarItemPedido, body, params, undefined, user)]);
  assert.deepEqual(outcomes.map((result) => result.status).sort(), [200, 409], JSON.stringify(outcomes));
  const atual = await Pedido.findById(pedido._id);
  assert.equal(atual.itens.length, 1);
  assert.equal(atual.itens[0].nome, "B");
  assert.equal(atual.itensCancelados.length, 1);
  assert.equal(atual.valorTotal, 12);
  const list = await call(listarPedidosPorRestaurante, {}, { restauranteId }, undefined, {
    query: { status: atual.status, skipCount: "1" },
  });
  assert.equal(list.status, 200);
  assert.equal(list.data.pedidos.find(({ id: pedidoId }) => pedidoId === pedido._id)?.itensCancelados[0]?.item?.nome, "A");
});

test("comandos reais sincronizam os mesmos registros e valores após resposta perdida", {
  skip: process.env.MOVYO_REPLICATION_LAB !== "1",
}, async () => {
  const tables = {
    pedidos: "restaurante", mesas: "restauranteId", caixa_sessoes: "restauranteId",
    caixa_movimentos: "restauranteId", insumos: "restauranteId", movimentos_estoque: "restauranteId",
    audit_logs: "restauranteId",
  };
  const mysql = api("mysql2/promise");
  const remoteFile = process.env.MOVYO_CLOUD_TEST_DATABASE_FILE;
  const remote = remoteFile ? JSON.parse(readFileSync(remoteFile, "utf8")) : null;
  if (remote) {
    assert.match(remote.database, /^mvyoqa_[0-9a-f]{10}$/);
    assert.equal(remote.user, remote.database);
    assert.match(remote.password, /^[a-f0-9]{64}$/);
  }
  const cloudConfig = remote
    ? { host: "127.0.0.1", port: 33418, user: remote.user, database: remote.database, password: remote.password }
    : { host: "127.0.0.1", port: 33417, user: "movyo_lab", password: db, database: "movyo_journal_cloud_smoke" };
  const cloudPool = mysql.createPool({ host: cloudConfig.host, port: cloudConfig.port, user: cloudConfig.user,
    password: cloudConfig.password, database: cloudConfig.database, timezone: "-03:00" });
  async function cloneSchema(table) {
    const [[row]] = await pool.query(`SHOW CREATE TABLE ${table}`);
    await cloudPool.query(row["Create Table"].replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS "));
  }
  async function cloneRestaurantRows(table, owner) {
    await cloneSchema(table);
    const [rows, fields] = await pool.execute(`SELECT * FROM ${table} WHERE ${owner}=?`, [restauranteId]);
    if (!rows.length) return;
    const columns = fields.map((field) => "\x60" + field.name + "\x60");
    const insert = `INSERT INTO ${table} (${columns.join(",")}) VALUES (${fields.map(() => "?").join(",")})`;
    for (const row of rows) await cloudPool.execute(insert, fields.map(({ name }) => row[name]));
  }
  let storeRuntime;
  try {
    if (remote) {
      const [[source]] = await pool.query("SELECT @@server_uuid AS serverId");
      const [[target]] = await cloudPool.query("SELECT @@server_uuid AS serverId, DATABASE() AS db");
      assert.equal(target.db, remote.database);
      assert.notEqual(target.serverId, source.serverId);
    }
    const comanda = await Pedido.create({ restaurante: restauranteId, origem: "mesa" });
    const mesa = await Mesa.create({ restauranteId, numero: "96", pedidoAtualId: comanda._id });
    const mesaLivre = await Mesa.create({ restauranteId, numero: "97" });
    const insumo = await Insumo.create({ restauranteId, nome: "Estoque replicado", unidadePadrao: "un", baseUnit: "un" });
    const operador = await Operador.findOne({ restauranteId });
    const Restaurante = api("./models/Restaurante");
    await Restaurante.sync();
    await Restaurante.create({ _id: restauranteId, nome: "Loja isolada da homologação" });
    await cloneSchema("restaurantes");
    await cloudPool.execute("INSERT INTO restaurantes (id) VALUES (?)", [restauranteId]);
    for (const [table, owner] of Object.entries(tables)) {
      await cloneRestaurantRows(table, owner);
    }
    const localRows = createMysqlOperationalChanges(pool);
    const cloudRows = createMysqlOperationalChanges(cloudPool);
    const staged = await Promise.all([pool, cloudPool].map(async (database) => {
      const repository = createMysqlOperationalJournal(database);
      await repository.initialize();
      return createOperationalJournal(repository);
    }));
    const [local, cloud] = staged;
    await localRows.installCapture({ replace: true, writer: "store" });
    if (remote) await cloudRows.checkWriterFence("cloud");
    else await cloudRows.installCapture({ replace: true, writer: "cloud" });
    // Simula o provisionamento antes da queda, em duas bases isoladas e na mesma geração.
    for (let index = 0; index < staged.length; index++) {
      const repo = createMysqlOperationalJournal([pool, cloudPool][index]);
      await repo.transaction(restauranteId, async (tx) => {
        assert.equal(tx.authority.holder, "cloud");
        if (index === 1) await tx.storeAuthority(await local.authority(restauranteId));
      });
    }
    const state = await local.authority(restauranteId);
    const oldScope = { restaurantId: restauranteId, writer: "cloud", generation: state.generation };
    const seededId = id();
    await cloudPool.execute("INSERT INTO insumos (id, restauranteId, nome) VALUES (?, ?, ?)", [seededId, restauranteId, "Base copiada"]);
    await cloudPool.execute("UPDATE insumos SET nome=? WHERE id=?", ["Base divergente", insumo._id]);
    const enroll = () => provisionOperationalStore({ cloudPool, storePool: pool, restaurantId: restauranteId, writer: "store" });
    await assert.rejects(enroll(), { code: "BASELINE_DIVERGED" });
    assert.equal((await cloud.authority(restauranteId)).holder, oldScope.writer);
    await cloudPool.execute("UPDATE insumos SET nome=? WHERE id=?", [insumo.nome, insumo._id]);
    const provisioned = await enroll();
    assert.equal(provisioned.inserted, 1);
    assert.equal((await Insumo.findById(seededId)).nome, "Base copiada");
    const repeatedEnrollment = await enroll();
    assert.deepEqual(repeatedEnrollment, { ...provisioned, inserted: 0 });
    const scope = { restaurantId: restauranteId, writer: "store", generation: provisioned.generation };
    const directWrite = (database) => database.execute("UPDATE insumos SET nome=nome WHERE id=?", [insumo._id]);
    await assert.rejects(directWrite(cloudPool), /MOVYO_WRITE_FENCED/);
    await assert.rejects(directWrite(pool), /MOVYO_WRITE_REQUIRES_JOURNAL/);
    const cloudOrigin = "https://cloud.movyo.test";
    const storeOrigin = "https://store.movyo.test";
    const token = randomUUID();
    const runtime = createOperationalSyncRuntime({
      pool: cloudPool, cloudConfig: JSON.stringify([
        { restaurantId: restauranteId, writer: "store", tokenDigest: createHash("sha256").update(token).digest("hex") },
      ]),
    });
    storeRuntime = createOperationalSyncRuntime({
      pool, storeConfig: JSON.stringify({ ...scope, origin: cloudOrigin, token }),
    });
    await Promise.all([runtime.initialize(), storeRuntime.initialize()]);
    const installedRoot = path.dirname(process.env.MOVYO_JOURNAL_TEST_API_ROOT);
    const appModules = [
      "desktop front movyo/src/services/operationalRouting.mjs",
      "movyo hub/src/api/operationalRouting.mjs",
    ];
    let wan = false;
    function getReply(handler, params = {}, actor = {}) {
      const req = { restauranteId, role: "restaurante", params, ...actor };
      const res = {
        code: 200, set() {}, status(code) { this.code = code; return this; },
        json(data) { return { status: this.code, data }; },
      };
      return handler(req, res, (error) => { throw error; });
    }
    const clients = await Promise.all(appModules.map(async (filename) => {
      const { createOperationalRouting } = await import(pathToFileURL(path.join(installedRoot, filename)));
      return createOperationalRouting({
        cloudUrl: cloudOrigin, lanOrigin: () => storeOrigin, describeRoute: (config) => config.url,
        getSession: async () => ({ restaurantId: restauranteId, token: "cloud-test",
          local: { restaurantId: restauranteId, origin: storeOrigin, token: "store-test" } }),
        probe(origin, credential) {
          const isCloud = origin === cloudOrigin;
          assert.equal(credential, isCloud ? "cloud-test" : "store-test");
          return isCloud && !wan ? { status: 0 } : getReply(isCloud ? runtime.status : storeRuntime.status);
        },
        async lookupReceipt(origin, credential, operationId) {
          assert.equal(origin, cloudOrigin);
          assert.equal(credential, "cloud-test");
          const response = await getReply(runtime.receipt, { operationId });
          return response.status === 200 ? response.data : null;
        },
      });
    }));
    const balcao = api("./controllers/balcaoController");
    const mesaController = api("./controllers/mesaController");
    const dinheiro = api("./controllers/caixaController");
    const estoque = api("./controllers/estoque/movimentos.controller");
    const { withMysqlConnection } = api("./db/transactionContext");
    const commandList = [
      [balcao.abrirPedidoBalcao, "balcao.abrir", { restauranteId, itens: [item("Balcão LAN", 19)] }, {}, "/api/balcao"],
      [mesaController.adicionarItensMesaPainel, "comanda.adicionar", { itens: [item("Comanda LAN", 12)] }, { mesaId: mesa._id },
        `/api/garcons/app/mesa/${mesa._id}/itens`],
      [dinheiro.movimentarCaixa, "caixa.movimento", { tipo: "suprimento", valor: 7.41 }, { restauranteId }, `/api/caixa/${restauranteId}/movimento`],
      [estoque.criarMovimentoManual, "estoque.movimento", { tipo: "entrada", quantidade: 7 }, { id: insumo._id },
        `/api/estoque/insumos/${insumo._id}/movimentos`],
      [mesaController.abrirMesaPainel, "comanda.abrir", {}, { mesaId: mesaLivre._id },
        `/api/mesas/${mesaLivre._id}/abrir`],
      [mesaController.registrarPagamentoMesaPainel, "comanda.pagamento", { metodo: "dinheiro", valor: 12 },
        { mesaId: mesa._id }, `/api/mesas/${mesa._id}/pagamento`],
      [dinheiro.fecharCaixa, "caixa.fechar", { pin: "5518", saldoFinalInformado: 19.41 }, { restauranteId },
        `/api/caixa/${restauranteId}/fechar`],
      [dinheiro.abrirCaixa, "caixa.abrir", { pin: "5518", operadorId: operador._id, saldoInicial: 20 }, { restauranteId },
        `/api/caixa/${restauranteId}/abrir`],
    ];
    const lostResponses = [];
    for (const [index, [handler, command, body, params, url]] of commandList.entries()) {
      const client = clients[index % clients.length];
      const request = () => ({ url, method: "post", data: body });
      const config = await client.route(request());
      assert.equal(config.baseURL, storeOrigin);
      assert.equal(config.headers.Authorization, "Bearer store-test");
      const route = createOperationRoute({
        command, handler, journal: local, resolveScope: async () => scope, withConnection: withMysqlConnection,
        captureChanges: localRows.capture,
      });
      const operationId = config.headers["X-Movyo-Operation-Id"];
      const result = await call(route, body, params, operationId);
      assert.ok(result.status < 400, JSON.stringify(result));
      client.settle(config, index > 1);
      if (index < 2) lostResponses.push({ client, request, result, operationId });
    }
    const pending = await local.pending(scope);
    assert.equal(pending.length, commandList.length);
    assert.ok(pending.every((entry) => entry.result.changes.length));
    assert.ok(pending.every((entry) => !Object.hasOwn(entry.payload.body || {}, "pin")));
    let loseResponse = true;
    const upstream = createStoreRecoveryUpstream({
      origin: "https://cloud.movyo.test", token,
      fetchImpl: async (url, options) => {
        const action = url.pathname.split("/").pop();
        const req = { params: { action }, body: JSON.parse(options.body), get: (key) => options.headers[key] };
        const res = {
          code: 200, status(code) { this.code = code; return this; },
          json(data) { return new Response(JSON.stringify(data), { status: this.code }); },
        };
        const response = await runtime.receiver(req, res, (error) => { throw error; });
        if (loseResponse && response.ok) { loseResponse = false; throw new Error("recibo perdido"); }
        return response;
      },
    });
    await assert.rejects(recoverCloudWriter({ journal: local, upstream, scope }), /recibo perdido/);
    await assert.rejects(directWrite(cloudPool), /MOVYO_WRITE_FENCED/);
    await recoverCloudWriter({ journal: local, upstream, scope });
    wan = true;
    for (const { client, request, result, operationId } of lostResponses) {
      const wrongActor = await getReply(runtime.receipt, { operationId }, { role: "garcom", garcomId: id() });
      assert.equal(wrongActor.status, 404);
      const resolved = await client.route(request());
      const restored = await resolved.adapter(resolved);
      assert.deepEqual(restored.data, JSON.parse(JSON.stringify(result.data)));
      assert.equal(restored.status, result.status);
      const current = await client.route({ method: "get", url: `/api/caixa/${restauranteId}/atual` });
      assert.equal(current.baseURL, cloudOrigin);
    }
    await assert.rejects(directWrite(pool), /MOVYO_WRITE_FENCED/);
    await directWrite(cloudPool);
    for (const [table, owner] of Object.entries(tables)) {
      const sql = `SELECT * FROM ${table} WHERE ${owner}=? ORDER BY id`;
      const [[source], [target]] = await Promise.all([pool.execute(sql, [restauranteId]), cloudPool.execute(sql, [restauranteId])]);
      assert.deepEqual(source, target, table);
    }
  } finally {
    storeRuntime?.close();
    await cloudPool.end();
  }
});
