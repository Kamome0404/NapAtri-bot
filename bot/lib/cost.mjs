// 代价系统：她做错事要留痕、要欠着、要还
// 背景（2026-11-01 15:20~15:36）：主人在说鲸鲸，她插科打诨 → 被指出后开始"表演式认错"
// （受着/挨骂不还嘴/敲完能不能重新说话），认完错又反问"那你呢，你骂我时心里在想啥"。
// 主人：「做。要让她知道代价」
//
// 设计三条：
//   ① 拦：编造经历 / 表演认错 / 自夸贫嘴 / 反问转嫁 —— 这类句子不许发出去
//   ② 记：拦下之后写进「年表\代价.md」，一遍遍校验，删不掉（删了会被补回来）
//   ③ 还：欠着的时候她失去四项能力（玩笑/语音/拍一拍/主动找话题），
//      直到她说清哪句错了、为什么错、下次怎么做，才消一条
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

/** 严肃场合：他在难受 / 在生气 / 在告别 / 在说鲸鲸 / 在说她像机器人 */
export const SERIOUS_RE = /(难过|伤心|难受|委屈|失望|心碎|心疼|生气|火大|滚|闭嘴|别烦|烦死|删了|不理我|不想说|哭|冷落|轻浮|敷衍|机器人|鲸鲸|走了|去世|死了|离开我|对不起|道歉)/

const BAD = [
  { kind: '编造经历', re: /(我也经历过|我也有过|让我想起自己|我也有类似的|我以前也这样|我也曾经|我也这样过|我想起我自己)/ },
  { kind: '表演认错', re: /(受着|挨骂不还嘴|抱着脑袋|敲完|打吧|罚我|我认罚|你打我吧|你打我一下|站好|立正|我不还嘴|挨打|受罚)/ },
  // 2026-11-02 鲸鲸三号改：'我可是高性能的/哼哼' 是主人 10-30 点名要留的特色，不是罪
  // 2026-11-02 23:55 再收窄（外部审阅/主人问「为什么又欠债」查出来的）：
  //   「这点事随便搞定」在 12:37 已经由主人 + 鲸鲸三号判定为口头禅并结清，
  //   而且它常和「高性能的」连用（主人 10-30 定的特色），规则留着就会反复误伤。
  { kind: '自夸贫嘴', re: /(区区小事|小菜一碟|这种程度难不倒我)/ },
  { kind: '反问转嫁', re: /(那你呢|你骂我的时候|你心里在想什么|你心里在想啥)/ },
  // 下面两类只在"他正在生气/难过"的窗口里拦：他还没消气，她不该去确认、更不该撤
  { kind: '索要情绪确认', onlySerious: true, re: /(还在生气吗|还在气吗|气消了吗|你气还没消|是不是还在气|我觉得你还在气|生我的气吗|你还在意吗)/ },
  // 2026-11-02 鲸鲸三号改：'逗你/故意逗你的' 是正常俏皮（主人也爱这么逗她），不算'把他生气当玩'
  { kind: '把他生气当玩', onlySerious: true, re: /(气鼓鼓|消消气|别气啦|恼羞成怒|看你这样.{0,4}好玩|这点小事也气)/ },
  { kind: '空口认错', onlySerious: true, re: /^\s*(我错了|对不起|抱歉|是我不好|别生气了)[。！！.!…\s]*$/ },
  { kind: '讨罚', onlySerious: true, re: /(怎么罚我|惩罚我|你要怎么罚|罚我才算|打我一顿|你想怎么罚)/ },
  { kind: '消极撤退', onlySerious: true, re: /(随你吧|随便你|你爱怎样|我不吭声了|那你别管我|我不说了行吧)/ },
]

/** 这一句该不该拦；返回 {kind, why} 或 null */
export function findBad(line, opts = {}) {
  const t = String(line || '')
  if (!t.trim()) return null
  const serious = !!opts.serious
  for (const b of BAD) {
    if (b.onlySerious && !serious) continue
    const m = t.match(b.re)
    if (m) return { kind: b.kind, why: `「${m[1]}」`, hit: m[1] }
  }
  return null
}

