// 多会话外壳：一个机器人要同时面对很多人，但每个人的心境必须各自独立
//
// 这一层只做四件事，别的都不做：
//   1. 按 scope 开/缓存插件实例（private:<uid> 一文件）
//   2. 已经确认送达的一轮对话 → 问模型要 appraisal → 交给插件
//   3. 给提示词要一段 block
//   4. 定时回看，把已经淡下去的心境写成 soften
//
// 所有方法都不会把异常抛给聊天主流程：出错就返回 reason，聊天照常。
import path from 'node:path'
import fs from 'node:fs'
import { createEmotionPlugin } from './emotion-plugin.mjs'
import { createBackgroundMood } from './background-mood.mjs'
import { buildAppraisalPrompt, buildSoftenPrompt, parseAppraisal, parseSoften } from './appraisal.mjs'
import { askSafely } from './ask.mjs'
import { isWorthAppraising } from './gate.mjs'

const SCOPE_RE = /^private:([1-9]\d{4,19})$/
const UID_RE = /^[1-9]\d{4,19}$/

/** uid → scope（目前只支持私聊；群聊故意不做，避免跨用户共享一份心境） */
export function scopeOf (uid) {
  const value = String(uid || '')
  if (!UID_RE.test(value)) throw new Error('emotion: uid 不合法')
  return `private:${value}`
}

/** 用户是不是在明确纠正她。只是提示，不代替主程序判断。 */
export function detectCorrection (text) {
  const value = String(text || '')
  return /(你误会|误会了|我不是这个意思|我没那个意思|你想多了|不是这个意思|别多想|并没有那个意思|理解错了|你理解错|说反了)/.test(value)
}

/**
 * @param {object} options
 * @param {string} options.dataDir   绝对路径，每个 scope 一个 json
 * @param {(prompt:string)=>Promise<string>|string} [options.ask] 模型调用（由主程序注入）
 * @param {Function} [options.log]
 * @param {Function} [options.now]
 * @param {number} [options.softenGapMs] 多久没新证据才回看（默认 6 小时）
 * @param {number} [options.maxScopes]   内存里最多缓存多少个会话
 * @param {boolean} [options.allowExtendedLabels]
 * @param {string} [options.backgroundFile] 她自己的背景心境（一份，不分人）；不传就不启用
 */
