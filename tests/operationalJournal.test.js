const test = require("node:test");
const assert = require("node:assert/strict");
const { createOperationalJournal } = require("../lib/operationalJournal");
const { recoverCloudWriter, replicateStoreOperations } = require("../lib/operationalRecovery");

function fixture() {
  let state = { holder: "store-a", generation: 7, sequence: 0 };
  let receipts = new Map();
  let applied = [];
  let pending = Promise.resolve();
  const repository = {
    transaction(_id, work) {
      const result = pending.then(async () => {
        const next = structuredClone({ state, receipts, applied });
        const result = await work({
          authority: next.state,
          get: async (id) => next.receipts.get(id) || null,
          append: async (receipt) => { next.receipts.set(receipt.operationId, receipt); },
          listPending: async () => [...next.receipts.values()].filter((receipt) => !receipt.confirmed),
          storeAuthority: async (authority) => { next.state = authority; },
          confirmThrough: async (sequence) => {
            for (const receipt of next.receipts.values()) {
              if (receipt.sequence <= sequence) receipt.confirmed = true;
            }
          },
          connection: { apply: (payload) => next.applied.push(payload) },
        });
        ({ state, receipts, applied } = next);
        return result;
      });
      pending = result.catch(() => undefined);
      return result;
    },
  };
  return {
    journal: createOperationalJournal(repository),
    applied: () => applied,
    state: () => state,
  };
}

const operation = (command, key, payload = { amount: 7.41 }) => ({
  restaurantId: "restaurant-1", writer: "store-a", generation: 7,
  operationId: key, command, payload,
});
const handler = async (connection, payload) => {
  connection.apply(payload);
  return { ok: true, id: "receipt-test" };
};

test("a loja continua autorizada após duas quedas com replicação sem duplicidade", async () => {
  const local = fixture(), cloud = fixture();
  const scope = { restaurantId: "restaurant-1", writer: "store-a", generation: 7 };
  let reachable = false, loseResponse = true;
  const upstream = { async receive(entry) {
    if (!reachable) throw new Error("sem internet");
    const confirmation = await cloud.journal.receive(entry, handler);
    if (loseResponse) { loseResponse = false; throw new Error("resposta perdida"); }
    return { sequence: confirmation.sequence, operationId: entry.operationId };
  } };
  for (const period of [1, 2]) {
    reachable = false;
    for (const command of ["balcao.abrir", "comanda.adicionar", "caixa.movimento", "estoque.movimento"]) {
      await local.journal.run(operation(command, `${period}-${command}`), handler);
    }
    await assert.rejects(replicateStoreOperations({ journal: local.journal, upstream, scope }), /sem internet/);
    reachable = true;
    if (period === 1) await assert.rejects(replicateStoreOperations({ journal: local.journal, upstream, scope }), /resposta perdida/);
    await replicateStoreOperations({ journal: local.journal, upstream, scope });
    assert.equal(local.state().holder, scope.writer);
    assert.equal(cloud.state().holder, scope.writer);
    assert.equal(cloud.applied().length, period * 4);
    assert.equal((await local.journal.pending(scope)).length, 0);
  }
});

test("quatro comandos só aplicam uma vez após o commit e a perda da resposta", async () => {
  const { journal, applied } = fixture();
  for (const type of ["pedido.criar", "comanda.adicionar", "caixa.suprimento", "estoque.baixar"]) {
    const message = operation(type, type + "-0001");
    const [initial, retry] = await Promise.all([journal.run(message, handler), journal.run(message, handler)]);
    assert.equal(initial.replayed, false);
    assert.equal(retry.replayed, true);
    assert.deepEqual(initial.result, retry.result);
  }
  assert.equal(applied().length, 4);
});

test("mesma chave com payload diferente é rejeitada e gravação parcial volta atrás", async () => {
  const { journal, applied } = fixture();
  const message = operation("caixa.suprimento", "cash-0001", { amount: 7.41 });
  await assert.rejects(journal.run(message, async (connection, payload) => {
    connection.apply(payload);
    throw new Error("falha após gravar e antes de confirmar");
  }), /falha após gravar/);
  assert.deepEqual(applied(), []);
  await journal.run(message, handler);
  await assert.rejects(journal.run({ ...message, payload: { amount: 10 } }, handler), { code: "OPERATION_MISMATCH" });
  assert.deepEqual(applied(), [{ amount: 7.41 }]);
});

