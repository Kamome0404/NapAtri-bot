// 亚托莉自己的背景心境（不是对某个人）
//
// 为什么单独一层：
//   如果所有心境都按对方分成一份，她就不再是"同一个人"——
//   刚写完一首喜欢的歌，隔十分钟跟另一个朋友说话，应该还带着一点愉快，
//   但不能把上一个私聊里的事说出来。所以：
//     · 这里只收她自己的生活/创作/阅读/休息，不收任何人的私聊细节
//     · 每份文件只有一份（scope = self），不分 uid
//     · 提示词里单独一段，标明"不包含和任何人的私聊内容"
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { allowedLabelSet } from './labels.mjs'
import { cleanText, countChars } from './guard.mjs'
import { atomicWrite, backupCorrupt, acquireFileLock } from './store.mjs'
import { composeBoundedBlock } from './block.mjs'

export const BG_SCHEMA = 'atri-background-v1'
export const BG_SCOPE = 'self'
export const BG_MOOD = '平静'
export const BG_BLOCK_BYTES = 800

/** 只允许"她自己的生活"来源；私聊内容不属于这里 */
export const BACKGROUND_SOURCES = Object.freeze([
  'own_life',
  'creation',
  'reading',
  'rest',
  'general',
])

const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const isSafeAt = (v) => Number.isSafeInteger(v) && v >= 0
const stampOf = (stat) => `${stat.mtimeMs}:${stat.size}`

function neutralState () {
  return {
    schema: BG_SCHEMA,
    scope: BG_SCOPE,
    current_mood: BG_MOOD,
    labels: [],
    thoughts: [],
    evidence: [],
    updated_at: 0,
    revision: 0,
  }
}

function validateState (value, labels) {
  if (!isPlainObject(value)) return { ok: false, reason: 'not_object' }
  if (value.schema !== BG_SCHEMA || value.scope !== BG_SCOPE) return { ok: false, reason: 'identity' }
  const mood = cleanText(value.current_mood, { name: 'mood', max: 120 })
  if (!mood.ok) return { ok: false, reason: mood.reason }
  if (!Array.isArray(value.labels) || value.labels.length > 3) return { ok: false, reason: 'labels' }
  for (const label of value.labels) {
    if (typeof label !== 'string' || !labels.has(label.trim())) return { ok: false, reason: 'label' }
  }
  if (value.thoughts === undefined) value.thoughts = []
  if (!Array.isArray(value.thoughts) || value.thoughts.length > 20) return { ok: false, reason: 'thoughts' }
  for (const item of value.thoughts) {
    if (!isPlainObject(item)) return { ok: false, reason: 'thought_entry' }
    if (typeof item.text !== 'string' || !cleanText(item.text, { name: 'thought', max: 200 }).ok) return { ok: false, reason: 'thought_text' }
    if (!isSafeAt(item.at)) return { ok: false, reason: 'thought_at' }
    if (item.unsure !== undefined && typeof item.unsure !== 'boolean') return { ok: false, reason: 'thought_unsure' }
    if (item.source_event_ids === undefined) {
      item.source_event_ids = item.event_id ? [item.event_id] : []
    } else if (!Array.isArray(item.source_event_ids) || item.source_event_ids.length > 20
      || item.source_event_ids.some((x) => typeof x !== 'string' || !EVENT_ID_RE.test(x))) {
      return { ok: false, reason: 'thought_source_event_ids' }
    }
  }
  if (!Array.isArray(value.evidence) || value.evidence.length > 20) return { ok: false, reason: 'evidence' }
  for (const item of value.evidence) {
    if (!isPlainObject(item)) return { ok: false, reason: 'evidence_entry' }
    if (typeof item.event_id !== 'string' || !EVENT_ID_RE.test(item.event_id)) return { ok: false, reason: 'evidence_event_id' }
    if (!BACKGROUND_SOURCES.includes(item.source)) return { ok: false, reason: 'evidence_source' }
    if (!isSafeAt(item.at)) return { ok: false, reason: 'evidence_at' }
    if (typeof item.summary !== 'string' || !cleanText(item.summary, { name: 'summary', max: 160 }).ok) return { ok: false, reason: 'evidence_summary' }
    if (item.thought !== undefined && !cleanText(item.thought, { name: 'thought', max: 200 }).ok) return { ok: false, reason: 'evidence_thought' }
    if (item.source_event_ids === undefined) {
      item.source_event_ids = [item.event_id]
    } else if (!Array.isArray(item.source_event_ids) || item.source_event_ids.length > 20
      || item.source_event_ids.some((x) => typeof x !== 'string' || !EVENT_ID_RE.test(x))) {
      return { ok: false, reason: 'evidence_source_event_ids' }
    }
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) return { ok: false, reason: 'revision' }
  if (!isSafeAt(value.updated_at)) return { ok: false, reason: 'updated_at' }
  return { ok: true }
}