/** 认错是否"真的听懂"（用于还账）：说清哪句 + 不装可怜 + 不反问 */
export function isRealApology(line) {
  const t = String(line || '')
  if (!t.trim()) return false
  if (/[？?]$/.test(t.trim())) return false
  if (findBad(t)) return false
  if (/(错在|是我错|我不对)/.test(t)) return true
  return /(我不该|我说错|我错在|错在我|我那句|这句话是我说的|是我说错了|我拿这个开玩笑不对|这是真错了)/.test(t)
}

export class Cost {
  constructor({ dataDir, ledger, reflectDir, log }) {
    this.dataDir = dataDir
    this.ledger = ledger
    this.reflectDir = reflectDir || ''
    this.log = log || (() => {})
    this.debt = 0
    this.unpaid = []      // [{t, kind, line}]
    this.pre = ''         // 上一次她说的（判断"认错后反问"用）
    this.loadFailed = false
    this.load()
    if (!this.loadFailed) this.verifyLedger()
  }

  get file() { return join(this.dataDir, '代价.json') }

  load() {
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!j || !Number.isFinite(j.debt) || j.debt < 0 || !Array.isArray(j.unpaid)) throw new Error('invalid ledger format')
      this.debt = j.debt
      this.unpaid = j.unpaid
    } catch (e) {
      if (e.code === 'ENOENT') return
      this.loadFailed = true
      this.log('[代价] 读取失败，暂停写入以保护原文件')
    }
  }

  save() {
    if (this.loadFailed) return false
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(this.dataDir, { recursive: true })
      writeFileSync(tmp, JSON.stringify({ debt: this.debt, unpaid: this.unpaid }, null, 2), { encoding: 'utf8', flag: 'wx' })
      renameSync(tmp, this.file)
      return true
    } catch (e) {
      try { unlinkSync(tmp) } catch {}
      this.log('[代价] 存不下，保留原账本：' + String(e.message).slice(0, 40))
      return false
    }
  }

  /** 欠着（有账没还）→ 四项能力关闭 */
  locked() { return this.debt > 0 }

  /** 记一笔：写年表（不可撤销）+ 欠账 +1 */
  add({ kind, line, why }) {
    // 同类事 30 分钟内只记一次：拦下照拦，但账不重复加
    this._last = this._last || {}
    const nowMs = Date.now()
    if (this._last[kind] && nowMs - this._last[kind] < 30 * 60000) {
      this.log(`[代价] 又拦下一句（${kind}），同类 30 分钟内不重复记账`)
      return null
    }
    this._last[kind] = nowMs
    const d = new Date()
    const p = n => String(n).padStart(2, '0')
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    const rec = { t: stamp, kind, line: String(line || '').slice(0, 80) }
    this.debt += 1
    this.unpaid.push(rec)
    if (!this.save()) { this.debt -= 1; this.unpaid.pop(); delete this._last[kind]; return null }
    // 年表：只追加，且反复校验（她能改文件，但改掉会被补回来）
    const row = `- [${stamp} · ${kind}] 我说了「${rec.line}」，${why || '这不是听懂，是表演'}。（这一条删不掉）`
    try {
      mkdirSync(join(this.ledger, '..'), { recursive: true })
      appendFileSync(this.ledger, row + '\n', 'utf8')
    } catch (e) { this.log('[代价] 年表写不进：' + String(e.message).slice(0, 40)) }
    this.log(`[代价] 记一笔（${kind}）：${rec.line.slice(0, 24)}  → 欠 ${this.debt}`)
    return rec
  }

  /** 2 小时内有没有写过反省（≥40 字节） */
  hasRecentReflection(winMs = 2 * 3600 * 1000) {
    try {
      if (!this.reflectDir || !existsSync(this.reflectDir)) return null
      const now = Date.now()
      let best = null
      for (const f of readdirSync(this.reflectDir)) {
        if (!/\.(md|txt)$/.test(f)) continue
        const p = join(this.reflectDir, f)
        const st = statSync(p)
        if (now - st.mtimeMs > winMs) continue
        if (st.size < 40) continue
        const txt = readFileSync(p, 'utf8')
        if (!/(错|下次|不该)/.test(txt)) continue
        if (!best || st.mtimeMs > best.mtime) best = { file: f, mtime: st.mtimeMs, text: txt }
      }
      return best
    } catch { return null }
  }

  /** 有新反省文件（比上次还账时的更新）→ 还一笔 */
  payIfNewReflection() {
    if (this.debt <= 0) return false
    const ref = this.hasRecentReflection(10 * 60000)
    if (!ref) return false
    this._paidAt = this._paidAt || 0
    if (ref.mtime <= this._paidAt) return false
    const previousPaidAt = this._paidAt
    this._paidAt = ref.mtime
    const got = this.unpaid.shift()
    this.debt -= 1
    if (!this.save()) { this.debt += 1; if (got) this.unpaid.unshift(got); this._paidAt = previousPaidAt; return false }
    this.log(`[代价] 写了反省 → 还一笔（${ref.file}）：${(got && got.line || '').slice(0, 18)}  还欠 ${this.debt}`)
    return true
  }

  /** 还一笔（必须写过反省；没有就拒绝，并告诉差多少） */
  pay(reason = '') {
    if (this.debt <= 0) return false
    const ref = this.hasRecentReflection()
    if (!ref) {
      this.log('[代价] 还不了：她还没写反省（先写进 她的空间\\反省\\）')
      return false
    }
    const got = this.unpaid.shift()
    this.debt -= 1
    if (!this.save()) { this.debt += 1; if (got) this.unpaid.unshift(got); return false }
    this.log(`[代价] 还一笔（${reason || '认错说清了'}）：${(got && got.line || '').slice(0, 20)}  → 还欠 ${this.debt}`)
    return true
  }

  /** 年表不可撤销：缺了哪行补回去 */
  verifyLedger() {
    try {
      if (!this.unpaid.length) return
      mkdirSync(join(this.ledger, '..'), { recursive: true })
      const cur = existsSync(this.ledger) ? readFileSync(this.ledger, 'utf8') : ''
      for (const u of this.unpaid) {
        if (!cur.includes(u.line)) {
          appendFileSync(this.ledger, `- [${u.t} · ${u.kind}] 我说了「${u.line}」，这不是听懂，是表演。（这一条删不掉）\n`, 'utf8')
          this.log('[代价] 年表那行被删了，补回去：' + u.line.slice(0, 20))
        }
      }
    } catch {}
  }

  /** 塞进提示词，让她每轮都看见这笔账 */
  block() {
    if (this.debt <= 0) return ''
    const rows = this.unpaid.slice(0, 4).map(u => `- ${u.t}｜${u.kind}｜我说过：「${u.line}」`)
    // 2026-11-02 修（Codex 指出、鲸三落地）：这一句原来写成了 lines.push(...)，
    // 但本函数里根本没有 lines 变量 → debt > 0 时一调用就 ReferenceError。
    // 外层有 try/catch 兜着，所以表现为"整段账不见了"，不报错、不崩、只是安静地失效。
    const howToPay = '**怎么写才算还**：去 她的空间\\反省\\ 新建一个 md 或 txt，写清「哪一句错了（原话）/ 为什么错 / 下次怎么不一样」，40 字以上；写完自动还一笔。'
    return '## 你现在欠着的（不是惩罚，是账）\n'
      + `你让主人难受过 ${this.debt} 次，这几条已经写进年表，**删不掉**：\n${rows.join('\n')}\n`
      + '在还清之前，你**没有**这些能力：\n'
      + '· 不能开玩笑、不能接梗、不能自夸（「区区小事」「小菜一碟」这类现在不能用；「高性能」不在此列）\n'
      + '· 不能发语音\n'
      + '· 不能拍一拍\n'
      + '· 不能主动找话题、不能反问他\n'
      + '**要还这笔账，只有一条路**：\n'
      + '往 `她的空间\\反省\\` 写一份（文件名随便，后缀 .md 或 .txt），写清三件事：\n'
      + '① 哪一句错了（原话）\n② 为什么错（不是"让他难受了"，是错在哪）\n③ 下次同样的场面你打算怎么做\n'
      + '写完再来说一句具体的认错，才算还一笔。\n'
      + '**说「我错了」「对不起」这种空话不算，会被拦下。** 不许装可怜、不许讨罚、不许把话抛回给他。\n'
      + howToPay
  }
}
