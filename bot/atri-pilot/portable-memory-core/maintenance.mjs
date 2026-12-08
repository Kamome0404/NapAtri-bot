// Administrator-only, offline event-memory inspection and recovery.
// Never expose this utility to chat participants.
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
const [action,dbPath,uid,confirmation]=process.argv.slice(2)
if(!['status','reset-gap'].includes(action)||!dbPath||!path.isAbsolute(dbPath)||!fs.existsSync(dbPath)||(action==='reset-gap'&&(!/^\d{5,20}$/.test(uid||'')||confirmation!=='--erase-user-events')))throw Error('usage: node maintenance.mjs status <absolute-db> OR reset-gap <absolute-db> <qq-id> --erase-user-events')
const st=fs.lstatSync(dbPath);if(!st.isFile()||st.isSymbolicLink())throw Error('invalid memory database')
const db=new DatabaseSync(dbPath);let locked=false,result
try{
 db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; BEGIN IMMEDIATE');locked=true
 if(db.prepare("SELECT value FROM pm_metadata WHERE key='marker'").get()?.value!=='portable-memory-v1')throw Error('not a memory database')
 const active=db.prepare('SELECT count(*) AS n FROM pm_sessions WHERE active=1').get().n
 if(action==='status'){
  result=JSON.stringify({activeSessions:active,accounts:db.prepare('SELECT count(*) AS n FROM pm_authorization WHERE allowed=1').get().n,paused:db.prepare('SELECT count(*) AS n FROM pm_fences WHERE gap=1').get().n,events:db.prepare('SELECT count(*) AS n FROM pm_events').get().n})
 }else{
  if(active)throw Error('stop the bot cleanly before reset')
  const scope=`private:${uid}`,auth=db.prepare('SELECT generation,allowed FROM pm_authorization WHERE tenant=? AND scope=?').get(uid,scope),fence=db.prepare('SELECT gap FROM pm_fences WHERE tenant=? AND scope=?').get(uid,scope)
  if(!auth||auth.allowed!==1||fence?.gap!==1||auth.generation>=Number.MAX_SAFE_INTEGER)throw Error('account is not eligible for gap reset')
  db.prepare("INSERT OR IGNORE INTO pm_tombstones SELECT tenant,scope,'reply',id FROM pm_replies WHERE tenant=? AND scope=?").run(uid,scope)
  db.prepare("INSERT OR IGNORE INTO pm_tombstones SELECT tenant,scope,'event',id FROM pm_events WHERE tenant=? AND scope=?").run(uid,scope)
  db.prepare('DELETE FROM pm_events WHERE tenant=? AND scope=?').run(uid,scope)
  db.prepare('UPDATE pm_authorization SET generation=? WHERE tenant=? AND scope=?').run(auth.generation+1,uid,scope)
  db.prepare('UPDATE pm_fences SET gap=0 WHERE tenant=? AND scope=?').run(uid,scope)
  result='account event memory reset; its previous event IDs remain tombstoned'
 }
 db.exec('COMMIT');locked=false;console.log(result)
}finally{if(locked)try{db.exec('ROLLBACK')}catch{};db.close()}
