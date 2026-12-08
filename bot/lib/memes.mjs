/**
 * 梗百科 v4
 * ------------------------------------------------------------
 * 真正的梗在**猎奇视频的弹幕/评论区**里，不在大博主的内容里。
 *
 * 流程：
 *   1) 搜「猎奇/抽象/鬼畜/迷惑行为…」→ 拿一批视频
 *   2) 取每个视频的 cid → 抓弹幕 XML（评论.bilibili.com）
 *   3) 统计高频短句（被反复刷的）+ 抽样
 *   4) 交给模型：从弹幕里提炼"被当梗刷的说法"，写进梗库
 *
 * 收梗标准：2~8 字、能单独说出口、无数字、不含盘点合集这类词；宁缺毋滥。
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync } from 'node:fs'
import { execFileSync as _execFileSyncRaw } from 'node:child_process'
// 2026-11-04 鲸三：原来直接 execFileSync('node', [bili-search]) → 每 45 分钟学梗时弹一个黑窗
// 和 main/webui 一样，包一层 windowsHide，所有外部命令都不弹窗
const execFileSync = (file, args, opts) => _execFileSyncRaw(file, args, Object.assign({ windowsHide: true }, opts))
import { join } from 'node:path'

import { fileURLToPath } from 'node:url'
const SEARCH_SCRIPT = fileURLToPath(new URL('../../tools/browser/bili-search.mjs', import.meta.url))
const HDR = { 'user-agent': 'Mozilla/5.0', referer: 'https://www.bilibili.com' }

const BAD_TITLE = /(盘点|合集|解说|vlog|Vlog|教程|测评|攻略|预告|直播回放|首播|完整版|超长|电影版|第[一二三四五六七八九十0-9]+集|大赏|排行榜|年度|总结)/

/** 搜一批猎奇/抽象视频（按播放排序，取有社区热度的） */
function searchVideos(keyword, n = 12) {
  try {
    const out = execFileSync(process.execPath, [SEARCH_SCRIPT, String(keyword).slice(0, 20), 'click', '1'],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 8 * 1024 * 1024 })
    const j = JSON.parse(out)
    const items = Array.isArray(j) ? j : (j.items || [])
    const seen = new Set()
    const rows = []
    for (const it of items) {
      const t = String(it.title || '').trim()
      const bv = (String(it.url || '').match(/BV[0-9A-Za-z]{8,12}/) || [])[0]
      if (!bv || !t || t.length > 45) continue
      if (BAD_TITLE.test(t)) continue
      if (seen.has(bv)) continue
      seen.add(bv)
      rows.push({ bv, title: t })
      if (rows.length >= n) break
    }
    return rows
  } catch { return [] }
}

/** bvid → cid */
async function getCid(bv) {
  try {
    const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bv}`, { headers: HDR, signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    return {
      aid: j?.data?.aid || 0,
      cid: j?.data?.pages?.[0]?.cid || 0,
      title: j?.data?.title || '',
      views: j?.data?.stat?.view || 0,
      danmaku: j?.data?.stat?.danmaku || 0,
      owner: j?.data?.owner?.name || '',
    }
  } catch { return { cid: 0 } }
}

/** 抓弹幕文本 */
async function getDanmaku(cid) {
  try {
    const r = await fetch(`https://comment.bilibili.com/${cid}.xml`, { headers: HDR, signal: AbortSignal.timeout(10000) })
    const xml = await r.text()
    const arr = [...xml.matchAll(/<d[^>]*>([^<]*)<\/d>/g)].map(m => m[1])
    return arr.filter(t => t && t.length >= 1 && t.length <= 24)
  } catch { return [] }
}

/** 抓热门评论（比弹幕更有句子感） */
async function getComments(aid, n = 20) {
  if (!aid) return []
  try {
    const r = await fetch(`https://api.bilibili.com/x/v2/reply/main?type=1&oid=${aid}&mode=3&ps=${n}`, { headers: HDR, signal: AbortSignal.timeout(9000) })
    const j = await r.json()
    const list = j?.data?.replies || []
    return list.map(c => String(c?.content?.message || '')).filter(Boolean)
  } catch { return [] }
}

const norm = s => String(s).replace(/[\s.,!?，。！？~～…、·]+/g, '').replace(/[0-9０-９]+/g, '')

