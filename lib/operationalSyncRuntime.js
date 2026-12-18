const { randomUUID } = require("node:crypto");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");
const { createMysqlOperationalChanges } = require("../db/mysqlOperationalChanges");
const { createOperationalJournal } = require("./operationalJournal");
const { recoverCloudWriter, replicateStoreOperations } = require("./operationalRecovery");
const { createCloudRecoveryHandler, createStoreRecoveryUpstream } = require("./operationalRecoveryPeer");
const { actor } = require("../middlewares/operationRoute");

const commands = [
  "balcao.abrir", "balcao.adicionar", "balcao.pagamento", "balcao.fechar",
  "comanda.abrir", "comanda.adicionar", "comanda.pagamento", "comanda.fechar",
  "caixa.abrir", "caixa.movimento", "caixa.fechar", "estoque.movimento",
];
const validId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/.test(value);
const validWriter = (value) => typeof value === "string" && value !== "cloud" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

function createOperationalSyncRuntime({ pool, cloudConfig, storeConfig }) {
  if (!cloudConfig && !storeConfig) return null;
  if (cloudConfig && storeConfig) throw new Error("Configure a API como nuvem ou como servidor da loja.");
  const repository = createMysqlOperationalJournal(pool);
  const journal = createOperationalJournal(repository);
  const rows = createMysqlOperationalChanges(pool);
  function statusFor(available, side, configuredWriter, configuredOrigin) {
    return async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const restaurantId = String(req.restauranteId);
      const writer = configuredWriter(restaurantId);
      if (!writer) return res.status(404).json({ code: "OPERATION_SYNC_NOT_CONFIGURED" });
      if (!available()) return res.status(503).json({ code: "RECOVERY_UNAVAILABLE" });
      try {
        const { holder, generation } = await journal.authority(restaurantId);
        return res.json({
          restaurantId, side, writer, holder, generation, commands, operationId: randomUUID(),
          storeOrigin: configuredOrigin?.(restaurantId),
        });
      } catch (error) { return next(error); }
    };
  }
  function receiptFor(available, configuredWriter) {
    return async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const restaurantId = String(req.restauranteId);
      if (!configuredWriter(restaurantId) || !available()) return res.status(404).json({ code: "RECEIPT_NOT_FOUND" });
      if (!/^[\da-f-]{36}$/i.test(req.params.operationId)) return res.status(400).json({ code: "INVALID_OPERATION" });
      try {
        const receipt = await journal.receipt(restaurantId, req.params.operationId);
        const expected = receipt?.payload?.request?.actor || receipt?.payload?.actor;
        if (expected !== actor(req) || !Number.isInteger(receipt?.result?.status)) {
          return res.status(404).json({ code: "RECEIPT_NOT_FOUND" });
        }
        return res.json({ status: receipt.result.status, body: receipt.result.body });
      } catch (error) { return next(error); }
    };
  }
  if (cloudConfig) {
    const credentials = new Map();
    for (const { restaurantId, writer, tokenDigest, storeOrigin } of JSON.parse(cloudConfig)) {
      if (!validId(restaurantId) || !validWriter(writer) || !/^[0-9a-f]{64}$/.test(tokenDigest) ||
          credentials.has(restaurantId)) throw new Error("Cadastro de sincronização inválido.");
      const address = storeOrigin ? new URL(storeOrigin) : null;
      if (address && (address.protocol !== "https:" || address.username || address.password ||
          address.pathname !== "/" || address.search || address.hash)) throw new Error("Endereço HTTPS da loja inválido.");
      credentials.set(restaurantId, { writer, tokenDigest: Buffer.from(tokenDigest, "hex"), storeOrigin: address?.origin });
    }
    const applyByCommand = new Map(commands.map((name) => [name, async (connection, payload, scope) => {
      await rows.apply(connection, payload?.changes, scope.restaurantId);
      return payload.result || { ok: true };
    }]));
    const receive = createCloudRecoveryHandler({ journal, credentials, applyByCommand });
    let ready = false;
    return {
      async initialize() {
        if (!credentials.size) { ready = true; return; }
        await repository.initialize();
        await rows.checkWriterFence("cloud");
        ready = true;
      },
      enabledFor(restaurantId) { return credentials.has(restaurantId); },
      status: statusFor(() => ready, "cloud", (id) => credentials.get(id)?.writer, (id) => credentials.get(id)?.storeOrigin),
      receipt: receiptFor(() => ready, (id) => credentials.get(id)?.writer),
      receiver(req, res, next) {
        if (!ready) return res.status(503).json({ code: "RECOVERY_UNAVAILABLE" });
        return receive(req, res, next);
      },
    };
  }

  const { restaurantId, writer, generation, origin, token } = JSON.parse(storeConfig);
  if (!validId(restaurantId) || !validWriter(writer) || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("Cadastro do servidor da loja inválido.");
  }
  const upstream = createStoreRecoveryUpstream({ origin, token });
  const scope = { restaurantId, writer, generation };
  let ready = false;
  let timer;
  let syncing = false;
  return {
    async initialize() {
      await repository.initialize();
      await rows.checkWriterFence(writer);
      const state = await journal.authority(restaurantId);
      if ((state.holder !== writer || state.generation !== generation) &&
          (state.holder !== "cloud" || state.generation !== generation + 1)) {
        throw new Error("A instância local ainda não recebeu a autoridade provisionada.");
      }
      ready = true;
      if (timer) return;
      timer = setInterval(async () => {
        if (syncing) return;
        syncing = true;
        try {
          const state = await journal.authority(restaurantId);
          if (state.holder === writer && state.generation === generation) {
            await replicateStoreOperations({ journal, upstream, scope });
          } else {
            // Finaliza uma transferência que foi iniciada por uma versão antiga.
            await recoverCloudWriter({ journal, upstream, scope });
            clearInterval(timer);
          }
        } catch (error) {
          console.warn("Movyo: sincronização da loja pendente.", error.code || error.message);
        } finally {
          syncing = false;
        }
      }, 10_000);
      timer.unref();
    },
    resolveScope(req) {
      if (!ready || String(req.restauranteId) !== restaurantId) {
        throw Object.assign(new Error("Servidor da loja indisponível para esta conta."), { code: "WRITER_NOT_AUTHORIZED" });
      }
      return scope;
    },
    enabledFor(id) { return id === restaurantId; },
    status: statusFor(() => ready, "store", (id) => id === restaurantId ? writer : null),
    receipt: receiptFor(() => ready, (id) => id === restaurantId ? writer : null),
    captureChanges: rows.capture,
    close() { clearInterval(timer); },
  };
}

module.exports = { createOperationalSyncRuntime };
