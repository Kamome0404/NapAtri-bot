// 「回话节奏」计算（2026-11-02 鲸鲸三号）
//
// 背景：主人反馈"她回得太快，会被误判成机器人"。
// 查出来真正的元凶是 trafficFactor()：消息密集时（60 秒 ≥6 条）系数直接给 0.25，
// 于是「打字时间 1.8 秒 + 想一会儿 3 秒」被乘成 1.2 秒 —— 秒回，像脚本。
//
// 这个模块只做纯计算，方便单元测试；主程序负责 await sleep()。
// 原则：**拥挤时可以快，但不能快到不像人**。
//   1) 系数有下限（trafficFloor 默认 0.6）；
//   2) 「想一会儿」的停顿比打字时间更抗压缩（extraFloor 默认 0.75）；
//   3) 总等待有硬下限（hardFloorMs 默认 1100ms）；
//   4) 多条之间的间隔也有硬下限（segGapFloorMs 默认 350ms）。

/** 消息密度 → 加速系数（0.55~1）。数字越小越快。 */
export function trafficFactorOf(count) {
  const n = Number(count) || 0
  if (n >= 6) return 0.55
  if (n >= 3) return 0.8
  return 1
}

/**
 * 一条消息要等多久。
 * @param {{len?:number, cfg?:object, f?:number, rnd?:()=>number}} o
 * @returns {{waitMs:number, baseMs:number, extraMs:number, factor:number, skipped:boolean}}
 */
export function computeHumanDelay(o = {}) {
  const H = (o.cfg && o.cfg.human) || {}
  const rnd = typeof o.rnd === 'function' ? o.rnd : Math.random
  if (H.enabled === false) return { waitMs: 0, baseMs: 0, extraMs: 0, factor: 1, skipped: true }

  const len = Math.max(0, Number(o.len) || 0)
  const msPerChar = H.msPerChar ?? 180
  const min = H.minDelayMs ?? 900
  const max = H.maxDelayMs ?? 6000

  // 打字时间：按字数，抖动 ±30%
  const base = Math.min(max, Math.max(min, len * msPerChar)) * (0.7 + rnd() * 0.6)

  // 想一会儿：人不会"想好了立刻发"
  const extraMin = H.extraMinMs ?? 2000
  const extraMax = H.extraMaxMs ?? 4000
  const extra = extraMin + rnd() * Math.max(0, extraMax - extraMin)

  // 拥挤系数：字数和停顿分别按不同下限压缩
  const f = Number.isFinite(o.f) ? o.f : 1
  const baseF = Math.max(H.trafficFloor ?? 0.6, Math.min(1, f))
  const extraF = Math.max(H.extraFloor ?? 0.75, Math.min(1, f))
  const factor = Math.min(baseF, extraF)

  const waitMs = Math.round(base * baseF + extra * extraF)
  const floor = H.hardFloorMs ?? 1100

  return {
    waitMs: Math.max(floor, waitMs),
    baseMs: Math.round(base),
    extraMs: Math.round(extra),
    factor,
    skipped: false,
  }
}

/** 多条消息之间的间隔（她有话说时会连发 2~3 条）。 */
export function computeSegGap(o = {}) {
  const H = (o.cfg && o.cfg.human) || {}
  const rnd = typeof o.rnd === 'function' ? o.rnd : Math.random
  const f = Number.isFinite(o.f) ? o.f : 1
  const soft = Math.max(0.5, Math.min(1, f))
  const raw = (700 + rnd() * 1600) * soft
  return Math.round(Math.max(H.segGapFloorMs ?? 350, raw))
}
