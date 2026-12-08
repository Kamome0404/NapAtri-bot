/**
 * 知识库：从群聊里积累文本资料，落盘成 学习.txt
 * - 每条一行，带时间、类型、来源
 * - 去重：同样的内容不重复写
 * - 检索：按关键词重合度排序，供回复时"想起来"
 */
import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'node:fs'

const HEADER = `# 学习记录（自动积累，可以手工编辑）
# 格式：- [时间] (类型) 内容 #标签 ← 来源
# 类型：知识 / 金句 / 梗 / 说法
`

export class Knowledge {
  constructor(file, log = () => {}) {
    this.file = file
    this.log = log
    if (!existsSync(file)) {
      try { writeFileSync(file, HEADER, 'utf8') } catch {}
    }
  }

  count() {
    try {
      return readFileSync(this.file, 'utf8').split('\n').filter(l => l.startsWith('- [')).length
    } catch { return 0 }
  }

  add({ text, tags = [], from = '', kind = '知识' }) {
    const t = String(text || '').replace(/\s+/g, ' ').trim()
    if (t.length < 4 || t.length > 200) return false
    let old = ''
    try { old = readFileSync(this.file, 'utf8') } catch {}
    if (old.includes(t)) { return false }          // 已有，跳过
    const tagStr = tags.filter(Boolean).map(x => `#${x}`).join(' ')
    const line = `- [${new Date().toLocaleString('zh-CN')}] (${kind}) ${t}${tagStr ? ' ' + tagStr : ''}${from ? ` ← ${from}` : ''}`
    try {
      appendFileSync(this.file, line + '\n', 'utf8')
      this.log(`学到一条（${kind}）：${t.slice(0, 30)}`)
      return true
    } catch (e) {
      this.log('写学习.txt 失败：', e.message)
      return false
    }
  }

  /** 按关键词重合度找最相关的几条；preferTag 命中权重大，短查询直接在该标签里随机 */
  search(query, limit = 3, preferTag = '') {
    let lines = []
    try {
      lines = readFileSync(this.file, 'utf8').split('\n').filter(l => l.startsWith('- ['))
    } catch { return [] }
    if (!lines.length) return []

    // 指定标签时只在对应类别检索；没有命中就不回退其他类型。
    if (preferTag) {
      lines = lines.filter(l => l.includes('#' + preferTag))
      if (!lines.length) return []
    }

    const q = String(query || '')
    const strip = l => l.replace(/^- \[[^\]]+\]\s*\([^)]*\)\s*/, '').trim()

    // 极短查询（1~2 个字）：直接从偏好标签里随机抽，不然会乱匹配
    const cjkCount = (q.match(/[\u4e00-\u9fa5]/g) || []).length
    if (preferTag && cjkCount <= 2) {
      const pool = lines.filter(l => l.includes('#' + preferTag))
      if (pool.length) {
        const picked = []
        const copy = [...pool]
        for (let i = 0; i < Math.min(limit, copy.length); i++) {
          const j = Math.floor(Math.random() * copy.length)
          picked.push(copy.splice(j, 1)[0])
        }
        return picked.map(strip)
      }
    }

    // 停用词：这些两字组合太常见，会把无关条目全捞进来
    const STOP = new Set(['什么','是不','不是','是什','么是','怎么','为什','什么是',
      '哪个','哪些','可以','我们','你们','他们','就是','一个','这个','那个',
      '知道','告诉','一下','还是','没有','真的','这样','那样','觉得','东西',
      '时候','现在','应该','能够','不会','不能','好像','不是','有人','什么吗'])
    // 两字滑窗 + 英文词
    const terms = new Set()
    for (const run of (q.match(/[\u4e00-\u9fa5]+/g) || [])) {
      for (let i = 0; i < run.length - 1; i++) terms.add(run.slice(i, i + 2))
    }
    for (const w of (q.match(/[A-Za-z]{3,}/g) || [])) terms.add(w.toLowerCase())

    const scored = lines.map(l => {
      const low = l.toLowerCase()
      let s = 0
      for (const t of terms) { if (STOP.has(t)) continue; if (low.includes(t)) s += 1 }
      if (preferTag && l.includes('#' + preferTag)) s += 2      // 语气匹配权重更高
      return { l, s, r: Math.random() }                          // 同分随机，避免每次同一句
    }).filter(x => x.s > 0)
      .sort((a, b) => b.s - a.s || a.r - b.r)
      .slice(0, Math.max(limit, limit * 2))                      // 多留几倍再随机
      .sort((a, b) => a.r - b.r)
      .slice(0, limit)

    return scored.map(x => strip(x.l))
  }
}
