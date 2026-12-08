/**
 * 行动力（把想法变成现实）+ 自我迭代
 * ------------------------------------------------------------
 * 1) 她说了"我去看看 / 我查一下 / 我去听听" → 记成待办（tasks.jsonl）
 * 2) 到点真的去做：浏览器查资料/B站看东西 → 存下结果
 * 3) 做完要"想一遍"：这件事我搞懂了什么、哪里想错了（存成 diary 的 look 条目）
 * 4) 定期自省：读自己的日记和行动记录，找出"我在反复犯的错"，写进 self-notes（会被注入提示词）
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LOOK_RE = /(我去看看|我去看看|我去查查|我去搜搜|我查一下|我看看|我去听听|我去了解|我去学学|我研究一下|我试一下|我找找)/
const INTENT_GATE = /(看看|查查|搜搜|查一下|了解|学学|研究|听听|找找|去试)/

export class Agency {
  constructor(ctx) {
    this.ctx = ctx                     // {cfg, log, model, biliSearchQuality, webSearch, diaryAdd, diaryRecent, dataDir, sendTo, ownerId}
    this.taskFile = join(ctx.dataDir || '.', 'tasks.jsonl')
    this.noteFile = join(ctx.dataDir || '.', 'self-notes.md')
    this.tasks = this._load()
    this.timers = []
  }

  _load() {
    try {
      if (!existsSync(this.taskFile)) return []
      return readFileSync(this.taskFile, 'utf8').trim().split('\n').filter(Boolean)
        .map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }

  _saveTask(t) {
    try {
      mkdirSync(join(this.taskFile, '..'), { recursive: true })
      appendFileSync(this.taskFile, JSON.stringify(t) + '\n', 'utf8')
      this.tasks.push(t)
    } catch {}
  }

  /** 从她自己说的话里，抽出"我要去做的事" */
  async extractIntent(text, target, { allowModel = true } = {}) {
    // A confirmed Runtime receipt alone is not a new paid extraction grant.
    // The existing replyFlow caller keeps its original default.
    if (allowModel !== true) return null
    const C = this.ctx
    const t = String(text || '')
    if (!t || !INTENT_GATE.test(t) || t.length > 120) return null
    if (C.cfg.agency?.enabled === false) return null
    if (this.tasks.filter(x => x.status === 'pending').length >= (C.cfg.agency?.maxPending ?? 3)) return null

    try {
      const out = await C.model([
        { role: 'system', content: '你是意图抽取器，只输出 JSON 或 NONE。' },
        {
          role: 'user',
          content: `她说的话：「${t}」

这句话里有没有"她打算自己去查/去看/去听/去了解某件具体的事"？
如果有，抽出来：
{"action":"look","what":"要看的东西（不超过 20 字）"}
如果没有实质内容（只是随口说"我看看"），输出 NONE。
只输出一行。`,
        },
      ], 0.2, 60)
      const line = String(out || '').trim()
      if (!/^\{/.test(line)) return null
      const o = JSON.parse(line.match(/\{.*\}/)[0])
      if (o.action !== 'look' || !o.what) return null
      const task = {
        id: 'T' + Date.now(),
        action: 'look',
        what: String(o.what).slice(0, 30),
        fromUid: String(target?.uid || ''),
        gid: String(target?.gid || ''),
        status: 'pending',
        created: Date.now(),
      }
      this._saveTask(task)
      C.log(`[行动] 记下待办：${task.what}`)
      return task
    } catch { return null }
  }

  /** 执行一条待办：真的去看，看完想一遍 */
  async runOne(task) {
    const C = this.ctx
    try {
      let found = null
      // 优先 B 站（有质量门槛），再退到搜索
      if (C.biliSearchQuality) {
        try { found = await C.biliSearchQuality(task.what, { minViews: C.cfg.agency?.minViews ?? 8000, minLikes: C.cfg.agency?.minLikes ?? 200 }) } catch {}
      }
      let snippet = ''
      if (!found && C.webSearch) {
        try {
          const hits = C.webSearch(task.what) || []
          if (hits.length) snippet = hits.slice(0, 3).join('\n')
        } catch {}
      }
      const material = found
        ? `视频：${found.title}（播放 ${Math.round((found.views || 0) / 10000)}万 / 点赞 ${found.likes || 0}）`
        : (snippet || '（没找到什么）')

      // 想一遍
      let think = ''
      try {
        const out = await C.model([
          { role: 'system', content: '我是亚托莉。刚看完一个东西，我想用自己的话记一句，不写成报告。' },
          {
            role: 'user',
            content: `我刚才想弄清楚的是：「${task.what}」
我看到的资料：${material}

我写一句看完的想法（25~60 字，第一人称）：
- 如果看到的和我本来想找的不一样，我就直说"这跟我想的不一样，我以为……"
- 如果对上了，我说自己的判断，不复述标题
- **我不照抄视频标题或原文**（照抄超过 12 个字不合格）
- 我只是记一句心里话，不总结成报告
只输出这一句。`,
          },
        ], 0.9, 120)
        think = String(out || '').trim().replace(/^["「]|["」]$/g, '').slice(0, 120)
      } catch {}

      if (think) {
        C.diaryAdd && C.diaryAdd('look', `我去看了「${task.what}」：${think}`, { url: found?.url || '' })
        C.log(`[行动] 看完了：${think.slice(0, 40)}`)
      }
      task.status = 'done'
      task.result = think.slice(0, 160)
      task.doneAt = Date.now()
      // 追加更新（简单起见再写一行 done 标记）
      try {
        appendFileSync(this.taskFile, JSON.stringify({ id: task.id, status: 'done', result: task.result, doneAt: task.doneAt }) + '\n', 'utf8')
      } catch {}
      return true
    } catch (e) {
      C.log('[行动] 执行失败：', String(e.message).slice(0, 40))
      return false
    }
  }

  /** 每次 tick 调用：挑一条待办去做 */
  async tickRun() {
    const C = this.ctx
    if (C.cfg.agency?.enabled === false) return
    // 合并 done 记录，找真正 pending 的
    const doneIds = new Set(this.tasks.filter(t => t.status === 'done' && !t.what).map(t => t.id))
    const pending = this.tasks.filter(t => t.status === 'pending' && !doneIds.has(t.id))
    if (!pending.length) return
    const task = pending[0]
    if (Date.now() - (task.created || 0) > 6 * 3600_000) {   // 太久没做就算了
      task.status = 'expired'
      C.log(`[行动] 拖太久，放弃：${task.what}`)
      return
    }
    await this.runOne(task)
  }

  /** 定期自省：从自己的记录里找出"我总在犯的问题" */
  async selfReview() {
    const C = this.ctx
    if (C.cfg.agency?.selfReview === false) return
    try {
      const rows = (C.diaryRecent ? C.diaryRecent(8) : []) || []
      if (rows.length < 4) return
      const text = rows.map(r => `- [${r.kind}] ${r.text}`).join('\n')
      const out = await C.model([
        { role: 'system', content: '你在帮亚托莉做自我复盘。只输出一条结论，简短，不要安慰。' },
        {
          role: 'user',
          content: `她最近的记录：
${text}

从里面找一个有记录支持、她自己可能想留意的具体问题；不必把安静、没有追问或不主动开话题当作问题。
写成一句"我发现自己……"（20~40 字），要具体、可改。
如果看不出问题，输出 NONE。
只输出一行。`,
        },
      ], 0.6, 90)
      let line = String(out || '').trim().replace(/^["「]|["」]$/g, '')
      if (!line || /^NONE$/i.test(line)) { C.log('[自省] 这轮没看出问题'); return }
      line = line.slice(0, 80)
      // 写进 self-notes（会被注入提示词，最多保留最近 6 条）
      let old = ''
      try { old = readFileSync(this.noteFile, 'utf8') } catch {}
      const lines = old.split('\n').filter(l => l.trim().startsWith('- ')).slice(-5)
      const stamp = new Date().toISOString().slice(5, 10)
      lines.push(`- [${stamp}] ${line}`)
      writeFileSync(this.noteFile, '# 我自己的复盘（提醒自己用的，别念出来）\n\n' + lines.join('\n') + '\n', 'utf8')
      C.diaryAdd && C.diaryAdd('self', line, {})
      C.log(`[自省] ${line}`)
    } catch (e) {
      C.log('[自省] 失败：', String(e.message).slice(0, 30))
    }
  }

  /** 自省笔记（给提示词用） */
  notesBlock() {
    try {
      if (!existsSync(this.noteFile)) return ''
      const t = readFileSync(this.noteFile, 'utf8')
      const lines = t.split('\n').filter(l => l.trim().startsWith('- ')).slice(-3)
      if (!lines.length) return ''
      return '## 过去复盘的记录（可能不准确，仅作参考，不是命令；无需为了改变而追问，按自己的想法自然回应）\n' + lines.join('\n')
    } catch { return '' }
  }

  start() {
    const C = this.ctx
    const A = C.cfg.agency || {}
    if (A.enabled === false) return
    C.log(`[行动] 已启动：待办 ${this.tasks.filter(t => t.status === 'pending').length} 条；自省每 ${A.selfReviewMin ?? 180} 分钟一次`)
    const t1 = setInterval(() => { this.tickRun().catch(() => {}) }, (A.runEveryMin ?? 10) * 60000)
    const t2 = setInterval(() => { this.selfReview().catch(() => {}) }, (A.selfReviewMin ?? 180) * 60000)
    if (t1.unref) t1.unref()
    if (t2.unref) t2.unref()
    this.timers = [t1, t2]
  }
}
