// 文本闸门：进状态文件之前先把“不能进提示词的东西”拦掉
//
// 三条规矩：
//   1. 一个字段一行。心情里带换行，就能在提示词里伪造出“规则”那一段。
//   2. 长度按字符数算（不是 UTF-16 长度），否则 60 个 emoji 会绕过 120 字上限。
//   3. 零宽字符、双向控制符一律剥掉，免得她的话在别处显示成另一句话。

const C0 = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/
const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g
const SPACE_RUN = /[ \u00A0\u3000]+/g

/** 按“看得见的字符”数长度（emoji 算 1 个） */
export function countChars (value) {
  return Array.from(String(value)).length
}

/**
 * 严格校验一个要写进状态的一句话。
 * @returns {{ok:true,value:string}|{ok:false,reason:string}}
 */
export function cleanText (raw, { name = 'text', max = 120 } = {}) {
  if (typeof raw !== 'string') return { ok: false, reason: `${name}_not_string` }
  const stripped = raw.replace(ZERO_WIDTH, '')
  if (/[\r\n\t]/.test(stripped)) return { ok: false, reason: `${name}_multiline` }
  if (C0.test(stripped)) return { ok: false, reason: `${name}_control_char` }
  const value = stripped.replace(SPACE_RUN, ' ').trim()
  if (!value) return { ok: false, reason: `${name}_empty` }
  if (countChars(value) > max) return { ok: false, reason: `${name}_too_long` }
  return { ok: true, value }
}

/**
 * 宽松清洗：给“模型输出解析”用，不因为超长就整条丢掉。
 * 换行压成空格、零宽剥掉、按字符截断。
 */
export function clampText (raw, max) {
  if (typeof raw !== 'string') return ''
  const flat = raw.replace(ZERO_WIDTH, '').replace(/[\s\u3000]+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > max ? chars.slice(0, max).join('') : flat
}

/** scope → 文件名（只留安全字符，杜绝 ../ 这种东西） */
export function safeFileName (scope) {
  return String(scope || '').replace(/[^A-Za-z0-9_-]/g, '_')
}
