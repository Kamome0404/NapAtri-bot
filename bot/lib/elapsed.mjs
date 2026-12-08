// 「过了多久」的粗粒度换算（2026-11-02 鲸鲸三号 · 第 3 步）
//
// 为什么：把"安静了 87 分钟""他上次说话是 143 分钟前"这种精确数字喂给模型，
// 她会把它念成台词（"你是不是把我晾着了""我等了你两个多小时"）。
// 按 21 篇的建议：时间只当**调度元数据**，措辞只给四档。
//
// 四档（故意不给分钟）：
//   刚刚         < 10 分钟
//   今天早些时候  < 12 小时，且是同一天
//   昨天          < 48 小时，且跨了自然日
//   很久之前      其余
//
// 注意：**决策仍然用精确数字**（什么时候该主动、额度够不够），
//       这里只负责"说给模型听的那句话"。

const MIN = 60 * 1000
const HOUR = 60 * MIN

export const BUCKETS = ['刚刚', '今天早些时候', '昨天', '很久之前']

/**
 * @param {number} ms 距今毫秒（负数按 0 算）
 * @param {number} [nowMs] 便于测试
 * @returns {'刚刚'|'今天早些时候'|'昨天'|'很久之前'}
 */
export function bucketOf(ms, nowMs = Date.now()) {
  const d = Math.max(0, Number(ms) || 0)
  if (d < 10 * MIN) return '刚刚'
  if (d < 12 * HOUR) {
    // 同一天 → 今天早些时候；跨了自然日但不到 12 小时 → 也说"昨天"更自然
    const then = new Date(nowMs - d)
    const now = new Date(nowMs)
    const sameDay = then.getFullYear() === now.getFullYear()
      && then.getMonth() === now.getMonth()
      && then.getDate() === now.getDate()
    if (sameDay) return '今天早些时候'
    return '昨天'
  }
  if (d < 48 * HOUR) return '昨天'
  return '很久之前'
}

/** 给提示词用：一句话描述"上次互动距现在多久"，不带分钟 */
export function sinceText(ms, who = '他', nowMs = Date.now()) {
  const b = bucketOf(ms, nowMs)
  if (b === '刚刚') return `${who}刚刚还在`
  if (b === '今天早些时候') return `${who}今天早些时候来过`
  if (b === '昨天') return `${who}昨天来过`
  return `${who}有阵子没来了`
}
