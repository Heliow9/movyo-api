const actor = (req) => req.role === "garcom" || req.user?.role === "garcom"
  ? `garcom:${req.garcomId || req.user?.garcomId || ""}`
  : `restaurante:${req.restauranteId}`;

function safeBody(value) {
  if (Array.isArray(value)) return value.map(safeBody);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/^(pin|pinGerente|pinOperador|senha|password|token)$/i.test(key))
      .map(([key, field]) => [key, safeBody(field)]));
  }
  return value;
}

function createOperationRoute({ command, handler, journal, withConnection, resolveScope, captureChanges }) {
  return async (req, res, next) => {
    const operationId = req.get("X-Movyo-Operation-Id");
    if (!operationId) return res.status(428).json({ code: "OPERATION_ID_REQUIRED" });
    if (!req.restauranteId) return res.status(403).json({ code: "RESTAURANTE_MISMATCH" });
    const events = [];
    try {
      const scope = await resolveScope(req);
      const { result } = await journal.run({
        ...scope, restaurantId: String(req.restauranteId), command, operationId,
        payload: { params: { ...req.params }, body: safeBody(req.body ?? null), actor: actor(req) },
      }, (connection) => withConnection(connection, async () => {
        const request = Object.create(req);
        if (req.io) request.io = {
          to: (room) => ({ emit: (...args) => { events.push(() => req.io.to(room).emit(...args)); } }),
        };
        let response;
        const buffer = {
          code: 200,
          status(value) { this.code = value; return this; },
          json(body) {
            response = { status: this.code, body: JSON.parse(JSON.stringify(body)) };
            return this;
          },
        };
        const execute = async () => {
          await handler(request, buffer);
          if (!response) throw new Error("A rota não retornou JSON.");
          if (response.status >= 400) throw Object.assign(new Error("OPERATION_REJECTED"), { response });
          return response;
        };
        if (captureChanges && scope.writer !== "cloud") {
          const captured = await captureChanges(connection, String(req.restauranteId), execute);
          return { ...captured.result, changes: captured.changes };
        }
        return execute();
      }));
      for (const publish of events) {
        try { publish(); }
        catch (error) { console.warn("Não foi possível emitir o evento da operação:", error.message); }
      }
      return res.status(result.status).json(result.body);
    } catch (error) {
      if (error.response) return res.status(error.response.status).json(error.response.body);
      if (["WRITER_NOT_AUTHORIZED", "OPERATION_MISMATCH"].includes(error.code)) {
        return res.status(409).json({ code: error.code });
      }
      if (["INVALID_OPERATION", "INVALID_OPERATION_PAYLOAD"].includes(error.code)) {
        return res.status(400).json({ code: error.code });
      }
      if (next) return next(error);
      throw error;
    }
  };
}

module.exports = { createOperationRoute, actor };
