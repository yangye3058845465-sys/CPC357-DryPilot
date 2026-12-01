import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
export function openDatabase(filename=':memory:'){
 const sqlite=new DatabaseSync(filename);sqlite.exec('PRAGMA journal_mode=WAL');
 if(!sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='readings'").get())sqlite.exec(fs.readFileSync(new URL('../drizzle/0000_readings.sql',import.meta.url),'utf8'));
 function prepare(sql,args=[]){return{bind(...values){return prepare(sql,values);},async first(){return sqlite.prepare(sql).get(...args)??null;},async all(){return{results:sqlite.prepare(sql).all(...args)};},async run(){const r=sqlite.prepare(sql).run(...args);return{success:true,meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}};}};}
 return{prepare,batch:async queries=>Promise.all(queries.map(q=>q.all())),close:()=>sqlite.close()};
}
