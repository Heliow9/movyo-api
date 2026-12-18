const { isDeepStrictEqual } = require('node:util');
const { withMysqlConnection, currentMysqlConnection } = require('../db/transactionContext');

const conflict = () => Object.assign(new Error('Pedido externo em conflito com o servidor da loja.'), { code:'EXTERNAL_ORDER_CONFLICT' });
const quote = name => '`' + name + '`';
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const id = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);

async function initializeExternalIngress(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS movyo_external_orders (
    event_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    restaurant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    order_id VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    previous_json JSON NULL, current_json JSON NOT NULL,
    acknowledged TINYINT(1) NOT NULL DEFAULT 0,
    INDEX idx_external_pending(restaurant_id, acknowledged, event_id),
    INDEX idx_external_order(restaurant_id,order_id)
  ) ENGINE=InnoDB`);
  await pool.query(`CREATE TABLE IF NOT EXISTS movyo_external_orders_applied (
    restaurant_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    event_id BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY(restaurant_id,event_id)
  ) ENGINE=InnoDB`);
}

// Restrict the cloud exception to connections running one of its external-order handlers.
async function withExternalOrderWrite(pool, work) {
  if (!process.env.MOVYO_OPERATION_SYNC_CLOUD || currentMysqlConnection()) return work();
  const connection = await pool.getConnection();
  try {
    await connection.query('SET @movyo_external_order_write=1');
    return await withMysqlConnection(connection, work);
  } finally {
    try { await connection.query('SET @movyo_external_order_write=NULL'); connection.release(); }
    catch { connection.destroy(); }
  }
}

function externalHandler(handler) {
  return (req,res,next) => withExternalOrderWrite(require('../db/mysql').pool,()=>handler(req,res,next)).catch(next);
}

function parse(value) { return typeof value === 'string' ? JSON.parse(value) : value; }

function createExternalIngress(pool, repository) {
  async function authorize(tx, scope) {
    if(tx.authority.holder!==scope.writer || tx.authority.generation!==scope.generation) throw Object.assign(new Error('Servidor da loja não autorizado.'), {code:'WRITER_NOT_AUTHORIZED'});
  }
  return {
    initialize:()=>initializeExternalIngress(pool),
    async pending(scope) {
      return repository.transaction(scope.restaurantId,async tx=>{
        await authorize(tx,scope);
        const [events]=await tx.connection.execute(
          'SELECT CAST(event_id AS CHAR) AS eventId, previous_json AS previous, current_json AS current FROM movyo_external_orders WHERE restaurant_id=? AND acknowledged=0 ORDER BY event_id LIMIT 30',
          [scope.restaurantId]);
        return events.map(e=>({eventId:e.eventId,previous:parse(e.previous),current:parse(e.current)}));
      });
    },
    async acknowledge(scope,eventId) {
      if(!/^\d{1,20}$/.test(String(eventId))) throw conflict();
      return repository.transaction(scope.restaurantId,async tx=>{
        await authorize(tx,scope);
        await tx.connection.execute('UPDATE movyo_external_orders SET acknowledged=1 WHERE restaurant_id=? AND event_id=?',[scope.restaurantId,eventId]);
        return {ok:true};
      });
    },
    async apply(scope,event,rows) {
      const {eventId,previous,current}=event;
      if(!/^\d{1,20}$/.test(String(eventId)) || !id(current?.id) || current.restaurante!==scope.restaurantId ||
        (previous && (previous.id!==current.id || previous.restaurante!==scope.restaurantId))) throw conflict();
      return repository.transaction(scope.restaurantId,async tx=>{
        await authorize(tx,scope);
        const [[receipt]]=await tx.connection.execute('SELECT event_id FROM movyo_external_orders_applied WHERE restaurant_id=? AND event_id=?',[scope.restaurantId,eventId]);
        if(receipt)return false;
        const [schema]=await tx.connection.execute("SELECT COLUMN_NAME AS name, EXTRA AS extra FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pedidos'");
        const names=schema.filter(c=>identifier.test(c.name)&&!/GENERATED/i.test(c.extra)).map(c=>c.name);
        for(const value of [previous,current].filter(Boolean)){
          if(Object.keys(value).length!==names.length || !names.every(name=>Object.hasOwn(value,name)&&(value[name]===null||typeof value[name]==='string')))throw conflict();
        }
        const fields=names.map(name=>'CAST('+quote(name)+' AS CHAR) AS '+quote(name)).join(',');
        const [[found]]=await tx.connection.execute('SELECT '+fields+' FROM pedidos WHERE id=? FOR UPDATE',[current.id]);
        if(found && found.restaurante!==scope.restaurantId)throw conflict();
        await rows.capture(tx.connection,scope.restaurantId,async()=>{
          if(!found){
            if(previous)throw conflict();
            await tx.connection.execute('INSERT INTO pedidos ('+names.map(quote).join(',')+') VALUES ('+names.map(()=>'?').join(',')+')',names.map(name=>current[name]));
          }else if(previous){
            // Apply only fields actually changed by the external source. Preserve local operational data.
            const changed=names.filter(name=>!['id','restaurante','created_at'].includes(name)&&previous[name]!==current[name]&&found[name]!==current[name]);
            if(changed.length)await tx.connection.execute('UPDATE pedidos SET '+changed.map(name=>quote(name)+'=?').join(',')+' WHERE id=?',[...changed.map(name=>current[name]),current.id]);
          }else if(!isDeepStrictEqual(found,current))throw conflict();
        },{collect:false});
        await tx.connection.execute('INSERT INTO movyo_external_orders_applied (restaurant_id,event_id) VALUES (?,?)',[scope.restaurantId,eventId]);
        return true;
      });
    },
  };
}

module.exports={createExternalIngress,initializeExternalIngress,withExternalOrderWrite,externalHandler};