test("nuvem não grava durante a posse da loja e só a retoma com o lote confirmado", async () => {
  const { journal, applied, state } = fixture();
  const message = operation("comanda.adicionar", "table-0001");
  await journal.run(message, handler);
  await assert.rejects(journal.run({ ...message, writer: "cloud", operationId: "table-0002" }, handler), {
    code: "WRITER_NOT_AUTHORIZED",
  });
  const scope = { restaurantId: message.restaurantId, writer: message.writer, generation: message.generation };
  await assert.rejects(journal.handoff(scope, "cloud"), { code: "PENDING_OPERATIONS" });
  await assert.rejects(journal.confirm(scope, 2), { code: "UNKNOWN_SEQUENCE" });
  await journal.confirm(scope, 1);
  await journal.handoff(scope, "cloud");
  assert.equal(state().generation, 8);
  await assert.rejects(journal.run({ ...message, operationId: "table-0003" }, handler), {
    code: "WRITER_NOT_AUTHORIZED",
  });
  await journal.run({ ...message, operationId: "table-0004", writer: "cloud", generation: 8 }, handler);
  assert.equal(applied().length, 2);
});

test("a réplica exige ordem e um reenvio depois de perder o recibo não repete o efeito", async () => {
  const local = fixture();
  const cloud = fixture();
  const first = operation("comanda.adicionar", "receive-0001");
  const second = operation("estoque.baixar", "receive-0002");
  const create = async (connection, payload, context) => {
    connection.apply(payload);
    return { id: context.entityId("pedido") };
  };
  const created = await local.journal.run(first, create);
  await local.journal.run(second, handler);
  const queued = await local.journal.pending(first);
  await assert.rejects(cloud.journal.receive(queued[1], handler), { code: "OUT_OF_ORDER" });
  assert.deepEqual((await cloud.journal.receive(queued[0], create)).result, created.result);
  assert.match(created.result.id, /^[a-f0-9]{24}$/);
  assert.equal((await cloud.journal.receive(queued[0], create)).replayed, true);
  await assert.rejects(cloud.journal.receive({ ...queued[0], sequence: 2 }, handler), { code: "OPERATION_MISMATCH" });
  await cloud.journal.receive(queued[1], handler);
  assert.deepEqual(cloud.applied(), [{ amount: 7.41 }, { amount: 7.41 }]);
  assert.deepEqual(await cloud.journal.pending(first), []);
  await local.journal.confirm(first, 2);
  assert.deepEqual(await local.journal.pending(first), []);
});

test("queda depois de aplicar operação ou liberar escrita permite retomar sem duplicar", async () => {
  const local = fixture();
  const cloud = fixture();
  const first = operation("comanda.adicionar", "recover-0001");
  const { restaurantId, writer, generation } = first;
  const scope = { restaurantId, writer, generation };
  await local.journal.run(first, handler);
  await local.journal.run(operation("estoque.baixar", "recover-0002"), handler);
  let loseAck = true;
  let loseFinish = true;
  let disconnected = true;
  const upstream = {
    async receive(item) {
      const result = await cloud.journal.receive(item, handler);
      if (loseAck) {
        loseAck = false;
        throw new Error("resposta da operação perdida");
      }
      return { operationId: item.operationId, sequence: result.sequence };
    },
    ready(scope) {
      if (disconnected) throw new Error("nuvem ainda indisponível");
      return cloud.journal.authority(scope.restaurantId);
    },
    async finish(message, sequence) {
      const result = await cloud.journal.handoff(message, "cloud", sequence);
      if (loseFinish) {
        loseFinish = false;
        throw new Error("resposta da transferência perdida");
      }
      return result;
    },
  };
  const recover = () => recoverCloudWriter({ journal: local.journal, upstream, scope });
  await assert.rejects(recover(), /operação perdida/);
  await assert.rejects(cloud.journal.handoff(scope, "cloud", 2), { code: "SEQUENCE_MISMATCH" });
  assert.equal(local.state().holder, "store-a");
  await assert.rejects(recover(), /nuvem ainda indisponível/);
  assert.equal(local.state().holder, "store-a");
  disconnected = false;
  await assert.rejects(recover(), /transferência perdida/);
  assert.equal(local.state().holder, "cloud");
  assert.equal(cloud.applied().length, 2);
  await assert.rejects(local.journal.run(operation("caixa.suprimento", "recover-0003"), handler), {
    code: "WRITER_NOT_AUTHORIZED",
  });
  await cloud.journal.run({ ...operation("caixa.suprimento", "recover-0004"), writer: "cloud", generation: 8 }, handler);
  assert.deepEqual(await recover(), { holder: "cloud", generation: 8, sequence: 3 });
  assert.equal(cloud.applied().length, 3);
});
