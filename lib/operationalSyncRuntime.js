const { randomUUID } = require("node:crypto");
const { createMysqlOperationalJournal } = require("../db/mysqlOperationalJournal");
const { createMysqlOperationalChanges } = require("../db/mysqlOperationalChanges");
const { createOperationalJournal } = require("./operationalJournal");
const { recoverCloudWriter, replicateStoreOperations } = require("./operationalRecovery");
const { createCloudRecoveryHandler, createStoreRecoveryUpstream } = require("./operationalRecoveryPeer");
const { actor } = require("../middlewares/operationRoute");
const { createExternalIngress } = require("./externalOrderIngress");
const { withMysqlConnection } = require("../db/transactionContext");
const { createOperationalRegistration } = require("./operationalRegistration");

const commands = [
  "balcao.abrir", "balcao.adicionar", "balcao.pagamento", "balcao.fechar",
  "comanda.abrir", "comanda.adicionar", "comanda.pagamento", "comanda.fechar",
  "caixa.abrir", "caixa.movimento", "caixa.fechar", "estoque.movimento",
  "pedido.status", "pedido.cancelar", "pedido.item.cancelar", "pedido.cozinha.pronto",
  "pedido.cozinha.mesa", "pedido.cozinha.cliente", "pedido.balcao", "pedido.pagamento",
  "pedido.item.entregar", "pedido.entregar", "pedido.externo.caixa",
];
const validId = (value) => typeof value === "string" && /^[0-9a-f]{24}$/.test(value);
const validWriter = (value) => typeof value === "string" && value !== "cloud" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

function createOperationalSyncRuntime({ pool, cloudConfig, storeConfig }) {
  if (!cloudConfig && !storeConfig) return null;
  if (cloudConfig && storeConfig) throw new Error("Configure a API como nuvem ou como servidor da loja.");
  const repository = createMysqlOperationalJournal(pool);
  const journal = createOperationalJournal(repository);
  const rows = createMysqlOperationalChanges(pool);
  const externalIngress=createExternalIngress(pool,repository);
  function statusFor(available, side, configuredWriter, configuredOrigin) {
    return async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const restaurantId = String(req.restauranteId);
      if (!available()) return res.status(503).json({ code: "RECOVERY_UNAVAILABLE" });
      try {
        const writer = await configuredWriter(restaurantId);
        if (!writer) return res.status(404).json({ code: "OPERATION_SYNC_NOT_CONFIGURED" });
        const { holder, generation } = await journal.authority(restaurantId);
        return res.json({
          restaurantId, side, writer, holder, generation, commands, operationId: randomUUID(),
          storeOrigin: await configuredOrigin?.(restaurantId),
        });
      } catch (error) { return next(error); }
    };
  }
  function receiptFor(available, configuredWriter) {
    return async (req, res, next) => {
      res.set("Cache-Control", "no-store");
      const restaurantId = String(req.restauranteId);
      if (!available()) return res.status(503).json({ code: "RECOVERY_UNAVAILABLE" });
      if (!/^[\da-f-]{36}$/i.test(req.params.operationId)) return res.status(400).json({ code: "INVALID_OPERATION" });
      try {
        if (!await configuredWriter(restaurantId)) return res.status(404).json({ code: "RECEIPT_NOT_FOUND" });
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
    const registration=createOperationalRegistration(pool,repository,credentials);
    const receive = createCloudRecoveryHandler({ journal, credentials:registration, applyByCommand, updateAddress:registration.updateAddress,externalIngress });
    let ready = false;
    return {
      async initialize() {
        await repository.initialize();
        await rows.checkWriterFence("cloud");
        await registration.initialize();
        await externalIngress.initialize();
        ready = true;
      },
      registration,
      enabledFor:registration.enabledFor,
      status: statusFor(() => ready, "cloud", async id=>(await registration.get(id))?.writer, async id=>(await registration.get(id))?.storeOrigin),
      receipt: receiptFor(() => ready, async id=>(await registration.get(id))?.writer),
      receiver(req, res, next) {
        if (!ready) return res.status(503).json({ code: "RECOVERY_UNAVAILABLE" });
        return receive(req, res, next);
      },
    };
  }

  const { restaurantId, writer, generation, origin, token, ingressProtocol } = JSON.parse(storeConfig);
  if (!validId(restaurantId) || !validWriter(writer) || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("Cadastro do servidor da loja inválido.");
  }
  const upstream = createStoreRecoveryUpstream({ origin, token });
  const scope = { restaurantId, writer, generation };
  let ready = false;
  let timer;
  let syncing = false;
  let announced = false;
  let notifyExternalOrder;
  return {
    async initialize() {
      await repository.initialize();
      await rows.checkWriterFence(writer);
      if(ingressProtocol===2) await externalIngress.initialize();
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
            if(ingressProtocol===2) {
              const {events}=await upstream.pendingExternal(scope);
              for(const event of events) {
                const imported=await externalIngress.apply(scope,event,rows);
                const {getCaixaAberto,recalcularCaixa}=require("../services/caixaService");
                await journal.run({...scope,operationId:"external-cash:"+event.eventId,command:"pedido.externo.caixa",
                  payload:{eventId:event.eventId,pedidoId:event.current.id}},connection=>withMysqlConnection(connection,async()=>{
                  const captured=await rows.capture(connection,restaurantId,async()=>{
                    const caixa=await getCaixaAberto(restaurantId);
                    if(caixa)await recalcularCaixa(caixa._id||caixa.id);
                    return {ok:true};
                  });
                  return {status:200,body:captured.result,changes:captured.changes};
                }));
                await upstream.acknowledgeExternal(scope,event.eventId);
                if(imported)notifyExternalOrder?.(restaurantId,event.current.id,!event.previous);
              }
              if(events.length)await replicateStoreOperations({journal,upstream,scope});
            }
            if (!announced && process.env.MOVYO_TLS_HOST) {
              const address=`https://${process.env.MOVYO_TLS_HOST}:${process.env.MOVYO_TLS_PORT || 17633}`;
              await upstream.address(scope,address);
              announced=true;
            }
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
    setExternalOrderNotifier(notify) { notifyExternalOrder=notify; },
    close() { clearInterval(timer); },
  };
}

module.exports = { createOperationalSyncRuntime };