export class MemeBank {
  constructor(ctx) {
    this.ctx = ctx
    this.file = join(ctx.dataDir || '.', 'memes.jsonl')
    this.items = []
    this.load()
  }

  load() {
    try {
      if (!existsSync(this.file)) { this.items = []; return }   // 首次运行：静默
      const raw = readFileSync(this.file, 'utf8')
      const body = raw.replace(/^\uFEFF/, '').trim()
      if (!body) {
        // 2026-11-05（GPT 64 号第 2 条）：空文件/只有 BOM 是"坏状态"，不是"没梗"。以前这里静默
        this.items = []
        this.badLines = 0
        try { this.ctx?.log?.('[梗库] 文件是空的（只有 BOM 或空白）——当作空库；如果这不是预期的，检查 data\\memes.jsonl') } catch {}
        return
      }
      const lines = body.split('\n').map(x => x.trim()).filter(Boolean)
      const items = []
      let badLines = 0
      for (const line of lines) {
        try {
          const x = JSON.parse(line)
          if (x && typeof x === 'object') items.push(x)
          else badLines++
        } catch { badLines++ }
      }
      this.items = items
      this.badLines = badLines
      // 只报"有几行坏"，不把梗库内容写进日志
      if (badLines) {
        try { this.ctx?.log?.(`[梗库] ${badLines} 行不是合法 JSON（共 ${lines.length} 行），已跳过`) } catch {}
      }
    } catch (e) {
      try { this.ctx?.log?.('[梗库] 读取失败：' + String(e.message || e).slice(0, 60)) } catch {}
      this.items = []
    }
  }

  save(item) {
    try {
      mkdirSync(join(this.file, '..'), { recursive: true })
      appendFileSync(this.file, JSON.stringify(item) + '\n', 'utf8')
      this.items.push(item)
    } catch {}
  }

  has(name) {
    const n = String(name || '').replace(/\s/g, '')
    if (!n) return false
    return this.items.some(x => String(x.name).replace(/\s/g, '') === n)
  }

  find(text, limit = 2) {
    const t = String(text || '')
    if (!t) return []
    const out = []
    for (const m of this.items) {
      const names = [m.name, ...(m.aliases || [])].filter(Boolean)
      for (const n of names) {
        if (String(n).length >= 2 && t.includes(String(n))) { out.push(m); break }
      }
      if (out.length >= limit) break
    }
    return out
  }

  block(text) {
    const M = this.ctx?.cfg?.memes || {}
    const freshDays = M.freshDays ?? 240
    const now = Date.now()
    const hits = this.find(text, 3)
      .filter(x => !x.ts || (now - x.ts) <= freshDays * 86400000)
      .slice(0, 2)
    if (!hits.length) return ''
    const lines = hits.map(m => `- ${m.name}：${String(m.meaning || '').slice(0, 80)}${m.example ? '（例：' + String(m.example).slice(0, 30) + '）' : ''}`)
    return '## 这些梗你知道（别解释给人听，随便甩一句）\n' + lines.join('\n')
  }

  /** 学一轮：从猎奇视频的弹幕里提炼 */
  async learnOnce() {
    const C = this.ctx
    const cfg = C.cfg
    const M = cfg.memes || {}
    if (M.enabled === false) return 0

    const kws = (M.danmakuKeywords && M.danmakuKeywords.length) ? M.danmakuKeywords
      : ['猎奇', '抽象', '迷惑行为', '离谱', '脑腐', '鬼畜', '沙雕', '怪话', '我看不懂但我大受震撼']
    const kw = kws[Math.floor(Math.random() * kws.length)]
    const vids = searchVideos(kw, 12)
    if (!vids.length) { C.log(`[梗百科] 搜「${kw}」没结果`); return 0 }

    // 随机挑 3 个视频，抓弹幕
    const picked = [...vids].sort(() => Math.random() - 0.5).slice(0, 3)
    const allTexts = []
    const usedTitles = []
    for (const v of picked) {
      const info = await getCid(v.bv)
      if (!info.cid) continue
      const ds = await getDanmaku(info.cid)
      const cs = await getComments(info.aid, 20)
      if (!ds.length && !cs.length) continue
      usedTitles.push(`${info.title.slice(0, 30)}（UP:${info.owner}，弹幕${info.danmaku}）`)
      allTexts.push(...ds)
      // 评论也放进来（去掉表情标签、超长句）
      allTexts.push(...cs.map(t => String(t).replace(/\[[^\]]{1,8}\]/g, '').trim()).filter(t => t && t.length <= 24))
      if (allTexts.length >= 900) break
      await new Promise(r => setTimeout(r, 400))
    }
    if (allTexts.length < 30) { C.log('[梗百科] 弹幕太少，跳过'); return 0 }

