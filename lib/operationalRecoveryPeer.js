const { createHash, timingSafeEqual } = require("node:crypto");

const digest = (value) => createHash("sha256").update(value).digest();

function createCloudRecoveryHandler({ journal, credentials, applyByCommand, updateAddress,externalIngress }) {
  const conflicts = new Set(["OUT_OF_ORDER", "OPERATION_MISMATCH", "WRITER_NOT_AUTHORIZED",
    "PENDING_OPERATIONS", "SEQUENCE_MISMATCH", "UNKNOWN_SEQUENCE", "REPLICA_DIVERGED", "EXTERNAL_ORDER_CONFLICT"]);
  return async (req, res, next) => {
    const { restaurantId, writer, generation } = req.body || {};
    let expected;
    try { expected = await credentials.get(restaurantId); } catch (error) { return next(error); }
    const header = req.get("Authorization") || "";
    const match = /^Bearer ([^ ]+)$/.exec(header);
    if (!match || !expected || writer === "cloud" || expected.writer !== writer ||
        !timingSafeEqual(digest(match[1]), expected.tokenDigest)) {
      return res.status(403).json({ code: "RECOVERY_FORBIDDEN" });
    }

    const scope = { restaurantId, writer, generation };
    try {
      if (req.params.action === "external-pending" && externalIngress) return res.json({events:await externalIngress.pending(scope)});
      if (req.params.action === "external-ack" && externalIngress) return res.json(await externalIngress.acknowledge(scope,req.body.eventId));
      if (req.params.action === "address" && updateAddress) return res.json(await updateAddress(restaurantId,writer,req.body.storeOrigin));
      if (req.params.action === "receive") {
        const { operationId, sequence, command, payload, changes, result: receipt } = req.body;
        const apply = applyByCommand.get(command);
        if (!apply) return res.status(400).json({ code: "UNKNOWN_COMMAND" });
        const body = changes === undefined ? payload : { request: payload, changes, result: receipt ?? null };
        const result = await journal.receive({ ...scope, operationId, sequence, command, payload: body }, apply);
        return res.json({ operationId, sequence: result.sequence });
      }
      if (["ready", "finish"].includes(req.params.action)) {
        const { sequence } = req.body;
        if (!Number.isSafeInteger(sequence) || sequence < 0) {
          return res.status(400).json({ code: "UNKNOWN_SEQUENCE" });
        }
        if (req.params.action === "ready") return res.json(await journal.authority(restaurantId));
        return res.json(await journal.handoff(scope, "cloud", sequence));
      }
      return res.status(404).json({ code: "UNKNOWN_ACTION" });
    } catch (error) {
      if (conflicts.has(error.code)) return res.status(409).json({ code: error.code });
      if (["INVALID_OPERATION", "INVALID_OPERATION_PAYLOAD"].includes(error.code)) {
        return res.status(400).json({ code: error.code });
      }
      return next(error);
    }
  };
}

function createStoreRecoveryUpstream({ origin, token, fetchImpl = fetch }) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" ||
      base.search || base.hash || typeof token !== "string" || !token) {
    throw new TypeError("Configure a origem HTTPS e a credencial exclusiva da loja.");
  }

  async function send(action, payload) {
    const response = await fetchImpl(new URL(`/api/internal/operacao/${action}`, base), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const { code } = await response.json().catch(() => ({}));
      throw Object.assign(new Error(`A nuvem recusou ${action} (HTTP ${response.status}).`), { code });
    }
    return response.json();
  }

  return {
    receive({ restaurantId, writer, generation, operationId, sequence, command, payload, result }) {
      return send("receive", {
        restaurantId, writer, generation, operationId, sequence, command, payload, changes: result?.changes,
        result: result?.changes ? { status: result.status, body: result.body } : undefined,
      });
    },
    finish(scope, sequence) {
      return send("finish", { ...scope, sequence });
    },
    ready(scope, sequence) {
      return send("ready", { ...scope, sequence });
    },
    pendingExternal(scope) { return send("external-pending",scope); },
    acknowledgeExternal(scope,eventId) { return send("external-ack",{...scope,eventId}); },
    address(scope, storeOrigin) { return send("address", { ...scope, storeOrigin }); },
  };
}

module.exports = { createCloudRecoveryHandler, createStoreRecoveryUpstream };
