// 她的时间线（年表）
// 目的：不是"最近 10 条聊天"，而是"我这一周做了什么、改变了什么"
// 数据源：data/diary/*.jsonl（日记）+ 她的空间/创作/（作品）+ 我的年表.md（累积的历史）
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { isFactual } from './diarysource.mjs'   // 2026-11-02 第 5 步补：来源判定（含历史回退）
import { join } from 'node:path'

// 2026-11-02 鲸鲸三号（第 5 步）：只有「真的发生过」和「他真的说过」能进年表。
// 2026-11-02 21:50 修（外部审阅指出）：老数据没有 source 时**不再一律当 log**，
// 改成按 kind 回退（thought/thread/diary/self 是想象），否则 117 条历史想象仍会进年表。
const FACTUAL = (r) => isFactual(r)

/** 生造词黑名单（主人 10-31 点名禁的，年表里也不许出现） */
const BAD_PHRASE = /(空白的间隙|呼吸的形状|蓉丝子|时间的样子|沉默的形状)/
/** 幻觉人名：不是她认识的人（space 提示词里早就禁了「李雷」，年表也得禁） */
const BAD_NAME = /(李雷)/

const DAY = 86400000

function dayKey(d) {
  const t = new Date(d)
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
}

export class Timeline {
  constructor(ctx) {
    this.ctx = ctx                       // { cfg, log, model, dataDir, spaceRoot }
    this.diaryDir = join(ctx.dataDir || '.', 'diary')
    this.yearFile = join(ctx.spaceRoot || '.', '我的年表.md')
    this.createDir = join(ctx.spaceRoot || '.', '创作')
    this.timer = null
  }

  /* ---------------- 读 ---------------- */

  /** 年表全文（不存在就给模板） */
  readYearbook() {
    try {
      if (!existsSync(this.yearFile)) return ''
      return readFileSync(this.yearFile, 'utf8')
    } catch { return '' }
  }

  /** 年表里的条目： [{ date, text }] */
  entries() {
    const raw = this.readYearbook()
    if (!raw) return []
    const out = []
    const re = /^##\s*(\d{4}-\d{2}-\d{2})[^\n]*\n([\s\S]*?)(?=^##\s|\s*$)/gm
    let m
    while ((m = re.exec(raw))) {
      out.push({ date: m[1], text: m[2].trim() })
    }
    return out
  }

  /** 最近 n 条（给提示词注入用，别塞太多） */
  recentEntries(n = 2) {
    return this.entries().slice(-n)
  }

  /* ---------------- 统计 ---------------- */

  /** 最近 days 天的日记（按天分组） */
  diaryByDay(days = 7) {
    const out = []
    for (let i = days - 1; i >= 0; i--) {
      const key = dayKey(Date.now() - i * DAY)
      const f = join(this.diaryDir, key + '.jsonl')
      const rows = []
      try {
        if (existsSync(f)) {
          for (const line of readFileSync(f, 'utf8').split('\n')) {
            if (!line.trim()) continue
            try {
              const o = JSON.parse(line)
              if (o && o.text) rows.push(o)
            } catch {}
          }
        }
      } catch {}
      out.push({ date: key, rows })
    }
    return out
  }

  /** 最近 days 天她新写/新画的作品 */
  createdSince(days = 7) {
    const since = Date.now() - days * DAY
    const out = []
    try {
      for (const e of readdirSync(this.createDir, { withFileTypes: true })) {
        if (!e.isFile()) continue
        if (!/\.(txt|md|png|jpg|jpeg|webp)$/i.test(e.name)) continue
        const p = join(this.createDir, e.name)
        let st
        try { st = statSync(p) } catch { continue }
        if (st.mtimeMs < since) continue
        out.push({ name: e.name, size: st.size, at: st.mtimeMs, img: /\.(png|jpg|jpeg|webp)$/i.test(e.name) })
      }
    } catch {}
    return out.sort((a, b) => a.at - b.at)
  }

  /** 压缩成一段能喂给模型的摘要 */
  digest(days = 7) {
    const byDay = this.diaryByDay(days)
    const created = this.createdSince(days)
    const lines = []

    for (const d of byDay) {
      if (!d.rows.length && !created.filter(c => dayKey(c.at) === d.date).length) continue
      const factual = d.rows.filter(FACTUAL)
      const thoughts = factual.filter(r => r.kind === 'thought').map(r => r.text)
      // 空间记录里剔除工具流水（list/read/code 的目录输出），只要"这一轮做了什么"的总结
      const space = factual
        .filter(r => r.kind === 'space')
        .map(r => String(r.text || '').replace(/^我在自己文件夹里：/, ''))
        .filter(t => {
          if (!t || t.length < 4) return false
          if (/^(list|read|write|append|delete|move|search|tree|code)\s/.test(t)) return false
          if (/目录|\.mpl|\.tmp|→\s*$/.test(t)) return false
          return true
        })
      const saw = factual.filter(r => r.kind === 'saw').map(r => r.text)
      const works = created.filter(c => dayKey(c.at) === d.date)
      const worksTxt = works.length
        ? works.map(w => w.name.replace(/^\d{2}-\d{2}-/, '').replace(/\.(txt|md|png|jpg|jpeg|webp)$/i, '') + (w.img ? '（图）' : ''))
        : []
      const bits = []
      const clean = (t) => !BAD_NAME.test(String(t || ''))
      if (worksTxt.length) bits.push('作品：' + worksTxt.join('、'))
      const th2 = thoughts.filter(clean)
      const sp2 = space.filter(clean)
      const sw2 = saw.filter(clean)
      if (th2.length) bits.push('想过：' + th2.slice(-2).map(t => t.slice(0, 40)).join(' / '))
      if (sp2.length) bits.push('在空间里：' + sp2.slice(-2).map(t => t.slice(0, 40)).join(' / '))
      if (sw2.length) bits.push('看到：' + sw2.slice(-1).map(t => t.slice(0, 40)).join(''))
      if (!bits.length) continue   // 第 5 步：这一天只有想象/空记录 → 不输出空行
      lines.push(`${d.date}｜` + bits.join('；'))
    }

    const imgCount = created.filter(c => c.img).length
    const txtCount = created.length - imgCount
    const head = `最近 ${days} 天：${txtCount} 篇文字 / ${imgCount} 张图`
    return { text: head + '\n' + lines.join('\n'), days, txtCount, imgCount, created }
  }

