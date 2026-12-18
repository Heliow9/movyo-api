const mysql = require('mysql2/promise');
const { createMysqlOperationalJournal } = require('../db/mysqlOperationalJournal');
const { createMysqlOperationalChanges } = require('../db/mysqlOperationalChanges');
const { createOperationalRegistration } = require('../lib/operationalRegistration');
const { initializeExternalIngress } = require('../lib/externalOrderIngress');

(async()=>{
  const database=process.argv[2];
  if(!database||!/^[A-Za-z0-9_]+$/.test(database))throw new Error('Informe o banco explicitamente.');
  const pool=mysql.createPool({socketPath:'/var/run/mysqld/mysqld.sock',user:'root',database,connectionLimit:2});
  try{
    const journal=createMysqlOperationalJournal(pool);
    await journal.initialize();
    await createOperationalRegistration(pool,journal,new Map()).initialize();
    await initializeExternalIngress(pool);
    const rows=createMysqlOperationalChanges(pool);
    const names=['movyo_capture_pedidos_insert','movyo_capture_pedidos_update','movyo_capture_pedidos_delete'];
    const original=[];
    for(const name of names){
      const [definitions]=await pool.query('SHOW CREATE TRIGGER `'+name+'`');
      original.push({name,sql:definitions[0]['SQL Original Statement']});
    }
    try {
      await rows.installCapture({replace:true,writer:'cloud',tables:['pedidos'],externalIngress:true});
      await rows.checkWriterFence('cloud');
    } catch(error) {
      for(const {name,sql} of original){
        await pool.query('DROP TRIGGER IF EXISTS `'+name+'`');
        await pool.query(sql);
      }
      throw error;
    }
    console.log('Fila de entrada instalada e proteção das tabelas operacionais confirmada.');
  } finally { await pool.end(); }
})().catch(error=>{console.error(error.code||error.message);process.exitCode=1;});