    // 统计高频（被反复刷的）
    const freq = new Map()
    for (const t of allTexts) {
      const n = norm(t)
      if (!n || n.length < 2 || n.length > 10) continue
      if (/^(哈哈+|hhh+|233+|\?+|！+|\.+|6+|好+|啊+|草+)$/.test(n)) continue   // 语气词不算
      freq.set(n, (freq.get(n) || 0) + 1)
    }
    const repeated = [...freq.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1]).slice(0, 25)
    const samples = [...new Set(allTexts.map(t => t.trim()).filter(t => t.length >= 2 && t.length <= 18))].slice(0, 40)

    C.log(`[梗百科] 抓了 ${allTexts.length} 条弹幕，高频 ${repeated.length} 个`)

    const prompt = `下面是一条${kw}类视频的**真实弹幕 + 热门评论**（网友边看边刷的）：

【被反复刷的】（次数）
${repeated.map(([t, c]) => `- ${t}（${c}次）`).join('\n') || '（没有反复刷的）'}

【随机样本】
${samples.map(t => '- ' + t).join('\n')}

视频：${usedTitles.join(' / ')}

任务：从这些弹幕里，找出 0~3 个**真正的梗**——网友会跟着刷、会拿出去用的说法。

要求（严格）：
- 名字 2~8 个字，能单独说出口
- 要**弹幕/评论区土生土长**的说法（例：倒反天罡、申请中译中、让我们说中文、CPU过载这类）
- 不要纯语气词（哈哈/6/草/啊啊）、不要单个表情、不要人身攻击、不要荤、不要政治
- 不确定就不写，宁缺毋滥
- 意思要写清"什么时候用"，例子要像弹幕里真会刷的

输出 0~3 行，每行一个 JSON：
{"name":"...","meaning":"...","example":"..."}
没有就一行都不输出。`

    let raw = ''
    try {
      raw = await C.model([
        { role: 'system', content: '你是中文网络梗百科，专精弹幕/评论区梗。只输出 JSON 行。' },
        { role: 'user', content: prompt },
      ], 0.9, 380)
    } catch (e) {
      C.log('[梗百科] 学习失败：', String(e.message).slice(0, 40))
      return 0
    }

    let n = 0
    for (const line of String(raw || '').split('\n')) {
      const m = line.match(/\{.*\}/)
      if (!m) continue
      let o = null
      try { o = JSON.parse(m[0]) } catch { continue }
      const name = String(o.name || '').trim().slice(0, 20)
      const meaning = String(o.meaning || '').trim().slice(0, 90)
      if (!name || !meaning) continue
      if (name.length < 2 || name.length > 8) continue
      if (/[0-9０-９]/.test(name)) continue
      if (BAD_TITLE.test(name)) continue
      if (this.has(name)) continue
      if (this.items.length >= (M.maxItems ?? 500)) break
      this.save({
        name, meaning,
        aliases: [],
        example: String(o.example || '').slice(0, 40),
        src: 'danmaku',
        from: usedTitles[0] || '',
        ts: Date.now(), hits: 0,
      })
      C.log(`[梗百科] + ${name}：${meaning.slice(0, 26)}`)
      n++
    }
    if (!n) C.log('[梗百科] 这轮弹幕里没提炼出梗（宁缺毋滥）')
    return n
  }

  start() {
    const C = this.ctx
    const M = C.cfg.memes || {}
    if (M.enabled === false) return
    const every = Math.max(20, M.learnEveryMin ?? 45)
    C.log(`[梗百科] 已启动：${every} 分钟从弹幕学一轮，现有 ${this.items.length} 条`)
    setTimeout(() => { this.learnOnce().catch(() => {}) }, 90000)
    const t = setInterval(() => { this.learnOnce().catch(() => {}) }, every * 60000)
    if (t.unref) t.unref()
  }
}
