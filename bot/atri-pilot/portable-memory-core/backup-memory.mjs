// Offline consistent copy. Never overwrites an existing destination.
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
const [src,dst]=process.argv.slice(2)
if(!src||!dst||!path.isAbsolute(src)||!path.isAbsolute(dst)||src===dst||fs.existsSync(dst))throw Error('provide distinct absolute source and new destination')
const st=fs.lstatSync(src);if(!st.isFile()||st.isSymbolicLink())throw Error('invalid source file')
if(['-journal','-wal','-shm'].some(s=>fs.existsSync(src+s)))throw Error('SQLite sidecar requires review')
const db=new DatabaseSync(src);let locked=false
try{
 db.exec('PRAGMA busy_timeout=0');if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete')throw Error('unsupported SQLite journal mode')
 db.exec('BEGIN EXCLUSIVE');locked=true
 if(db.prepare("SELECT value FROM pm_metadata WHERE key='marker'").get()?.value!=='portable-memory-v1')throw Error('not a memory database')
 if(db.prepare('select count(*) as n from pm_sessions where active=1').get().n)throw Error('stop memory service before backup')
 if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('database check failed')
 if(['-journal','-wal','-shm'].some(s=>fs.existsSync(src+s)))throw Error('SQLite sidecar requires review')
 fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL)
 const hash=p=>{const h=createHash('sha256'),fd=fs.openSync(p,'r'),buf=Buffer.allocUnsafe(1024*1024);try{for(;;){const n=fs.readSync(fd,buf,0,buf.length,null);if(!n)break;h.update(buf.subarray(0,n))}return h.digest('hex')}finally{fs.closeSync(fd)}}
 if(hash(src)!==hash(dst))throw Error('backup verification failed; preserve destination for review')
 console.log('verified stopped-state memory backup created; keep memory disabled on the destination until configured')
}finally{if(locked)try{db.exec('ROLLBACK')}catch{};db.close()}
