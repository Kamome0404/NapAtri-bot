// 日记「来源」分类（2026-11-02 鲸鲸三号 · 第 5 步补：历史数据也隔离）
//
// 背景（外部审阅指出的真问题）：
//   第 5 步上线时，只给**新写入**的日记打了 source；
//   历史上 117 条 thought/thread/diary/self 没有 source，
//   而 timeline / preferences 把「没有 source」一律当成 log → 这些想象仍然进年表、进偏好挖掘。
//
// 修法：
//   1) 回退判定不再一律按 log，而是**按 kind 回退**（这张表）；
//   2) 另提供一次性的元数据补标脚本（tools\backfill_source.mjs），把 source 写进旧行。
//      —— 只改日志元数据，不动她的作品正文。
//
// 2026-11-03 鲸三（采纳 Claude 31 §三.3）：未知 kind 不再按 log。
//   原来的理由（宁漏勿错）成立，但代价是"新增 kind 会被静默当成事实"。
//   现在：不认识 → 'unknown'，不进年表、不进偏好；要算事实必须在 KIND_SOURCE 里登记。

export const KIND_SOURCE = {
  // 真的发生过
  space: 'log',       // 她在空间里干了什么
  saw: 'log',         // 真的看了视频
  look: 'log',        // 真的看过图
  // 别人真说过
  msg: 'user_said',
  said: 'user_said',
  // 她自己想的 / 编的
  thought: 'her_imagination',
  thread: 'her_imagination',
  diary: 'her_imagination',
  self: 'her_imagination',
}

export const SOURCES = ['log', 'user_said', 'her_imagination', 'unknown']

/** 一条日记的来源：有 source 用 source；没有就按 kind 回退；都不认识按 log */
export function sourceOf(row) {
  const s = String((row && row.source) || '')
  if (SOURCES.includes(s)) return s
  const k = String((row && row.kind) || '')
  return KIND_SOURCE[k] || 'unknown'
}

/** 能不能当"事实"用（进年表 / 进偏好挖掘） */
export function isFactual(row) {
  if (row && row.eval === true) return false        // 2026-11-03：实验数据不进事实（Claude 41 §2.5）
  const s = sourceOf(row)
  return s === 'log' || s === 'user_said'
}

/** 一条记录该补的 source（补标脚本用；已有合法 source 就返回原值） */
export function sourceToBackfill(row) {
  const s = String((row && row.source) || '')
  if (SOURCES.includes(s)) return s
  return sourceOf(row)
}