export function createEmotionRouter (options = {}) {
  const {
    dataDir,
    ask = null,
    log = () => {},
    now = () => Date.now(),
    softenGapMs = 6 * 60 * 60 * 1000,
    maxScopes = 200,
    timeoutMs = 20000,
    allowExtendedLabels = true,
    backgroundFile = null,
    softenConcurrency = 4,
    softenBudgetMs = 60000,
    appraiseGate = true,
    shouldAppraise = isWorthAppraising,
    retractRebuild = false,
  } = options

  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new Error('emotion: dataDir 必须是绝对路径')
  }
  if (backgroundFile !== null && (typeof backgroundFile !== 'string' || !path.isAbsolute(backgroundFile))) {
    throw new Error('emotion: backgroundFile 必须是绝对路径')
  }

  const background = backgroundFile
    ? createBackgroundMood({ filePath: backgroundFile, now, log, allowExtendedLabels })
    : null

  const cache = new Map()
  let closed = false

  function open (scope) {
    if (closed) return null
    const match = SCOPE_RE.exec(String(scope || ''))
    if (!match) return null
    const uid = match[1]
    const existing = cache.get(scope)
    if (existing) {
      cache.delete(scope)
      cache.set(scope, existing)
      return existing
    }
    let plugin
    try {
      plugin = createEmotionPlugin({
        filePath: path.join(dataDir, `private-${uid}.json`),
        scope,
        uid,
        now,
        log,
        allowExtendedLabels,
      })
    } catch (e) {
      log(`[情绪] 打不开 ${scope}：${String(e && e.message || e).slice(0, 60)}`)
      return null
    }
    cache.set(scope, plugin)
    while (cache.size > maxScopes) {
      const oldest = cache.keys().next().value
      try { cache.get(oldest).close() } catch {}
      cache.delete(oldest)
    }
    return plugin
  }

  function snapshot (scope) {
    const plugin = open(scope)
    return plugin ? plugin.snapshot() : null
  }

  function block (scope) {
    const personal = (() => {
      const plugin = open(scope)
      if (!plugin) return ''
      try {
        return plugin.promptBlock()
      } catch (e) {
        log(`[情绪] 注入失败，跳过：${String(e && e.message || e).slice(0, 60)}`)
        return ''
      }
    })()
    const bg = backgroundBlock()
    // 两段分开给，各自有表头；不合并成“她现在很爱你所以……”这种句子
    return [bg, personal].filter(Boolean).join('\n\n')
  }

  function backgroundBlock () {
    if (!background) return ''
    try {
      return background.promptBlock()
    } catch (e) {
      log(`[情绪] 背景心境注入失败，跳过：${String(e && e.message || e).slice(0, 60)}`)
      return ''
    }
  }

  function backgroundSnapshot () {
    return background ? background.snapshot() : null
  }

  function backgroundObserve (input) {
    if (!background) return Object.freeze({ applied: false, reason: 'no_background' })
    return background.observe(input)
  }

  function journal (scope, input) {
    const plugin = open(scope)
    return plugin ? plugin.journal(input) : Object.freeze([])
  }

  function reset (scope, input) {
    if (closed) return Promise.resolve(Object.freeze({ applied: false, reason: 'closed' }))
    return enqueue(String(scope || ''), () => {
      const plugin = open(scope)
      return plugin ? plugin.reset(input) : Object.freeze({ applied: false, reason: 'unsupported_scope' })
    })
  }

  /** 用户撤回：删掉这条消息带来的情绪证据/念头/账目；rebuild 可选保守回滚 */
  function retract (scope, eventId, { rebuild = retractRebuild } = {}) {
    if (closed) return Promise.resolve(Object.freeze({ applied: false, reason: 'closed' }))
    return enqueue(String(scope || ''), () => {
      const plugin = open(scope)
      if (!plugin) return Object.freeze({ applied: false, reason: 'unsupported_scope' })
      plugin.reload()
      return plugin.retract({ eventId, rebuild: rebuild === true })
    })
  }

  function backgroundRetract (eventId) {
    if (!background) return Object.freeze({ applied: false, reason: 'no_background' })
    return background.retract({ eventId })
  }

  // 同一会话串行：问模型那几秒里，定时回看和新消息不能互相覆盖。
  // （模型调用是 await 的，这期间同一个 scope 的其它写操作必须排队）
  const queues = new Map()

  function enqueue (scope, task) {
    const prev = queues.get(scope) || Promise.resolve()
    const run = prev.then(() => task(), () => task())
    const tail = run.then(() => {}, () => {})
    queues.set(scope, tail)
    tail.then(() => { if (queues.get(scope) === tail) queues.delete(scope) })
    return run
  }

  function onConfirmedExchange (input = {}) {
    if (closed) return Promise.resolve({ applied: false, reason: 'closed' })
    return enqueue(String(input.scope || ''), () => appraiseAndObserve(input))
  }

  async function appraiseAndObserve ({ scope, eventId, at, userText = '', replyText = '', correction = false } = {}) {
    try {
      const plugin = open(scope)
      if (!plugin) return { applied: false, reason: 'unsupported_scope' }
      if (typeof ask !== 'function') return { applied: false, reason: 'no_model' }

      // 平淡的短句不整理：不写摘要、不写念头，也不调模型
      if (appraiseGate && !correction && !shouldAppraise({ userText, replyText })) {
        return { applied: false, reason: 'skipped_trivial' }
      }

      // 别人可能刚写过：问模型之前先读一眼，别拿旧心境去评价这一轮
      plugin.reload()
      const snap = plugin.snapshot()
      const prompt = buildAppraisalPrompt({
        currentMood: snap.current_mood,
        labels: snap.labels,
        recent: snap.evidence.slice(-2),
        event: { userText, replyText },
        allowExtendedLabels,
        correction,
      })
      const raw = await askSafely(() => ask(prompt), timeoutMs, log)
      if (raw === null) return { applied: false, reason: 'model_failed' }
      const parsed = parseAppraisal(raw, { allowExtendedLabels })
      if (!parsed.ok) return { applied: false, reason: `appraisal_${parsed.reason}`, warnings: parsed.warnings }

      const applied = plugin.observe({
        eventId,
        at,
        confirmed: true,
        appraisal: parsed.value,
        correction,
      })
      return {
        ...applied,
        mood: parsed.value.keep ? snap.current_mood : parsed.value.mood,
        labels: parsed.value.keep ? snap.labels : parsed.value.labels,
        warnings: parsed.warnings,
      }
    } catch (e) {
      log(`[情绪] 评估没走通，跳过：${String(e && e.message || e).slice(0, 80)}`)
      return { applied: false, reason: 'internal_error' }
    }
  }

  /** 扫一遍目录，看看有哪些人的心境文件（给定时任务用，不依赖内存缓存） */
  function listScopes () {
    let names = []
    try {
      names = fs.readdirSync(dataDir)
    } catch {
      return []
    }
    const out = []
    for (const name of names) {
      const match = /^private-([1-9]\d{4,19})\.json$/.exec(name)
      if (match) out.push(`private:${match[1]}`)
    }
    return out
  }

  /**
   * 定时回看：只处理“有证据、且已经安静够久”的会话。
   * 有并发上限和单轮总预算：宁可这轮跳过，也不让 200 个会话排 66 分钟。
   * 模型说“还在心上”就 keep，不写；模型没回话就什么都不做。
   */
  async function tickSoftening ({
    at,
    gapMs = softenGapMs,
    scope = null,
    concurrency = softenConcurrency,
    budgetMs = softenBudgetMs,
  } = {}) {
    if (closed) return []
    if (typeof ask !== 'function') return []
    const time = Number.isSafeInteger(at) ? at : now()
    const scopes = scope ? [scope] : listScopes()
    if (!scopes.length) return []

    const workersCount = Math.max(1, Math.min(
      Number.isSafeInteger(concurrency) && concurrency > 0 ? concurrency : softenConcurrency,
      16,
    ))
    const budget = Number.isSafeInteger(budgetMs) && budgetMs >= 0 ? budgetMs : softenBudgetMs
    const deadline = Date.now() + budget
    const outcomes = new Array(scopes.length)
    let cursor = 0

    async function worker () {
      for (;;) {
        const index = cursor++
        if (index >= scopes.length) return
        const item = scopes[index]
        if (Date.now() >= deadline) {
          outcomes[index] = { scope: item, applied: false, reason: 'skipped_budget' }
          continue
        }
        if (!open(item)) {
          outcomes[index] = null
          continue
        }
        // 先入队再 await：模型返回前，同一 scope 的新消息会排在后面
        outcomes[index] = await enqueue(item, () => softenOne(item, time, gapMs, deadline))
      }
    }

    await Promise.all(Array.from({ length: Math.min(workersCount, scopes.length) }, worker))
    return outcomes.filter(Boolean)
  }

  async function softenOne (item, time, gapMs, deadline) {
    const plugin = open(item)
    if (!plugin) return { scope: item, applied: false, reason: 'unsupported_scope' }
    try {
      const last = plugin.lastEvidenceAt()
      if (!last) return null
      if (time - last < gapMs) return null
      if (deadline !== undefined && Date.now() >= deadline) {
        return { scope: item, applied: false, reason: 'skipped_budget' }
      }

      const snap = plugin.snapshot()
      const prompt = buildSoftenPrompt({
        currentMood: snap.current_mood,
        labels: snap.labels,
        idleHours: (time - last) / 3600000,
        lastSummary: snap.evidence.length ? snap.evidence[snap.evidence.length - 1].summary : '',
        allowExtendedLabels,
      })
      const remaining = deadline === undefined ? timeoutMs : Math.max(1, Math.min(timeoutMs, deadline - Date.now()))
      const raw = await askSafely(() => ask(prompt), remaining, log)
      if (raw === null) {
        const overBudget = deadline !== undefined && Date.now() >= deadline
        return { scope: item, applied: false, reason: overBudget ? 'skipped_budget' : 'model_failed' }
      }

      const parsed = parseSoften(raw, { allowExtendedLabels })
      if (!parsed.ok || parsed.value.keep) {
        return { scope: item, applied: false, reason: parsed.ok ? 'kept' : `soften_${parsed.reason}` }
      }
      // 模型思考期间状态被改过（另一个进程/取消 reset）就作废，别拿旧结果盖新状态
      const outcome = plugin.soften({
        at: time,
        mood: parsed.value.mood,
        labels: parsed.value.labels,
        summary: parsed.value.summary,
        expectedRevision: snap.revision,
      })
      return { scope: item, ...outcome, warnings: parsed.warnings }
    } catch (e) {
      log(`[情绪] 回看没走通 ${item}：${String(e && e.message || e).slice(0, 60)}`)
      return { scope: item, applied: false, reason: 'internal_error' }
    }
  }

  function close () {
    closed = true
    if (background) {
      try { background.close() } catch {}
    }
    for (const plugin of cache.values()) {
      try { plugin.close() } catch {}
    }
    cache.clear()
  }

  return Object.freeze({
    scopeOf,
    block,
    backgroundBlock,
    backgroundSnapshot,
    backgroundObserve,
    backgroundRetract,
    snapshot,
    journal,
    reset,
    retract,
    onConfirmedExchange,
    tickSoftening,
    listScopes,
    open,
    close,
  })
}
