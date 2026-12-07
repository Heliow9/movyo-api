const authorityTable = `CREATE TABLE IF NOT EXISTS movyo_operation_authority (
  restaurant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  holder VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation BIGINT UNSIGNED NOT NULL,
  sequence_no BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB`;

const receiptTable = `CREATE TABLE IF NOT EXISTS movyo_operation_receipts (
  restaurant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  operation_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sequence_no BIGINT UNSIGNED NOT NULL,
  writer VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  generation BIGINT UNSIGNED NOT NULL,
  command VARCHAR(80) NOT NULL,
  signature CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_json LONGTEXT NOT NULL,
  result_json LONGTEXT NOT NULL,
  confirmed TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (restaurant_id, operation_id),
  UNIQUE KEY uq_movyo_operation_sequence (restaurant_id, sequence_no),
  INDEX idx_movyo_operation_pending (restaurant_id, confirmed, sequence_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

function deserialize(row) {
  return {
    restaurantId: row.restaurant_id,
    operationId: row.operation_id,
    sequence: Number(row.sequence_no),
    writer: row.writer,
    generation: Number(row.generation),
    command: row.command,
    signature: row.signature,
    payload: JSON.parse(row.payload_json),
    result: JSON.parse(row.result_json),
    confirmed: Boolean(row.confirmed),
  };
}

function createMysqlOperationalJournal(pool) {
  return {
    async initialize() {
      await pool.query(authorityTable);
      await pool.query(receiptTable);
    },
    async transaction(restaurantId, work) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        await connection.execute(
          `INSERT INTO movyo_operation_authority (restaurant_id, holder, generation, sequence_no)
           VALUES (?, 'cloud', 1, 0) ON DUPLICATE KEY UPDATE restaurant_id = restaurant_id`, [restaurantId]
        );
        const [[row]] = await connection.execute(
          `SELECT holder, generation, sequence_no FROM movyo_operation_authority
           WHERE restaurant_id = ? FOR UPDATE`, [restaurantId]
        );
        const result = await work({
          connection,
          authority: { holder: row.holder, generation: Number(row.generation), sequence: Number(row.sequence_no) },
          async get(operationId) {
            const [[receipt]] = await connection.execute(
              "SELECT * FROM movyo_operation_receipts WHERE restaurant_id = ? AND operation_id = ?", [restaurantId, operationId]
            );
            return receipt ? deserialize(receipt) : null;
          },
          async append(record) {
            await connection.execute(
              `INSERT INTO movyo_operation_receipts
                (restaurant_id, operation_id, sequence_no, writer, generation, command, signature, payload_json, result_json, confirmed)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [restaurantId, record.operationId, record.sequence, record.writer, record.generation, record.command,
                record.signature, JSON.stringify(record.payload), JSON.stringify(record.result), Number(record.confirmed)]
            );
          },
          async listPending() {
            const [pending] = await connection.execute(
              "SELECT * FROM movyo_operation_receipts WHERE restaurant_id = ? AND confirmed = 0 ORDER BY sequence_no", [restaurantId]
            );
            return pending.map(deserialize);
          },
          async hasReceipts(writer, generation) {
            const [[record]] = await connection.execute(
              "SELECT 1 FROM movyo_operation_receipts WHERE restaurant_id=? AND writer=? AND generation=? LIMIT 1",
              [restaurantId, writer, generation]
            );
            return Boolean(record);
          },
          async storeAuthority(authority) {
            await connection.execute(
              "UPDATE movyo_operation_authority SET holder = ?, generation = ?, sequence_no = ? WHERE restaurant_id = ?",
              [authority.holder, authority.generation, authority.sequence, restaurantId]
            );
          },
          async confirmThrough(sequence) {
            await connection.execute(
              "UPDATE movyo_operation_receipts SET confirmed = 1 WHERE restaurant_id = ? AND sequence_no <= ? AND confirmed = 0",
              [restaurantId, sequence]
            );
          },
        });
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

module.exports = { createMysqlOperationalJournal };
