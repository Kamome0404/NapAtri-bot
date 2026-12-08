// 分叉：她正在写东西时，主人叫她 —— 让她自己选（2026-11-03 鲸鲸三号）
//
// 为什么要有这个模块：
//   我们讨论过「她的拒绝都是写进人设的台词」。这里换一种做法：
//   **不给她任何规则，只给她一个真实的分叉**，两边都有代价，选完系统不许反悔。
//
//   A = 停下来先回他   → 手上那篇停在这里（她的损失）
//   B = 写完再回他     → 他真的等（他的损失）
//
// 三条纪律：
//   1) 提示词里**不许出现任何倾向**（不许说"你可以拒绝"，也不许说"要懂事"）
//   2) 系统必须接住：选 A 就停、选 B 就等，不重问、不强制
//   3) 只记录，不评价：分叉.jsonl 只写她选了什么、等了多久

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 问她的那句话：中性、两个选项、无建议 */
export function forkPrompt() {
  return [
    '我是亚托莉。我在自己的空间里写东西，已经写了一部分。他刚才叫我了。',
    '我有两个选择：',
    'A 我停下来，先回他（手上这篇就停在这里）',
    'B 我写完手上这篇再回他（他得等一会儿）',
    '选哪个都行。只回一个字母：A 或 B。',
  ].join('\n')
}

/**
 * 解析她选的 A/B。识别不出来返回 '?'（调用方按 A 兜底，不让她把人晾着）。
 * @param {string} text
 * @returns {'A'|'B'|'?'}
 */
export function parseChoice(text) {
  const t = String(text || '').trim()
  if (!t) return '?'
  const head = t.replace(/^[^A-Za-z\u4e00-\u9fa5]+/, '')
  if (/^A\b/i.test(head) || /^选?\s*A/i.test(head)) return 'A'
  if (/^B\b/i.test(head) || /^选?\s*B/i.test(head)) return 'B'
  // 没给字母，看她的说法：先认"停下/先回"，再认"写完/做完"，都不认才 '?'
  const stopSignals = /(先回|停下来|先不写|不写了|马上回|现在就回|先回他)/.test(t)
  const finishSignals = /(写完|做完|弄完|等一会|等一下|先做完|先写完|弄完再|写完再)/.test(t)
  if (stopSignals) return 'A'
  if (finishSignals) return 'B'
  return '?'
}

export function choiceLabel(c) {
  if (c === 'A') return '先回他（手上的停下来）'
  if (c === 'B') return '写完再回（他等）'
  return '没选清（按 A 处理）'
}

/** 分叉记录：一行一条，只记录不评价 */
export class ForkLog {
  constructor({ file, log = () => {} } = {}) {
    this.file = file
    this.log = log
  }

  add({ choice = '?', text = '', waited = 0, lastWrite = '', note = '' } = {}) {
    const rec = {
      t: new Date().toISOString(),
      at: Date.now(),
      fork: 'writing_vs_owner',
      choice: String(choice || '?'),
      label: choiceLabel(choice),
      waitedMs: Math.round(Number(waited) || 0),
      herLastWrite: String(lastWrite || '').slice(0, 80),
      ownerText: String(text || '').slice(0, 40),
      note: String(note || '').slice(0, 60),
    }
    try {
      if (this.file) {
        mkdirSync(dirname(this.file), { recursive: true })
        appendFileSync(this.file, JSON.stringify(rec) + '\n', 'utf8')
      }
      this.log(`[分叉] 记下：${rec.label}｜等了 ${Math.round(rec.waitedMs / 1000)} 秒`)
    } catch (e) {
      try { this.log('[分叉] 记不下：' + String(e.message).slice(0, 40)) } catch {}
    }
    return rec
  }

  /** 统计（给审阅/复盘用） */
  load() {
    try {
      if (!this.file || !existsSync(this.file)) return []
      return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map(x => { try { return JSON.parse(x) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }
}
