const test = require("node:test");
const assert = require("node:assert/strict");
const { createOperationRoute } = require("../middlewares/operationRoute");
const { withMysqlConnection, currentMysqlConnection } = require("../db/transactionContext");

test("a rota reaproveita a resposta e só emite eventos depois do commit", async () => {
  const connection = {};
  const order = [];
  let memorized;
  const journal = { async run(message, work) {
    assert.equal(message.restaurantId, "rest-test");
    if (!memorized) {
      memorized = await work(connection, message.payload);
      order.push("commit");
    }
    return { result: memorized };
  } };
  const handler = async (req, res) => {
    assert.equal(currentMysqlConnection(), connection);
    req.io.to("room-1").emit("movimento", req.body.valor);
    res.status(201).json({ ok: true, valor: req.body.valor });
  };
  const execute = createOperationRoute({
    command: "caixa.movimento", handler, journal, withConnection: withMysqlConnection,
    resolveScope: async () => ({ writer: "cloud", generation: 1 }),
  });
  const req = {
    restauranteId: "rest-test", body: { valor: 7.41 },
    get: () => "tst-operation-1",
    io: { to: (room) => ({ emit: (event, value) => order.push([room, event, value]) }) },
  };
  const responses = [];
  const res = { status(status) { this.code = status; return this; }, json(body) { responses.push([this.code, body]); } };
  await execute(req, res);
  await execute(req, res);
  assert.deepEqual(order, ["commit", ["room-1", "movimento", 7.41]]);
  assert.deepEqual(responses, [[201, { ok: true, valor: 7.41 }], [201, { ok: true, valor: 7.41 }]]);
});

test("resposta de erro deve sair da transação como falha sem emitir eventos", async () => {
  let rollback = false;
  const result = [];
  const execute = createOperationRoute({
    command: "estoque.movimento",
    handler: async (req, res) => {
      req.io.to("room-1").emit("estoque", 0);
      res.status(409).json({ message: "saldo insuficiente" });
    },
    journal: { async run(_message, work) {
      try { await work({}, {}); } catch (error) { rollback = true; throw error; }
      assert.fail("O erro deveria abortar a transação.");
    } },
    withConnection: withMysqlConnection, resolveScope: async () => ({ writer: "cloud", generation: 1 }),
  });
  await execute({ restauranteId: "rest-test", body: {}, get: () => "stock-op-1",
    io: { to: () => ({ emit: () => assert.fail("Evento antes de confirmar.") }) } },
  { status(status) { this.code = status; return this; }, json(body) { result.push([this.code, body]); } });
  assert.equal(rollback, true);
  assert.deepEqual(result, [[409, { message: "saldo insuficiente" }]]);
});
