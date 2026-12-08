// Installed local workspace, not Qzone. Uses the original Space and task store;
// no QQ sender, model client, shell runner or second write scheduler is built here.
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ordinarySpaceRoot } from './space.mjs'

const bindingKeys = ['installation','role','account','owner']
const scopeName = /^[a-z0-9_.-]{1,128}$/iu
const qq = /^[1-9][0-9]{4,19}$/u
const token = /^[a-z0-9_-]{10,100}$/iu
const part = name => typeof name === 'string' && name.length > 0 && name.length <= 150 &&
  !/^[. ]|[. ]$|[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)
const types = Object.freeze({ txt:'text/plain', md:'text/plain', json:'text/plain', py:'text/plain', csv:'text/plain',
  svg:'text/plain', png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', bmp:'image/bmp' })
const bad = error => ({ ok:false,error })
const DEFAULT_ROWS = 30, MAX_SCANNED = 2400, MAX_LEVELS = 6, MAX_TEXT = 256 * 1024, MAX_RASTER = 3 * 1024 * 1024
const utf8 = new TextDecoder('utf-8',{ fatal:true })

function keyOf(key) {
  if (typeof key !== 'string' || key.length > 240 || !key.startsWith('创作/')) return null
  const pieces = key.split('/')
  if (pieces.length < 2 || pieces.length > MAX_LEVELS+2 || !pieces.every(part)) return null
  const name = pieces.at(-1), extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (!name.includes('.') || !Object.hasOwn(types,extension)) return null
  const mime = types[extension]
  return { key, pieces, name, extension, mime, kind: extension === 'svg' ? 'svg' : mime.startsWith('image/') ? 'image' : 'text' }
}
function under(root, path) {
  const rel = relative(root,path)
  return rel && rel !== '..' && !rel.startsWith('..'+sep) && !isAbsolute(rel)
}
function metadata(row,stat) {
  const { key,name,kind,mime } = row
  return { key,name,kind,mime,bytes:stat.size,modifiedAt:Math.trunc(stat.mtimeMs),
    readable:stat.size <= (kind === 'image' ? MAX_RASTER : MAX_TEXT) }
}
function imageMatches(ext,b) {
  if (ext === 'png') return b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  if (ext === 'jpg' || ext === 'jpeg') return b.length >= 4 && b[0] === 255 && b[1] === 216 && b[2] === 255
  if (ext === 'gif') return /^(?:GIF87a|GIF89a)$/u.test(b.subarray(0,6).toString('ascii'))
  if (ext === 'webp') return b.length >= 12 && b.subarray(0,4).toString('ascii') === 'RIFF' && b.subarray(8,12).toString('ascii') === 'WEBP'
  if (ext === 'bmp') return b.length >= 14 && b.subarray(0,2).toString('ascii') === 'BM'
  return false
}

// `binding` must be the host's proved install/role/QQ-binding, never a request
// header or a path supplied by the browser. For a disconnected *already bound*
// scope, getContext can still return the same binding (no socket field needed).
// `getContext()` adds { enabled,paused,modelReady,background } for this feature
// only. None of these booleans grants memory, code or outbound permission.
export function createPortableSpace({ binding, space, taskScheduler, taskStore, getContext, now = Date.now } = {}) {
  if (!binding || ![binding.installation,binding.role].every(v => typeof v === 'string' && scopeName.test(v)) ||
      typeof binding.account !== 'string' || !qq.test(binding.account) || typeof binding.owner !== 'string' ||
      (binding.owner && (!qq.test(binding.owner) || binding.owner === binding.account)) ||
      typeof space?.root !== 'string' || !isAbsolute(space.root) || typeof taskScheduler?.runNext !== 'function' ||
      typeof taskScheduler?.runFree !== 'function' || typeof taskStore?.summary !== 'function' || typeof getContext !== 'function') throw TypeError('invalid_space_binding')
  const bound = Object.freeze(Object.fromEntries(bindingKeys.map(k => [k,binding[k]])))
  const root = resolve(space.root)
  let backgroundAttached = false, backgroundEpoch = 0
  function context() {
    try { const c = getContext(); return bindingKeys.every(k => c?.[k] === bound[k]) ? c : null }
    catch { return null }
  }
  const rootReady = () => space.root && resolve(space.root) === root && ordinarySpaceRoot(root)
  function whyWrite({ requireModel = true, allowPaused = false, background = false } = {}) {
    const c = context()
    if (!c) return 'binding_changed'
    if (!rootReady()) return 'space_root_unavailable'
    if (c.enabled !== true) return 'disabled'
    if (c.paused !== false && !allowPaused) return 'paused'
    if (background && c.background !== true) return 'background_disabled'
    if (requireModel && c.modelReady !== true) return 'model_unavailable'
    if (taskStore.failed) return 'store_failed'
    return ''
  }
  function refresh() {
    // Pause and resume the same scheduler. Its epoch fences in-progress
    // operations even if a pause is immediately followed by a resume.
    return taskScheduler.setPaused(!!whyWrite())
  }
  function status() {
    const c = context()
    if (!c) return bad('binding_changed')
    return { ok:true, rootReady:!!rootReady(), enabled:c.enabled === true, paused:c.paused !== false,
      modelReady:c.modelReady === true, background:c.background === true, backgroundAttached,
      nextError:whyWrite() || '', queue:taskScheduler.state(), drawing:'separate_tool', outbound:false }
  }
  function listWorks({ limit } = {}) {
    if (!context()) return bad('binding_changed')
    if (!rootReady()) return bad('space_root_unavailable')
    const selected = []
    let visited = 0, truncated = false
    const max = Number.isInteger(limit) ? Math.min(100,Math.max(1,limit)) : DEFAULT_ROWS
    function walk(base, prefix, depth) {
      if (depth > MAX_LEVELS) { truncated=true; return }
      const current = lstatSync(base)
      if (!current.isDirectory() || current.isSymbolicLink() || !under(root,realpathSync(base))) return
      for (const row of readdirSync(base,{withFileTypes:true})) {
        if (++visited > MAX_SCANNED) { truncated=true; return }
        if (!part(row.name) || row.isSymbolicLink()) continue
        const file = join(base,row.name), key = `${prefix}/${row.name}`
        if (row.isDirectory()) walk(file,key,depth+1)
        else if (row.isFile()) {
          const recognized = keyOf(key)
          if (!recognized) continue
          try { const st = lstatSync(file); if (st.isFile() && st.nlink <= 1) selected.push(metadata(recognized,st)) } catch {}
        }
      }
    }
    try {
      const file = join(root,'创作'), st = lstatSync(file,{throwIfNoEntry:false})
      if (st && (!st.isDirectory() || st.isSymbolicLink())) return bad('works_directory_unavailable')
      if (st) walk(file,'创作',0)
      if (!context() || !rootReady()) return bad('binding_changed')
      selected.sort((a,b) => b.modifiedAt-a.modifiedAt || a.key.localeCompare(b.key,'zh-CN'))
      return { ok:true, rows:selected.slice(0,max), truncated:truncated || selected.length>max }
    } catch { return bad('works_directory_unavailable') }
  }
  function readWork({ key, path } = {}) {
    if (!context()) return bad('binding_changed')
    if (!rootReady()) return bad('space_root_unavailable')
    const row = keyOf(key ?? path)
    if (!row) return bad('invalid_work_key')
    let fd
    try {
      let file = root, st
      for (const [idx,name] of row.pieces.entries()) {
        file = join(file,name)
        st = lstatSync(file,{throwIfNoEntry:false})
        if (!st || st.isSymbolicLink() || (idx < row.pieces.length-1 ? !st.isDirectory() : !st.isFile() || st.nlink > 1)) return bad('work_unavailable')
      }
      if (!under(root,realpathSync(file))) return bad('work_unavailable')
      const work = metadata(row,st)
      if (!work.readable) return bad('work_too_large')
      fd = openSync(file,'r')
      const open = fstatSync(fd)
      if (!open.isFile() || st.dev !== open.dev || st.ino !== open.ino || st.mtimeMs !== open.mtimeMs || st.size !== open.size) return bad('work_changed')
      const b = Buffer.alloc(open.size)
      let used = 0
      while (used < b.length) { const n = readSync(fd,b,used,b.length-used,used); if (!n) break; used += n }
      const after = fstatSync(fd)
      if (!context() || !rootReady() || !under(root,realpathSync(file)) || used !== b.length || after.size !== open.size || after.mtimeMs !== open.mtimeMs) return bad('work_changed')
      if (row.kind === 'image') {
        if (!imageMatches(row.extension,b)) return bad('invalid_image')
        return { ok:true,work, media:{ mime:row.mime,base64:b.toString('base64') } }
      }
      const text = utf8.decode(b)
      if (/\u0000/u.test(text)) return bad('invalid_text')
      return { ok:true,work,text } // SVG is deliberately text, never active markup.
    } catch { return bad('work_unavailable') }
    finally { if (fd !== undefined) try { closeSync(fd) } catch {} }
  }
  function listTasks() {
    if (!context() || !rootReady()) return bad('binding_changed')
    const state = taskStore.summary()
    const head = state.tasks.filter(t => t.status === 'pending' || t.status === 'running')
    const past = state.tasks.filter(t => t.status !== 'pending' && t.status !== 'running').slice(-60).reverse()
    return { ok:true, bounded:true, counts:state.counts, failed:state.failed, storage:state.storage, queue:taskScheduler.state(),
      tasks:[...head.slice(0,60),...past], moreActive:Math.max(0,head.length-60) }
  }
  function submitTask({ text, requestId } = {}) {
    const reason = whyWrite({ requireModel:false })
    if (reason) return bad(reason)
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body || body.length > 300 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(body)) return bad('invalid_task')
    if (requestId !== undefined && (typeof requestId !== 'string' || !token.test(requestId))) return bad('invalid_request_id')
    const event = `local-work:${requestId || randomUUID()}`
    const old = taskStore.findEvent(event,now())
    if (old && old.text !== body) return bad('request_changed')
    if (old) return { ok:true,id:old.id,status:old.status,duplicate:true }
    refresh()
    try { const task = taskScheduler.note(body,event,{origin:'local'}); return task ? {ok:true,id:task.id,status:task.status} : bad('task_not_saved') }
    catch { return bad('task_not_saved') }
  }
  async function run({ mode = 'next' } = {}) {
    const error = whyWrite()
    if (error) { refresh(); return bad(error) }
    if (mode !== 'next' && mode !== 'free') return bad('invalid_run_mode')
    refresh()
    const stillAllowed = () => !whyWrite()
    return mode === 'free' ? taskScheduler.runFree({stillAllowed}) : taskScheduler.runNext({local:true,stillAllowed})
  }
  function handbook({ limit } = {}) {
    return context() && rootReady() ? { ok:true,rows:taskScheduler.handbook(limit) } : bad('binding_changed')
  }
  function manage(method, id, action) {
    const error = whyWrite({ requireModel:false, allowPaused:true })
    if (error) return bad(error)
    if (typeof id !== 'string' || !token.test(id)) return bad('invalid_task_id')
    refresh()
    return method === 'cancel' ? taskScheduler.cancel(id) : taskScheduler.resolve(id,action,{local:true})
  }
  function startBackground() {
    if (!context() || !rootReady() || backgroundAttached || typeof space.start !== 'function') return false
    const mark = ++backgroundEpoch
    const allowed = () => mark === backgroundEpoch && !whyWrite({background:true})
    backgroundAttached = space.start({ gate:allowed, runLocal:() => { refresh(); return taskScheduler.runFree({background:true,stillAllowed:allowed}) } }) === true
    return backgroundAttached
  }
  function stopBackground() { backgroundEpoch++; if (backgroundAttached) space.stop(); backgroundAttached=false }
  refresh()
  return Object.freeze({ status, listWorks, readWork, listTasks, submitTask, run, handbook, refresh, startBackground, stopBackground,
    resolve:({id,action}={}) => manage('resolve',id,action), cancel:({id}={}) => manage('cancel',id) })
}
