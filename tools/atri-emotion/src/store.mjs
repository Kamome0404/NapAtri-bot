// 状态文件的落盘方式：两个层（情绪 / 关系）共用同一套
//
// 为什么要这样写：
//   · 先写临时文件 + fsync + rename：杀进程也不会留下半个 JSON
//   · rename 对 exFAT / 被占用的情况重试几次（杀毒软件经常短暂锁文件）
//   · 坏文件改名留档，绝不“解析失败就覆盖”
//   · 失败只返回 ok:false，由上层决定“这次不生效”，不抛给聊天
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

function sleepSync (ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {}
}

function renameWithRetry (from, to) {
  let last
  for (let i = 0; i < 3; i++) {
    try {
      fs.renameSync(from, to)
      return true
    } catch (e) {
      last = e
      sleepSync(15)
    }
  }
  throw last
}

/**
 * 原子写一个 JSON。
 * @returns {{ok:true, mtimeMs:number, size:number}|{ok:false, error:Error}}
 */
export function atomicWrite (file, value, { log = () => {}, mode = 0o600 } = {}) {
  let tmp = ''
  let fd
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    fd = fs.openSync(tmp, 'wx', mode)
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    renameWithRetry(tmp, file)
    const stat = fs.statSync(file)
    return { ok: true, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch (e) {
    try { if (fd !== undefined) fs.closeSync(fd) } catch {}
    try { if (tmp) fs.unlinkSync(tmp) } catch {}
    log(`[存储] 这次没写进去：${String(e && e.code || e && e.message).slice(0, 60)}`)
    return { ok: false, error: e }
  }
}

/**
 * 拿一次写锁（同目录下的 `<file>.lock`）。
 *
 * 为什么需要：原子写只保证不撕文件，不保证两个进程不互相覆盖。
 * 这里是短临界区锁——只在“读最新状态 + 算 + 写”这几毫秒里持有，
 * 不在模型调用期间持有。拿不到就返回 state_locked，让调用方这轮跳过。
 *
 * @returns {{ok:true, release:()=>void}|{ok:false, reason:string}}
 */
export function acquireFileLock (file, { waitMs = 300, staleMs = 10000, log = () => {} } = {}) {
  const lockPath = `${file}.lock`
  const started = Date.now()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    return { ok: false, reason: 'state_locked' }
  }

  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
      } finally {
        try { fs.closeSync(fd) } catch {}
      }
      let released = false
      return {
        ok: true,
        release () {
          if (released) return
          released = true
          try { fs.unlinkSync(lockPath) } catch {}
        },
      }
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        log(`[存储] 拿不到写锁：${String(e && e.code || e && e.message).slice(0, 40)}`)
        return { ok: false, reason: 'state_locked' }
      }
    }

    // 已有一把锁：分清楚是活着的进程、还是崩溃留下的
    let stale = false
    try {
      const stat = fs.statSync(lockPath)
      const age = Date.now() - stat.mtimeMs
      let holder = null
      try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')) } catch {}
      const pid = holder && Number(holder.pid)
      if (age > staleMs) stale = true
      else if (pid && pid !== process.pid) {
        try {
          process.kill(pid, 0)
        } catch (err) {
          if (err && err.code === 'ESRCH') stale = true
        }
      }
    } catch {
      // 锁刚好被别人释放：下一圈重试
    }
    if (stale) {
      try { fs.unlinkSync(lockPath) } catch {}
      continue
    }
    if (Date.now() - started >= waitMs) return { ok: false, reason: 'state_locked' }
    sleepSync(10)
  }
}

/**
 * 把坏掉的状态文件改名留档（不删）。
 * 挪不动就返回 ok:false，上层应当停止写入以免覆盖原始证据。
 */
export function backupCorrupt (file, { now = () => Date.now(), log = () => {} } = {}) {
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
  const target = `${file}.corrupt-${stamp}`
  try {
    fs.renameSync(file, target)
    log(`[存储] 原文件另存为 ${path.basename(target)}`)
    return { ok: true, path: target }
  } catch (e) {
    log(`[存储] 原文件挪不动：${String(e && e.code || e && e.message).slice(0, 40)}`)
    return { ok: false }
  }
}
