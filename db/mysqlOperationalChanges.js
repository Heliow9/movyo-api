const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

const quote = (identifier) => `\`${identifier}\``;
const storage = "movyo_captured_changes";
const managed = {
  pedidos: "restaurante",
  mesas: "restauranteId",
  caixa_sessoes: "restauranteId",
  caixa_movimentos: "restauranteId",
  insumos: "restauranteId",
  movimentos_estoque: "restauranteId",
  audit_logs: "restauranteId",
};
const events = [
  { name: "INSERT", before: null, after: "NEW" },
  { name: "UPDATE", before: "OLD", after: "NEW" },
  { name: "DELETE", before: "OLD", after: null },
];

// Campos históricos ainda existentes em instalações anteriores e campos do banco
// local do Varejo. A réplica precisa preservar essas colunas ao importar pedidos.
const compatibilityColumns = {
  caixa_movimentos: { criadoEm: "DATETIME" },
  caixa_sessoes: { varejoCaixaId: "VARCHAR(24)" },
  insumos: { quantidadeBase: "DOUBLE", minimoBase: "DOUBLE", costBase: "DECIMAL(12,2)" },
  pedidos: {
    pixQrCode: "TEXT", pixQrCodeBase64: "TEXT", fechadoPorRole: "VARCHAR(255)", fechadoEm: "DATETIME",
    valorTotal: "DECIMAL(12,2)", formadePagamento: "VARCHAR(255)", estoqueBaixadoEm: "DATETIME",
    statusEntrega: "VARCHAR(255)", entregadorSolicitacaoId: "VARCHAR(255)", entregadorSolicitacao: "LONGTEXT",
    entregadorAceiteExpiraEm: "DATETIME", entregadorAceitoEm: "DATETIME", entregadorRecusadoEm: "DATETIME",
    entregadorRecusaMotivo: "TEXT", historicoEntregadores: "LONGTEXT",
  },
};

function conflict() {
  return Object.assign(new Error("O registro na nuvem diverge do registro anterior da loja."), { code: "REPLICA_DIVERGED" });
}

