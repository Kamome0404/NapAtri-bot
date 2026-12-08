// 表情包目录：文件索引、标签挑选、<sticker:...> 解析。不下载、不保存、不发送。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stickerTags } from './sticker-tags.mjs'

const EMO_BAD = ['动画表情', '图片', '表情', '其他']

export function createStickerCatalog({ cfg = {}, here, log = () => {}, random = Math.random } = {}) {
  if (!here) throw new Error('sticker-catalog: here required')
  let idxCache = { at: 0, dir: '', list: [] }
  const lastPickByEmo = new Map()

  function baseDir() {
    return cfg.stickers?.activeDir || join(here, 'stickers')
  }

  // 分组和“按标签匹配”都放在 .groups.json 里，改完立即生效，不用重启机器人。
  function groupState() {
    try {
      const raw = JSON.parse(readFileSync(join(baseDir(), '.groups.json'), 'utf8'))
      return raw && typeof raw === 'object' ? raw : {}
    } catch { return {} }
  }

  function activeGroup() {
    const name = String(groupState().active || '默认').replace(/[\\/]/g, '').trim()
    return !name || name === '默认' ? '默认' : name
  }

  function tagMatch() {
    return groupState().tagMatch !== false
  }

  function stickerDir() {
    const base = baseDir()
    const group = activeGroup()
    return group === '默认' ? base : join(base, group)
  }

  function stickerFiles() {
    try {
      return readdirSync(stickerDir(), { withFileTypes: true })
        .filter(d => d.isFile() && !d.name.startsWith('.') && d.name !== 'manifest.json' && d.name !== 'meta.json')
        .map(d => d.name)
    } catch { return [] }
  }

  function stickerIndex() {
    const dir = stickerDir()
    if (Date.now() - idxCache.at < 30000 && idxCache.dir === dir && idxCache.list.length) return idxCache.list
    const list = []
    try {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (!d.isFile() || d.name.startsWith('.') || d.name === 'manifest.json' || d.name === 'meta.json') continue
        const tags = stickerTags(d.name)
        if (!tags.length) continue
        list.push({ file: d.name, name: d.name.replace(/\.[^.]+$/, ''), tags, path: join(dir, d.name) })
      }
    } catch {}
    idxCache = { at: Date.now(), dir, list }
    return list
  }

  function splitSticker(reply) {
    const raw = String(reply)
    const re = /<sticker[:：]?([^>]+)>/gi
    const matches = [...raw.matchAll(re)]
    if (!matches.length) return { text: raw, sticker: '', before: false, extra: 0 }
    const first = matches[0]
    const sticker = String(first[1]).trim()
    const before = raw.slice(0, first.index).trim().length === 0
    const text = raw.replace(re, '').replace(/[ \t]{2,}/g, ' ').trim()
    return { text, sticker, before, extra: Math.max(0, matches.length - 1) }
  }

  function pickStickerByTone(toneIn) {
    const tone = toneIn || 'joking'
    const want = {
      insult: ['无语', '生气', '嘲讽', '挑衅', '无奈', '失望', '认输', '苛责', '正经'],
      sarcastic: ['嘲讽', '挑衅', '无奈', '无语', '认输', '鬼点子'],
      joking: ['开心', '大笑', '嘲笑', '撒娇', '放松', '愉快', '鬼点子', '震惊', '有想法', '嗷呜'],
      sincere: ['害羞', '抱歉', '担忧', '撒娇', '有你真好', '浪漫', '正经', '严肃', '认可', '激励', '新的知识']
    }[tone] || []
    const idx = stickerIndex()
    let pool = tagMatch() ? idx.filter(x => x.tags.some(t => want.includes(t))) : idx
    if (tagMatch() && !pool.length) pool = idx
    const recent = lastPickByEmo.get('__tone__') || []
    let pick = pool.filter(x => !recent.includes(x.file))
    if (pick.length < 2) pick = pool
    if (!pick.length) return ''
    const hit = pick[Math.floor(random() * pick.length)]
    lastPickByEmo.set('__tone__', [...recent, hit.file].slice(-3))
    log(`[表情包] ${tagMatch() ? tone : '随机'} 从 ${pool.length} 张里挑了 ${hit.name}（${hit.tags.join('/')}）`)
    return hit.path
  }

  function emotionOf(file) {
    const base = String(file).replace(/\.[^.]+$/, '').replace(/\s*\(\d+\)$/, '')
    const m = base.match(/^([\u4e00-\u9fa5]{2,4})\d*$/)
    if (m && !EMO_BAD.includes(m[1])) return m[1]
    return ''
  }

  function stickerCatalog() {
    return stickerIndex().slice(0, 60).map(x =>
      x.tags.length > 1 ? `${x.name}[${x.tags.join('/')}]` : `${x.name}[${x.tags[0]}]`)
  }

  function listStickers() {
    return stickerIndex().map(x => x.name).slice(0, 40)
  }

  function pickStickerAuto(name) {
    const raw = String(name || '').trim()
    if (!raw) return ''
    const idx = stickerIndex()
    if (!idx.length) return ''
    const wantTags = stickerTags(raw + '.png')
    const first = wantTags[0] || raw
    let pool
    if (tagMatch()) {
      pool = idx.filter(x => x.name === raw)
      if (!pool.length) pool = idx.filter(x => x.tags.includes(first))
      if (!pool.length) pool = idx.filter(x => x.tags.some(t => raw.includes(t)))
    } else {
      pool = idx
    }
    if (!pool.length) return ''
    const recent = lastPickByEmo.get(first) || []
    let pick = tagMatch() ? pool.filter(x => !recent.includes(x.file)) : pool
    if (tagMatch() && pick.length < 2) pick = pool
    if (!pick.length) return ''
    const hit = pick[Math.floor(random() * pick.length)]
    lastPickByEmo.set(first, [...recent, hit.file].slice(-5))
    log(`[表情包] ${tagMatch() ? first + ' 组' : '随机'} ${pool.length} 张里挑了 ${hit.name}`)
    return hit.path
  }

  function wantsStickerExplicitly(text) {
    const t = String(text || '').trim()
    if (!t) return false
    return /(?:发|来|整|给|贴|甩|送).{0,8}(?:张|个)?(?:表情包|表情|图)|(?:表情包|表情).{0,4}(?:发|来|整|给|贴)|斗图/.test(t)
  }

  function findSticker(name, { exact = false } = {}) {
    const raw = String(name || '').trim()
    if (!raw) return ''
    const idx = stickerIndex()
    if (!idx.length) return ''
    if (!tagMatch() && !exact) {
      const hit = idx[Math.floor(random() * idx.length)]
      log(`[表情包] 随机 ${idx.length} 张里挑了 ${hit.name}`)
      return hit.path
    }
    const named = idx.find(x => x.name === raw)
    if (named || exact) return named?.path || ''
    const tags = stickerTags(raw + '.png')
    const first = tags[0] || raw
    const hit = idx.find(x => x.tags.includes(first))
      || idx.find(x => x.tags.some(t => raw.includes(t)))
    return hit ? hit.path : ''
  }

  return {
    stickerDir, stickerFiles, stickerIndex, splitSticker, pickStickerByTone, emotionOf,
    stickerCatalog, listStickers, pickStickerAuto, wantsStickerExplicitly, findSticker,
  }
}