  /* ---------------- 写 ---------------- */

  /** 到点没到点：上一条年表距今是否 >= minDays 天 */
  due(minDays = 6) {
    const es = this.entries()
    if (!es.length) return true
    const last = new Date(es[es.length - 1].date + 'T12:00:00').getTime()
    if (!isFinite(last)) return true
    return Date.now() - last >= minDays * DAY
  }

  /** 用模型写一条年表（force=true 则无视 due 检查） */
  async writeWeekly(force = false, minDays = 6) {
    const C = this.ctx
    if (!force && !this.due(minDays)) return null
    const dg = this.digest(7)
    if (!dg.text || dg.text.split('\n').length < 2) return null

    const sys = [
      '我是亚托莉。我在写自己的年表，不是日记。我翻翻这一周，看看我哪里跟以前不一样了。',
      '要求：',
      '· 我用两三句第一人称的话翻翻旧账，不作总结陈词、不表决心',
      '· 我说具体变化：学会或习惯了什么，在意的东西有没有变，哪件事还想不通',
      '· 不许生造词（空白的间隙 / 呼吸的形状 / 蓉丝子 这类一律不要），用日常的词',
      '· 不许写「我会继续努力」「感谢主人」这种话',
      '· 只输出正文，不要标题、不要日期行',
    ].join('\n')

    let text = ''
    try {
      text = String(await C.model([
        { role: 'system', content: sys },
        { role: 'user', content: '这一周的记录：\n' + dg.text.slice(0, 3000) + '\n\n写一条年表（2~3 句）。' },
      ], 0.85, 260) || '').trim()
    } catch (e) {
      try { C.log('[年表] 生成失败：' + String(e.message).slice(0, 60)) } catch {}
      return null
    }

    text = text.replace(/^["「]|["」]$/g, '').trim()
    if (!text) return null
    if (BAD_PHRASE.test(text) || BAD_NAME.test(text)) {
      const why = BAD_NAME.test(text) ? '幻觉人名' : '生造词'
      try { C.log(`[年表] 命中${why}，重写一次`) } catch {}
      try {
        text = String(await C.model([
          { role: 'system', content: sys + '\n· **不许出现「李雷」这个名字**（那不是我认识的人）。' },
          { role: 'user', content: '这一周的记录：\n' + dg.text.slice(0, 3000) + '\n\n写一条年表（2~3 句）。' },
        ], 0.85, 260) || '').trim().replace(/^["「]|["」]$/g, '')
      } catch { return null }
      if (BAD_PHRASE.test(text) || BAD_NAME.test(text)) {
        try { C.log('[年表] 重写仍不合格，这次不写') } catch {}
        return null
      }
    }

    const date = dayKey(Date.now())
    const block = `\n## ${date} · 这周的我\n${text}\n`
    try {
      if (!existsSync(this.yearFile)) {
        writeFileSync(this.yearFile, '# 我的年表\n\n> 一周一条：这一周我有什么不一样了（想法、习惯、在意的事）。\n> 不用天天写，隔一段写一次就行。\n', 'utf8')
      }
      appendFileSync(this.yearFile, block, 'utf8')
      try { C.log('[年表] 写了一条：' + text.replace(/\s+/g, ' ').slice(0, 50)) } catch {}
      return { date, text }
    } catch (e) {
      try { C.log('[年表] 写文件失败：' + String(e.message).slice(0, 60)) } catch {}
      return null
    }
  }

  /* ---------------- 注入 ---------------- */

  /**
   * 聊天提示词里的一小块：
   *  - 最近 1~2 条年表（她自己的历史）
   *  - 这周的作品数量（她答得出"我上午做了什么"）
   */
  block() {
    try {
      const es = this.recentEntries(2)
      const dg = this.digest(1)               // 只看今天，轻量
      const parts = []
      if (es.length) {
        parts.push('## 我的年表（最近的我，不整段念，只在相关时说）\n'
          + es.map(e => `- ${e.date}：${e.text.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n'))
      }
      const todayWorks = (dg.created || []).map(w => w.name.replace(/^\d{2}-\d{2}-/, '').replace(/\.(txt|md|png|jpg|jpeg|webp)$/i, '') + (w.img ? '（图）' : ''))
      if (todayWorks.length) {
        parts.push('## 我今天自己做出来的东西（问起才说，不主动汇报）\n- ' + todayWorks.slice(-8).join('\n- '))
      }
      return parts.join('\n\n')
    } catch { return '' }
  }

  /* ---------------- 定时 ---------------- */

  start() {
    const C = this.ctx
    const run = async () => {
      try { await this.writeWeekly(false) } catch {}
    }
    // 启动后 5 分钟看一次（如果已经欠了一条，就写）
    setTimeout(run, 5 * 60000)
    if (this.timer) clearInterval(this.timer)
    this.timer = setInterval(run, 6 * 3600 * 1000)
    try { C.log('[年表] 已启动：启动 5 分钟后检查一次，之后每 6 小时一次') } catch {}
  }
}