function createMysqlOperationalChanges(pool) {
  const tableColumns = new Map();

  async function loadSchema() {
    const [rows] = await pool.query(
      "SELECT TABLE_NAME AS name, COLUMN_NAME AS col, EXTRA AS extra FROM INFORMATION_SCHEMA.COLUMNS " +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) ORDER BY ORDINAL_POSITION", [Object.keys(managed)]
    );
    tableColumns.clear();
    for (const { name, col, extra } of rows) {
      if (!/^[a-zA-Z0-9_]+$/.test(col) || /(?:VIRTUAL|STORED) GENERATED/i.test(extra)) continue;
      if (!tableColumns.has(name)) tableColumns.set(name, []);
      tableColumns.get(name).push(col);
    }
    for (const [table, scope] of Object.entries(managed)) {
      if (!tableColumns.get(table)?.includes(scope) || !tableColumns.get(table).includes("id")) {
        throw new Error(`Tabela ainda não provisionada: ${table}`);
      }
    }
  }

  function snapshot(table, row) {
    if (!row) return "NULL";
    const prefix = row === "row" ? "" : row + ".";
    const fields = tableColumns.get(table).map((col) => `'${col}', CAST(${prefix}${quote(col)} AS CHAR)`);
    return `JSON_OBJECT(${fields.join(",")})`;
  }

  return {
    loadSchema,
    async exportSnapshot(connection, restaurantId) {
      const data = {};
      for (const [table, scope] of Object.entries(managed)) {
        const [records] = await connection.execute(
          `SELECT ${snapshot(table, "row")} AS data FROM ${quote(table)} WHERE ${quote(scope)}=? ORDER BY id`,
          [restaurantId]
        );
        data[table] = records.map((record) => typeof record.data === "string" ? JSON.parse(record.data) : record.data);
      }
      return data;
    },
    async checkWriterFence(writer) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(writer)) throw new TypeError("Escritor inválido");
      await loadSchema();
      const [triggers] = await pool.query(
        "SELECT TRIGGER_NAME AS name, ACTION_STATEMENT AS statement FROM INFORMATION_SCHEMA.TRIGGERS " +
        "WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (?)", [Object.keys(managed)]
      );
      for (const table of Object.keys(managed)) {
        for (const { name } of events) {
          const trigger = triggers.find((entry) => entry.name === `movyo_capture_${table}_${name.toLowerCase()}`);
          if (!trigger?.statement.includes(`active_writer <> '${writer}'`)) {
            throw new Error(`Proteção de escrita ausente para ${table} (${name}).`);
          }
        }
      }
    },
    async installCapture({ replace = false, writer, tables = Object.keys(managed), externalIngress = false } = {}) {
      await loadSchema();
      if (writer !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(writer)) throw new TypeError("Escritor inválido");
      for (const [table, fields] of Object.entries(compatibilityColumns)) {
        const missing = Object.entries(fields).filter(([field]) => !tableColumns.get(table).includes(field));
        if (missing.length) await pool.query(`ALTER TABLE ${quote(table)} ${missing.map(([field, type]) => `ADD COLUMN ${quote(field)} ${type} NULL`).join(", ")}`);
      }
      await loadSchema();
      await pool.query(`CREATE TABLE IF NOT EXISTS ${storage} (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, batch CHAR(36) NOT NULL,
        table_name VARCHAR(64) NOT NULL, before_json JSON, after_json JSON,
        INDEX movyo_capture_batch (batch, id)
      ) ENGINE=InnoDB`);
      for (const [table, scope] of Object.entries(managed)) {
        if (!tables.includes(table)) continue;
        for (const { name, before, after } of events) {
          const trigger = `movyo_capture_${table}_${name.toLowerCase()}`;
          const restaurant = `${after || before}.${quote(scope)}`;
          const scopeMismatch = [before, after].filter(Boolean)
            .map((row) => `NOT (CAST(${row}.${quote(scope)} AS BINARY) <=> CAST(@movyo_capture_restaurant AS BINARY))`).join(" OR ");
          const ownerChanged = before && after
            ? `IF NOT (CAST(OLD.${quote(scope)} AS BINARY) <=> CAST(NEW.${quote(scope)} AS BINARY)) THEN
                 SELECT holder INTO previous_writer FROM movyo_operation_authority
                   WHERE restaurant_id = CAST(OLD.${quote(scope)} AS CHAR CHARACTER SET ascii) FOR SHARE;
                 IF previous_writer IS NOT NULL OR active_writer IS NOT NULL THEN
                   SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MOVYO_CAPTURE_SCOPE_MISMATCH';
                 END IF;
               END IF;`
            : "";
          const external = externalIngress && writer === "cloud" && table === "pedidos" && !!after;
          const externalCheck = external ? `
            IF active_writer IS NOT NULL AND active_writer <> 'cloud'
              AND @movyo_external_order_write = 1 AND @movyo_replica_restaurant IS NULL
              AND LOWER(COALESCE(NEW.origem,'')) NOT IN ('','balcao','salao','mesa','varejo','pdv','terminal')
              AND EXISTS (SELECT 1 FROM movyo_operation_stores WHERE restaurant_id=CAST(NEW.restaurante AS CHAR CHARACTER SET ascii)
                AND writer=CAST(active_writer AS CHAR CHARACTER SET ascii) AND ingress_protocol=2) THEN
              SET allow_external = 1;
            END IF;` : "";
          const fence = writer ? `
            DECLARE active_writer VARCHAR(64) DEFAULT NULL;
            DECLARE previous_writer VARCHAR(64) DEFAULT NULL;
            DECLARE allow_external TINYINT DEFAULT 0;
            SELECT holder INTO active_writer FROM movyo_operation_authority
              WHERE restaurant_id = CAST(${restaurant} AS CHAR CHARACTER SET ascii) FOR SHARE;
            ${ownerChanged}
            ${externalCheck}
            IF allow_external = 0 AND active_writer IS NOT NULL AND active_writer <> '${writer}' AND
               NOT ('${writer}' = 'cloud' AND
                    CAST(${restaurant} AS BINARY) <=> CAST(@movyo_replica_restaurant AS BINARY)) THEN
              SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MOVYO_WRITE_FENCED';
            END IF;
            IF active_writer IS NOT NULL AND active_writer = '${writer}' AND '${writer}' <> 'cloud' AND
               @movyo_capture_batch IS NULL THEN
              SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MOVYO_WRITE_REQUIRES_JOURNAL';
            END IF;` : "";
          if (replace) await pool.query(`DROP TRIGGER IF EXISTS ${quote(trigger)}`);
          await pool.query(`CREATE TRIGGER IF NOT EXISTS ${quote(trigger)} AFTER ${name} ON ${quote(table)}
            FOR EACH ROW BEGIN
              ${fence}
              ${external ? `IF allow_external = 1 THEN
                INSERT INTO movyo_external_orders (restaurant_id,order_id,previous_json,current_json)
                VALUES (NEW.restaurante,NEW.id,${snapshot(table,before)},${snapshot(table,after)});
              END IF;` : ""}
              IF @movyo_capture_batch IS NOT NULL THEN
                IF ${scopeMismatch} THEN
                  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'MOVYO_CAPTURE_SCOPE_MISMATCH';
                END IF;
                INSERT INTO ${storage} (batch, table_name, before_json, after_json)
                VALUES (@movyo_capture_batch, '${table}', ${snapshot(table, before)}, ${snapshot(table, after)});
              END IF;
            END`);
        }
      }
    },
    async capture(connection, restaurantId, work, { collect = true } = {}) {
      const batch = randomUUID();
      await connection.execute("SET @movyo_capture_batch=?, @movyo_capture_restaurant=?", [batch, restaurantId]);
      try {
        const result = await work();
        const [rows] = collect ? await connection.execute(
          `SELECT table_name AS tableName, before_json AS previous, after_json AS current FROM ${storage}
           WHERE batch=? ORDER BY id`, [batch]
        ) : [[]];
        await connection.execute(`DELETE FROM ${storage} WHERE batch=?`, [batch]);
        return { result, changes: rows.map((row) => ({
          table: row.tableName,
          previous: typeof row.previous === "string" ? JSON.parse(row.previous) : row.previous,
          current: typeof row.current === "string" ? JSON.parse(row.current) : row.current,
        })) };
      } finally {
        try { await connection.query("SET @movyo_capture_batch=NULL, @movyo_capture_restaurant=NULL"); }
        catch (error) { connection.destroy(); throw error; }
      }
    },
    async apply(connection, changes, restaurantId) {
      if (!Array.isArray(changes)) throw conflict();
      await connection.execute("SET @movyo_replica_restaurant=?", [restaurantId]);
      try {
        for (const change of changes) {
          if (!change || typeof change !== "object") throw conflict();
          const { table, previous, current } = change;
          const cols = tableColumns.get(table);
          const owner = managed[table];
          if (!cols || (!previous && !current) || (previous && current && previous.id !== current.id) ||
              ![previous, current].every((row) => row === null || (row && typeof row === "object"))) throw conflict();
          for (const row of [previous, current].filter(Boolean)) {
            if (row[owner] !== restaurantId || !/^[a-f0-9]{24}$/.test(row.id) ||
                Object.keys(row).length !== cols.length || !cols.every((col) =>
                  Object.hasOwn(row, col) && (row[col] === null || typeof row[col] === "string"))) throw conflict();
          }
          const id = (current || previous).id;
          const [[row]] = await connection.execute(
            `SELECT ${snapshot(table, "row")} AS data FROM ${quote(table)} WHERE id=? FOR UPDATE`, [id]
          );
          const found = typeof row?.data === "string" ? JSON.parse(row.data) : row?.data || null;
          if (!isDeepStrictEqual(found, previous)) {
            if (table !== "pedidos" || !found || !previous || !current || found[owner] !== restaurantId) throw conflict();
            const [[external]] = await connection.execute(
              "SELECT event_id FROM movyo_external_orders WHERE restaurant_id=? AND order_id=? LIMIT 1",
              [restaurantId,id]
            );
            if (!external) throw conflict();
          }
          if (!current) {
            await connection.execute(`DELETE FROM ${quote(table)} WHERE id=?`, [id]);
          } else if (!previous) {
            await connection.execute(`INSERT INTO ${quote(table)} (${cols.map(quote).join(",")})
              VALUES (${cols.map(() => "?").join(",")})`, cols.map((col) => current[col]));
          } else {
            const update = cols.filter((col) => current[col] !== previous[col] && found[col] === previous[col]);
            if (update.length) await connection.execute(`UPDATE ${quote(table)} SET ${update.map((col) => quote(col) + "=?").join(",")}
              WHERE id=?`, [...update.map((col) => current[col]), id]);
          }
        }
      } finally {
        try { await connection.query("SET @movyo_replica_restaurant=NULL"); }
        catch (error) { connection.destroy(); throw error; }
      }
    },
  };
}

module.exports = { createMysqlOperationalChanges };
