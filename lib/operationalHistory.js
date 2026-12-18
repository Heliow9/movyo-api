const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

// A seleção é sempre limitada à empresa, inclusive os registros dependentes.
const owned = {
  restaurantes: 'id', categorias_produto: 'restaurante', produtos: 'restaurante',
  receitas: 'restauranteId', insumos: 'restauranteId', movimentos_estoque: 'restauranteId',
  entregadores: 'restaurante', entregadores_online: 'restauranteId', fretes: 'restaurante',
  operadores_caixa: 'restauranteId', caixa_sessoes: 'restauranteId', mesas: 'restauranteId',
  pedidos: 'restaurante', pedidos_mesa: 'restauranteId', caixa_movimentos: 'restauranteId',
  clientes_mensalistas: 'restauranteId', contas_receber: 'restauranteId', recebimentos_conta: 'restauranteId',
  audit_logs: 'restauranteId', imagens_favoritas: 'restauranteId', cobrancas_saas: 'restauranteId',
  varejo_fiscal_documentos: 'restauranteId',
};
const dependent = ['adicionais', 'bordas', 'complementos', 'sabores'];
const managed = new Set(['pedidos','mesas','caixa_sessoes','caixa_movimentos','insumos','movimentos_estoque','audit_logs']);
const allowed = new Set([...Object.keys(owned), ...dependent, 'clientes']);
const excludedAccountFields = new Set(['anotaaiToken','ifood','mercadoPago','food99WebhookToken','food99ClientSecret','food99','statusBot']);
const safeClientFields = new Set(['id','nome','telefone','email','enderecos','created_at','updated_at']);
const quote = value => '`' + value + '`';
const fail = (code, message) => Object.assign(new Error(message), { code, status:409 });
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function schema(connection, table) {
  const [columns] = await connection.execute(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, EXTRA AS extra
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY COLUMN_NAME`, [table]);
  return columns.filter(c => identifier.test(c.name) && !/GENERATED/i.test(c.extra))
    .map(({name,type}) => ({name,type}));
}

function scopeFor(table) {
  if (owned[table]) return `t.${quote(owned[table])}=?`;
  if (dependent.includes(table)) return 'EXISTS (SELECT 1 FROM produtos p WHERE p.id=t.produto AND p.restaurante=?)';
  if (table === 'clientes') return 'EXISTS (SELECT 1 FROM pedidos p WHERE p.cliente=t.id AND p.restaurante=?)';
  throw fail('INVALID_HISTORY_TABLE','Tabela de histórico inválida.');
}

async function selectRows(connection, table, columns, restaurantId) {
  const fields = columns.map(name => `CAST(t.${quote(name)} AS CHAR) AS ${quote(name)}`).join(',');
  const [rows] = await connection.execute(`SELECT ${fields} FROM ${quote(table)} t WHERE ${scopeFor(table)} ORDER BY t.id`, [restaurantId]);
  return rows;
}

async function exportHistory(connection, restaurantId) {
  const tables = [];
  for (const table of allowed) {
    let columns = await schema(connection, table);
    if (!columns.length) continue;
    if (table === 'restaurantes') columns = columns.filter(c => !excludedAccountFields.has(c.name));
    if (table === 'clientes') columns = columns.filter(c => safeClientFields.has(c.name));
    if (table === 'entregadores') columns = columns.filter(c => c.name !== 'expoPushToken');
    if (!columns.some(c => c.name === 'id') || (owned[table] && !columns.some(c => c.name === owned[table]))) continue;
    tables.push({ table, columns, rows:await selectRows(connection, table, columns.map(c=>c.name), restaurantId) });
  }
  if (tables.find(t=>t.table==='restaurantes')?.rows.length !== 1) throw fail('RESTAURANT_NOT_FOUND','Empresa não encontrada.');
  return { restaurantId, tables };
}

function digestHistory(history) {
  return createHash('sha256').update(JSON.stringify(history)).digest('hex');
}

const supportedType = /^(?:varchar\(\d+\)|char\(\d+\)|decimal\(\d+,\d+\)|(?:tinyint|smallint|mediumint|int|bigint)(?:\(\d+\))?(?: unsigned)?|double|float|datetime(?:\(\d+\))?|timestamp(?:\(\d+\))?|date|time(?:\(\d+\))?|tinytext|text|mediumtext|longtext|json|bit\(\d+\))$/i;

function validateHistory(history, restaurantId) {
  if (!history || history.restaurantId !== restaurantId || !Array.isArray(history.tables)) throw fail('INVALID_HISTORY','Histórico não pertence à empresa.');
  const seen = new Set();
  for (const { table, columns, rows } of history.tables) {
    if (!allowed.has(table) || seen.has(table) || !Array.isArray(columns) || !Array.isArray(rows)) throw fail('INVALID_HISTORY','Histórico inválido.');
    seen.add(table);
    const names = new Set(columns.map(c=>c.name));
    if (names.size !== columns.length || !names.has('id') || columns.some(c=>!identifier.test(c.name) || !supportedType.test(c.type))) throw fail('SCHEMA_INCOMPATIBLE',`Estrutura incompatível: ${table}.`);
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || !row.id || row.id.length>64 || Object.keys(row).length !== names.size ||
          Object.entries(row).some(([key,value])=>!names.has(key)||(value!==null&&typeof value!=='string')) ||
          (owned[table] && row[owned[table]]!==restaurantId)) throw fail('INVALID_HISTORY',`Registro inválido em ${table}.`);
    }
  }
  const products = new Set(history.tables.find(t=>t.table==='produtos')?.rows.map(r=>r.id));
  const customers = new Set(history.tables.find(t=>t.table==='pedidos')?.rows.map(r=>r.cliente));
  for (const entry of history.tables) {
    if (dependent.includes(entry.table) && entry.rows.some(r=>!products.has(r.produto))) throw fail('INVALID_HISTORY','Produto auxiliar não pertence à empresa.');
    if (entry.table === 'clientes' && entry.rows.some(r=>!customers.has(r.id))) throw fail('INVALID_HISTORY','Cliente não está vinculado aos pedidos.');
  }
  if (history.tables.find(t=>t.table==='restaurantes')?.rows.length !== 1) throw fail('INVALID_HISTORY','Cadastro da empresa ausente.');
}

async function prepareSchema(pool, history) {
  validateHistory(history,history.restaurantId);
  for (const entry of history.tables) {
    const current=await schema(pool,entry.table);
    if (!current.length) {
      if (managed.has(entry.table) || entry.table==='restaurantes') throw fail('SCHEMA_INCOMPATIBLE',`Tabela local não instalada: ${entry.table}.`);
      if (!entry.rows.length) continue;
      // Tabelas históricas de versões antigas continuam consultáveis no banco local.
      const definitions=entry.columns.map(c=>`${quote(c.name)} ${c.type} ${c.name==='id'?'NOT NULL':'NULL'}`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ${quote(entry.table)} (${definitions.join(',')}, PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      continue;
    }
    const missing=entry.columns.filter(c=>!current.some(x=>x.name===c.name));
    if (missing.length) await pool.query(`ALTER TABLE ${quote(entry.table)} ${missing.map(c=>`ADD COLUMN ${quote(c.name)} ${c.type} NULL`).join(',')}`);
    if (managed.has(entry.table) && current.some(c=>!entry.columns.some(x=>x.name===c.name))) throw fail('SCHEMA_INCOMPATIBLE',`Atualize a estrutura da nuvem de ${entry.table}.`);
  }
}

function businessValues(row) {
  const {created_at,updated_at,...fields}=row;
  return fields;
}

async function importHistory(connection, history, { apply=false }={}) {
  validateHistory(history,history.restaurantId);
  const [[other]]=await connection.execute('SELECT id FROM restaurantes WHERE id<>? LIMIT 1',[history.restaurantId]);
  if (other) throw fail('STORE_ALREADY_BOUND','Este banco local já possui outra empresa.');
  let inserted=0, updated=0;
  for (const entry of history.tables) {
    const names=entry.columns.map(c=>c.name);
    const physical=await schema(connection,entry.table);
    if (!physical.length && !entry.rows.length) continue;
    const local=await selectRows(connection,entry.table,names,history.restaurantId);
    const byId=new Map(local.map(row=>[row.id,row]));
    for (const source of entry.rows) {
      let previous=byId.get(source.id);
      if (!previous && entry.table === "clientes") {
        const fields = names.map(name => `CAST(${quote(name)} AS CHAR) AS ${quote(name)}`).join(",");
        [[previous]] = await connection.execute(`SELECT ${fields} FROM clientes WHERE id=?`, [source.id]);
      }
      byId.delete(source.id);
      if (previous) {
        if (entry.table==='restaurantes') {
          if (previous.email && source.email && previous.email.toLowerCase()!==source.email.toLowerCase()) throw fail('ACCOUNT_DIVERGED','Cadastro local pertence a outro e-mail.');
        } else if (!isDeepStrictEqual(businessValues(previous),businessValues(source))) {
          throw fail('BASELINE_DIVERGED',`Há registros locais diferentes em ${entry.table}. Os dados permanecem preservados.`);
        }
        if (!isDeepStrictEqual(previous,source)) {
          const changed=names.filter(n=>n!=='id'&&previous[n]!==source[n]);
          if (apply && changed.length) await connection.execute(`UPDATE ${quote(entry.table)} SET ${changed.map(n=>quote(n)+'=?').join(',')} WHERE id=?`,[...changed.map(n=>source[n]),source.id]);
          updated++;
        }
      } else {
        const [[collision]]=await connection.execute(`SELECT id FROM ${quote(entry.table)} WHERE id=?`,[source.id]);
        if (collision) throw fail('BASELINE_DIVERGED',`Registro em conflito em ${entry.table}.`);
        if (apply) await connection.execute(`INSERT INTO ${quote(entry.table)} (${names.map(quote).join(',')}) VALUES (${names.map(()=>'?').join(',')})`,names.map(n=>source[n]));
        inserted++;
      }
    }
    if (byId.size) throw fail('BASELINE_DIVERGED',`Há histórico local sem correspondência em ${entry.table}. Os dados permanecem preservados.`);
  }
  return {inserted,updated};
}

module.exports={exportHistory,digestHistory,validateHistory,prepareSchema,importHistory};