function readStateFile (file, labels) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (e) {
    return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' }
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return { kind: 'error' }
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { kind: 'error' }
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { kind: 'corrupt', reason: 'json' }
  }
  if (!isPlainObject(value)) return { kind: 'corrupt', reason: 'shape' }
  if (value.schema !== BG_SCHEMA || value.scope !== BG_SCOPE) return { kind: 'identity' }
  const checked = validateState(value, labels)
  if (!checked.ok) return { kind: 'corrupt', reason: checked.reason }
  return { kind: 'ok', value, mtimeMs: stat.mtimeMs, size: stat.size }
}

const result = (applied, reason, extra = {}) => Object.freeze({ applied, reason, ...extra })

class BackgroundMood {
  #file
  #now
  #log
  #labels
  #state
  #blockBytes
  #lockWaitMs
  #lockStaleMs
  #stamp = ''
  #readOnly = false
  #readOnlyReason = 'identity_mismatch'
  #writeBlocked = false
  #closed = false

  constructor ({
    filePath,
    now,
    log,
    allowExtendedLabels = true,
    blockBytes = BG_BLOCK_BYTES,
    lockWaitMs = 300,
    lockStaleMs = 10000,
  } = {}) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('background: filePath 必须是绝对路径')
    this.#file = path.resolve(filePath)
    this.#now = typeof now === 'function' ? now : () => Date.now()
    this.#log = typeof log === 'function' ? log : () => {}
    this.#labels = allowedLabelSet(allowExtendedLabels !== false)
    this.#blockBytes = Number.isSafeInteger(blockBytes) && blockBytes >= 200 ? blockBytes : BG_BLOCK_BYTES
    this.#lockWaitMs = Number.isSafeInteger(lockWaitMs) && lockWaitMs >= 0 ? lockWaitMs : 300
    this.#lockStaleMs = Number.isSafeInteger(lockStaleMs) && lockStaleMs >= 1000 ? lockStaleMs : 10000
    this.#state = neutralState()
    this.#loadInitial()
  }

  #loadInitial () {
    const r = readStateFile(this.#file, this.#labels)
    if (r.kind === 'ok') {
      this.#state = r.value
      this.#stamp = `${r.mtimeMs}:${r.size}`
      return
    }
    if (r.kind === 'missing') return
    if (r.kind === 'identity') {
      this.#readOnly = true
      this.#log('[背景心境] 文件不是背景心境，只读，不覆盖')
      return
    }
    if (r.kind === 'corrupt') {
      this.#backupCorrupt()
      this.#log(`[背景心境] 状态文件损坏（${r.reason}），回中性；原文件已留档`)
      return
    }
    this.#readOnly = true
    this.#readOnlyReason = 'state_unreadable'
    this.#log('[背景心境] 文件读不了，先只读运行')
  }

  #backupCorrupt () {
    const r = backupCorrupt(this.#file, { now: this.#now, log: this.#log })
    if (!r.ok) this.#writeBlocked = true
    return r.ok
  }

  #neutralize () {
    this.#state = neutralState()
    this.#stamp = ''
  }

  refresh () {
    if (this.#closed) return { kind: 'closed' }
    if (this.#readOnly) return { kind: 'read_only' }
    if (this.#writeBlocked) return { kind: 'write_blocked' }

    let stamp = null
    try {
      stamp = stampOf(fs.statSync(this.#file))
    } catch (e) {
      if (!e || e.code !== 'ENOENT') return { kind: 'error' }
    }
    if (stamp === null) {
      if (this.#stamp !== '') this.#neutralize()
      return { kind: 'missing' }
    }
    if (stamp === this.#stamp) return { kind: 'ok' }

    const r = readStateFile(this.#file, this.#labels)
    if (r.kind === 'ok') {
      this.#state = r.value
      this.#stamp = `${r.mtimeMs}:${r.size}`
      return { kind: 'ok' }
    }
    if (r.kind === 'identity') {
      this.#readOnly = true
      this.#readOnlyReason = 'identity_mismatch'
      this.#state = neutralState()
      this.#log('[背景心境] 文件被换成了别的格式，停止读写')
      return { kind: 'identity' }
    }
    if (r.kind === 'corrupt') {
      this.#backupCorrupt()
      this.#neutralize()
      this.#log(`[背景心境] 状态文件损坏（${r.reason}），回中性`)
      return { kind: 'corrupt' }
    }
    if (r.kind === 'missing') {
      if (this.#stamp !== '') this.#neutralize()
      return { kind: 'missing' }
    }
    this.#readOnly = true
    this.#readOnlyReason = 'state_unreadable'
    this.#log('[背景心境] 文件读不了，停止写入')
    return { kind: 'error' }
  }

  #write (next) {
    const r = atomicWrite(this.#file, next, { log: this.#log })
    if (!r.ok) return false
    this.#state = next
    this.#stamp = `${r.mtimeMs}:${r.size}`
    return true
  }

  #mutationsOpen () {
    if (this.#closed) return 'closed'
    this.refresh()
    if (this.#writeBlocked) return 'write_blocked'
    if (this.#readOnly) return this.#readOnlyReason
    return null
  }

  #locked (work) {
    const lock = acquireFileLock(this.#file, {
      waitMs: this.#lockWaitMs,
      staleMs: this.#lockStaleMs,
      log: this.#log,
    })
    if (!lock.ok) return result(false, lock.reason)
    try {
      return work()
    } finally {
      lock.release()
    }
  }

  #timeOf (at) {
    if (at === undefined) return this.#now()
    return isSafeAt(at) ? at : null
  }

  #labelList (value) {
    if (value === undefined || value === null) return { ok: true, value: [] }
    if (!Array.isArray(value)) return { ok: false, reason: 'invalid_labels' }
    if (value.length > 3) return { ok: false, reason: 'too_many_labels' }
    const out = []
    for (const item of value) {
      if (typeof item !== 'string') return { ok: false, reason: 'invalid_label' }
      const label = item.trim()
      if (!label || countChars(label) > 12) return { ok: false, reason: 'invalid_label' }
      if (!this.#labels.has(label)) return { ok: false, reason: 'unknown_label' }
      if (!out.includes(label)) out.push(label)
    }
    return { ok: true, value: out }
  }

  /**
   * 记一件"她自己的生活"里的事。不要把任何人的私聊细节传进来。
   * @param {object} input { eventId, at, source, mood, labels, thought, unsure, summary }
   */
  observe (input = {}) {
    return this.#locked(() => this.#observe(input))
  }

  #observe ({ eventId, at, source = 'general', mood, labels, thought, unsure, summary, confirmed = true, sourceEventIds } = {}) {
    const blocked = this.#mutationsOpen()
    if (blocked) return result(false, blocked)
    if (confirmed === false) return result(false, 'not_confirmed')
    if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) return result(false, 'invalid_event_id')
    const time = this.#timeOf(at)
    if (time === null) return result(false, 'invalid_at')
    if (!BACKGROUND_SOURCES.includes(source)) return result(false, 'invalid_source')

    const moodCheck = cleanText(mood, { name: 'mood', max: 120 })
    if (!moodCheck.ok) return result(false, moodCheck.reason)
    const labelsCheck = this.#labelList(labels)
    if (!labelsCheck.ok) return result(false, labelsCheck.reason)
    const summaryCheck = cleanText(summary, { name: 'summary', max: 160 })
    if (!summaryCheck.ok) return result(false, summaryCheck.reason)
    let thoughtText = ''
    if (thought !== undefined && thought !== null) {
      const thoughtCheck = cleanText(thought, { name: 'thought', max: 200 })
      if (!thoughtCheck.ok) return result(false, thoughtCheck.reason)
      thoughtText = thoughtCheck.value
    }
    if (this.#state.evidence.some((x) => x.event_id === eventId)) return result(false, 'duplicate_event')
    if (time < this.#state.updated_at) {
      this.#log('[背景心境] 时间倒退，拒写旧事件')
      return result(false, 'out_of_order_event')
    }

    // 一条背景心境可能参考了多件事：把来源全部记下，撤回任一来源都能保守失效
    const sourceIds = [...new Set([
      eventId,
      ...(Array.isArray(sourceEventIds) ? sourceEventIds : []),
    ])]
    if (sourceIds.length > 20 || sourceIds.some((x) => typeof x !== 'string' || !EVENT_ID_RE.test(x))) {
      return result(false, 'invalid_source_event_ids')
    }

    const evidence = {
      event_id: eventId,
      source_event_ids: sourceIds,
      at: time,
      source,
      mood: moodCheck.value,
      labels: [...labelsCheck.value],
      summary: summaryCheck.value,
    }
    if (thoughtText) {
      evidence.thought = thoughtText
      evidence.unsure = unsure === true
    }
    const next = {
      ...this.#state,
      current_mood: moodCheck.value,
      labels: [...labelsCheck.value],
      thoughts: thoughtText
        ? [...this.#state.thoughts, {
          id: `bgth:${randomUUID()}`,
          event_id: eventId,
          source_event_ids: sourceIds,
          at: time,
          text: thoughtText,
          unsure: unsure === true,
        }].slice(-8)
        : this.#state.thoughts,
      evidence: [...this.#state.evidence, evidence].slice(-20),
      updated_at: time,
      revision: this.#state.revision + 1,
    }
    if (!this.#write(next)) return result(false, 'write_failed')
    return result(true, 'ok', { revision: next.revision })
  }

  /** 叙事性缓和：只动背景心境本身，不碰任何人 */
  soften (input = {}) {
    return this.#locked(() => this.#soften(input))
  }

  #soften ({ at, mood, summary, keepLabels } = {}) {
    const blocked = this.#mutationsOpen()
    if (blocked) return result(false, blocked)
    const time = this.#timeOf(at)
    if (time === null) return result(false, 'invalid_at')
    const moodCheck = cleanText(mood, { name: 'mood', max: 120 })
    if (!moodCheck.ok) return result(false, moodCheck.reason)
    const labelsCheck = this.#labelList(keepLabels)
    if (!labelsCheck.ok) return result(false, labelsCheck.reason)
    const summaryCheck = cleanText(summary === undefined ? '过了一阵子，心情缓下来一些' : summary, { name: 'summary', max: 160 })
    if (!summaryCheck.ok) return result(false, summaryCheck.reason)
    if (time < this.#state.updated_at) {
      this.#log('[背景心境] 时间倒退，拒写旧缓和')
      return result(false, 'out_of_order_soften')
    }

    const next = {
      ...this.#state,
      current_mood: moodCheck.value,
      labels: [...labelsCheck.value],
      updated_at: time,
      revision: this.#state.revision + 1,
    }
    if (!this.#write(next)) return result(false, 'write_failed')
    return result(true, 'ok', { revision: next.revision })
  }

  // ---------------------------------------------------------------- 撤回 / 保留期

  retract (input = {}) {
    return this.#locked(() => this.#retract(input))
  }

  #retract ({ eventId } = {}) {
    const blocked = this.#mutationsOpen()
    if (blocked) return result(false, blocked)
    if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) return result(false, 'invalid_event_id')
    const state = this.#state
    // 合成心境只要参考过这条事件，就保守失效；不做“只删一部分原因”的假装精确
    const hit = (x) => x.event_id === eventId
      || (Array.isArray(x.source_event_ids) && x.source_event_ids.includes(eventId))
    const evidence = state.evidence.filter((x) => !hit(x))
    const thoughts = state.thoughts.filter((x) => !hit(x))
    const removed = {
      evidence: state.evidence.length - evidence.length,
      thoughts: state.thoughts.length - thoughts.length,
    }
    if (!removed.evidence && !removed.thoughts) return result(false, 'not_found')
    const last = [...evidence].reverse()[0]
    const next = {
      ...state,
      evidence,
      thoughts,
      current_mood: last && last.mood ? last.mood : BG_MOOD,
      labels: last && Array.isArray(last.labels) ? [...last.labels] : [],
      revision: state.revision + 1,
    }
    if (!this.#write(next)) return result(false, 'write_failed')
    return result(true, 'ok', { removed, revision: next.revision })
  }

  prune (input = {}) {
    return this.#locked(() => this.#prune(input))
  }

  #prune ({ before } = {}) {
    const blocked = this.#mutationsOpen()
    if (blocked) return result(false, blocked)
    if (!isSafeAt(before)) return result(false, 'invalid_at')
    const state = this.#state
    const evidence = state.evidence.filter((x) => x.at >= before)
    const thoughts = state.thoughts.filter((x) => x.at >= before)
    const removed = {
      evidence: state.evidence.length - evidence.length,
      thoughts: state.thoughts.length - thoughts.length,
    }
    if (!removed.evidence && !removed.thoughts) return result(false, 'not_found')
    const last = [...evidence].reverse()[0]
    const next = {
      ...state,
      evidence,
      thoughts,
      current_mood: last && last.mood ? last.mood : BG_MOOD,
      labels: last && Array.isArray(last.labels) ? [...last.labels] : [],
      revision: state.revision + 1,
    }
    if (!this.#write(next)) return result(false, 'write_failed')
    return result(true, 'ok', { removed, revision: next.revision })
  }

  promptBlock ({ maxBytes = this.#blockBytes } = {}) {
    if (this.#closed) return ''
    this.refresh()
    if (this.status === 'read_only') return ''
    const state = this.#state
    const optional = []
    if (state.labels.length) optional.push(`情绪标签：${state.labels.join('、')}`)
    if (state.thoughts.length) {
      optional.push([
        '她心里还惦记的：',
        ...state.thoughts.slice(-2).map((item) => `- ${item.text}${item.unsure ? '（她自己也没想明白）' : ''}`),
      ].join('\n'))
    }
    return composeBoundedBlock({
      head: [
        '[她自己的背景心境，不是对任何人的评价]',
        `她最近的整体心情：${state.current_mood}`,
      ],
      optional,
      tail: ['（这些来自她自己的生活和创作，不包含任何人的私聊内容；只作背景，不必每句话都提。）'],
      maxBytes,
    })
  }

  snapshot () {
    const state = this.#state
    return Object.freeze({
      scope: state.scope,
      current_mood: state.current_mood,
      labels: Object.freeze([...state.labels]),
      thoughts: Object.freeze(state.thoughts.map((x) => Object.freeze({ ...x }))),
      evidence: Object.freeze(state.evidence.map((x) => Object.freeze({ ...x }))),
      updated_at: state.updated_at,
      revision: state.revision,
      status: this.status,
    })
  }

  exportState () {
    return JSON.parse(JSON.stringify(this.#state))
  }

  reload () {
    if (this.#closed || this.#readOnly) return false
    this.#stamp = 'reload'
    const r = this.refresh()
    return r.kind === 'ok' || r.kind === 'missing'
  }

  close () {
    this.#closed = true
  }

  get status () {
    if (this.#closed) return 'closed'
    if (this.#readOnly) return 'read_only'
    if (this.#writeBlocked) return 'write_blocked'
    return 'ok'
  }

  get meta () {
    return Object.freeze({
      schema: BG_SCHEMA,
      scope: BG_SCOPE,
      file_path: this.#file,
      block_bytes: this.#blockBytes,
      lock_wait_ms: this.#lockWaitMs,
      lock_stale_ms: this.#lockStaleMs,
    })
  }
}

export function createBackgroundMood (options) {
  const mood = new BackgroundMood(options || {})
  return Object.freeze({
    observe: (input) => mood.observe(input),
    soften: (input) => mood.soften(input),
    retract: (input) => mood.retract(input),
    prune: (input) => mood.prune(input),
    promptBlock: (input) => mood.promptBlock(input),
    snapshot: () => mood.snapshot(),
    exportState: () => mood.exportState(),
    reload: () => mood.reload(),
    close: () => mood.close(),
    get status () { return mood.status },
    get meta () { return mood.meta },
  })
}
