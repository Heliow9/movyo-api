const { createHash } = require("node:crypto");

function fault(code) {
  return Object.assign(new Error(code), { code });
}

function checkedString(value, maxLength) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) throw fault("INVALID_OPERATION");
  return value;
}

function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw fault("INVALID_OPERATION_PAYLOAD");
}

function scopeOf({ restaurantId, writer, generation }) {
  if (!Number.isSafeInteger(generation) || generation < 1) throw fault("INVALID_OPERATION");
  return { restaurantId: checkedString(restaurantId, 64), writer: checkedString(writer, 64), generation };
}

function assertWriter(authority, scope) {
  if (authority.holder !== scope.writer || authority.generation !== scope.generation) {
    throw fault("WRITER_NOT_AUTHORIZED");
  }
}

function createOperationalJournal(repository) {
  async function register(message, apply, fromReplica) {
      const scope = scopeOf(message);
      const operationId = checkedString(message.operationId, 100);
      const command = checkedString(message.command, 80);
      if (fromReplica && (!Number.isSafeInteger(message.sequence) || message.sequence < 1)) {
        throw fault("UNKNOWN_SEQUENCE");
      }
      const payload = JSON.parse(canonicalJson(message.payload));
      const signature = createHash("sha256").update(canonicalJson({ command, payload })).digest("hex");
      return repository.transaction(scope.restaurantId, async (tx) => {
        const existing = await tx.get(operationId);
        if (existing) {
          if (existing.signature !== signature || existing.writer !== scope.writer || existing.generation !== scope.generation ||
              (fromReplica && existing.sequence !== message.sequence)) {
            throw fault("OPERATION_MISMATCH");
          }
          return { replayed: true, result: existing.result, sequence: existing.sequence };
        }
        assertWriter(tx.authority, scope);
        const sequence = tx.authority.sequence + 1;
        if (fromReplica && message.sequence !== sequence) throw fault("OUT_OF_ORDER");
        const entityId = (label) => createHash("sha256")
          .update(canonicalJson(["movyo-operation-entity", scope.restaurantId, operationId, checkedString(label, 80)]))
          .digest("hex").slice(0, 24);
        const result = JSON.parse(canonicalJson(await apply(tx.connection, payload, { ...scope, operationId, sequence, entityId })));
        await tx.append({
          ...scope, operationId, command, payload, signature, sequence, result,
          confirmed: fromReplica || scope.writer === "cloud",
        });
        await tx.storeAuthority({ ...tx.authority, sequence });
        return { replayed: false, result, sequence };
      });
  }

  return {
    run: (message, apply) => register(message, apply, false),
    receive: (message, apply) => register(message, apply, true),

    async authority(restaurantId) {
      return repository.transaction(checkedString(restaurantId, 64), (tx) => tx.authority);
    },
    async receipt(restaurantId, operationId) {
      return repository.transaction(checkedString(restaurantId, 64), (tx) => tx.get(checkedString(operationId, 100)));
    },

    async hasRecorded(message) {
      const scope = scopeOf(message);
      return repository.transaction(scope.restaurantId, (tx) => tx.hasReceipts(scope.writer, scope.generation));
    },

    async pending(message) {
      const scope = scopeOf(message);
      return repository.transaction(scope.restaurantId, async (tx) => {
        assertWriter(tx.authority, scope);
        return tx.listPending();
      });
    },

    async confirm(message, throughSequence) {
      const scope = scopeOf(message);
      return repository.transaction(scope.restaurantId, async (tx) => {
        assertWriter(tx.authority, scope);
        if (!Number.isSafeInteger(throughSequence) || throughSequence < 1 || throughSequence > tx.authority.sequence) {
          throw fault("UNKNOWN_SEQUENCE");
        }
        await tx.confirmThrough(throughSequence);
      });
    },

    async handoff(message, nextWriter, throughSequence) {
      const scope = scopeOf(message);
      const holder = checkedString(nextWriter, 64);
      if (throughSequence !== undefined && (!Number.isSafeInteger(throughSequence) || throughSequence < 0)) {
        throw fault("UNKNOWN_SEQUENCE");
      }
      return repository.transaction(scope.restaurantId, async (tx) => {
        if (throughSequence !== undefined && tx.authority.holder === holder &&
            tx.authority.generation === scope.generation + 1 && tx.authority.sequence >= throughSequence) {
          return tx.authority;
        }
        assertWriter(tx.authority, scope);
        if (throughSequence !== undefined && tx.authority.sequence !== throughSequence) throw fault("SEQUENCE_MISMATCH");
        if ((await tx.listPending()).length) throw fault("PENDING_OPERATIONS");
        if (holder === scope.writer) return tx.authority;
        const next = { ...tx.authority, holder, generation: tx.authority.generation + 1 };
        await tx.storeAuthority(next);
        return next;
      });
    },
  };
}

module.exports = { createOperationalJournal };
