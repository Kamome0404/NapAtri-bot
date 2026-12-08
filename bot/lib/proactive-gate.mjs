import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const gates = new Map();
const gateLimits = new Map();
/** Synchronous single-process gate; do not share the file between processes. */
export function createProactiveGate({ filePath, cooldownMs = 0, clock = Date.now, maxPerDay = Infinity, migrateWaitMs = 86400000 } = {}) {
  if (typeof filePath !== 'string' || !filePath || !Number.isFinite(cooldownMs) || cooldownMs < 0 || typeof clock !== 'function' || !(maxPerDay === Infinity || (Number.isInteger(maxPerDay) && maxPerDay >= 0)) || !Number.isFinite(migrateWaitMs) || migrateWaitMs < 0) throw new TypeError('invalid gate options');
  filePath = path.resolve(filePath);
  if (gates.has(filePath)) {
    if (gateLimits.get(filePath) !== maxPerDay) throw new Error('conflicting daily limit for gate');
    return gates.get(filePath);
  }
  const inflight = new Map();
  let failed = false;
  let state;
  try {
    try { state = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') state = { users: {} }; else throw e; }
    if (!state || typeof state !== 'object' || Array.isArray(state) || !state.users || typeof state.users !== 'object' || Array.isArray(state.users)) throw new Error('invalid gate state');
    for (const v of Object.values(state.users)) {
      if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.pending !== 'boolean' || (v.lastSentAt !== undefined && (!Number.isFinite(v.lastSentAt) || v.lastSentAt < 0))) throw new Error('invalid user state');
    }
  } catch { failed = true; }
  function now() { const t = clock(); if (!Number.isFinite(t) || t < 0) throw new Error('invalid clock'); return t; }
  function key(uid) { if ((typeof uid !== 'string' && typeof uid !== 'number') || !String(uid)) throw new TypeError('invalid uid'); return String(uid); }
  function save(next) {
    const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, filePath);
      state = next;
      return true;
    } catch {
      failed = true;
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    }
  }
  function update(k, entry, quota = state.quota) { return save({ ...state, users: { ...state.users, [k]: entry }, ...(quota === undefined ? {} : { quota }) }); }
  function quotaAt(t) {
    if (maxPerDay === Infinity) return null;
    let q = state.quota;
    if (q === undefined) {
      q = { version: 1, highWater: t, migrationUntil: t + migrateWaitMs, events: [] };
      if (!save({ ...state, quota: q })) throw new Error('cannot initialize quota');
    }
    if (!q || q.version !== 1 || !Number.isFinite(q.highWater) || !Number.isFinite(q.migrationUntil) || !Array.isArray(q.events) || q.events.some(e => !e || typeof e.token !== 'string' || !(e.completedAt === null || Number.isFinite(e.completedAt)))) throw new Error('invalid quota state');
    if (t < q.highWater) throw new Error('clock moved backwards');
    return q;
  }
  if (maxPerDay !== Infinity && !failed) {
    try { quotaAt(now()); } catch { failed = true; }
  }
  const guard = {
    healthy() { return !failed; },
    acquire(uid) {
      const k = key(uid);
      if (failed || inflight.has(k)) return null;
      try {
        const entry = Object.hasOwn(state.users, k) ? state.users[k] : null;
        const t = now();
        const quota = quotaAt(t);
        if (entry?.pending || (entry?.lastSentAt !== undefined && (t < entry.lastSentAt || t - entry.lastSentAt < cooldownMs))) return null;
        let nextQuota = quota;
        const token = randomUUID();
        if (quota) {
          if (t < quota.migrationUntil) return null;
          const active = quota.events.filter(e => e.completedAt === null || t - e.completedAt < 86400000);
          if (active.length >= maxPerDay) return null;
          nextQuota = { ...quota, highWater: t, events: active.concat({ token, completedAt: null }) };
        }
        if (!update(k, { ...entry, pending: true }, nextQuota)) return null;
        inflight.set(k, { token, replied: false });
        return token;
      } catch { failed = true; return null; }
    },
    finish(uid, token, outcome) {
      const k = key(uid);
      if (failed || !inflight.has(k) || inflight.get(k).token !== token || !['sent', 'blocked', 'unknown'].includes(outcome)) return false;
      try {
        const entry = state.users[k];
        const responded = inflight.get(k).replied;
        const completed = now();
        const next = outcome === 'blocked' ? { ...entry, pending: false } : { ...entry, pending: outcome !== 'sent' || !responded, lastSentAt: completed };
        let quota = state.quota;
        if (maxPerDay !== Infinity) {
          quota = quotaAt(completed);
          if (!quota.events.some(e => e.token === token && e.completedAt === null)) throw new Error('missing reservation');
          const events = outcome === 'blocked' ? quota.events.filter(e => e.token !== token) : quota.events.map(e => e.token === token ? { ...e, completedAt: completed } : e);
          quota = { ...quota, highWater: completed, events };
        }
        if (!update(k, next, quota)) return false;
        inflight.delete(k);
        return true;
      } catch { failed = true; return false; }
    },
    reply(uid) {
      const k = key(uid);
      if (failed) return false;
      if (inflight.has(k)) { inflight.get(k).replied = true; return true; }
      if (!Object.hasOwn(state.users, k) || !state.users[k].pending) return true;
      return update(k, { ...state.users[k], pending: false });
    },
  };
  gates.set(filePath, guard);
  gateLimits.set(filePath, maxPerDay);
  return guard;
}
export default createProactiveGate;
