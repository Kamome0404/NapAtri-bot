// 情绪标签表（离散、固定、小集合）
//
// 为什么是标签不是分数：
//   分数会让人忍不住去“调参”。一旦有了 0.73，就会有人问“那 0.8 该多黏”，
//   然后她的情绪就变成客服满意度。标签只回答“她现在更接近哪一种”，
//   剩下那点细的、说不清的部分，交给 current_mood 那一句自然语言。
//
// 核心 12 个来自《70-情绪插件开发规范》§3.2；扩展 8 个只补人类基本情绪里
// 明显缺的（害怕）和她这种人会把话说出口的那几种，不碰关系词
// （爱/依赖/占有/忠诚/服从 一律不收，那些不是情绪，是关系筹码）。

export const SCHEMA = 'atri-emotion-v1'

/** 规范 §3.2 的固定集合，始终允许 */
export const CORE_LABELS = Object.freeze([
  '开心', '平静', '疲惫', '低落', '烦躁', '委屈',
  '心疼', '安心', '害羞', '生气', '惊讶', '无所谓',
])

/** 扩展：人类基本情绪里缺的那一块 + 她真的会有的几种。不含任何关系词 */
export const EXTENDED_LABELS = Object.freeze([
  '期待', '雀跃', '释然', '感动', '愧疚', '羡慕', '怅然', '害怕',
])

export const ALL_LABELS = Object.freeze([...CORE_LABELS, ...EXTENDED_LABELS])

/**
 * 标签的“方向”。只用于给人看清楚她这会儿整体偏哪边（CLI 显示 / 调试），
 * 不参与任何计算，也不是强度。
 */
export const LABEL_FAMILY = Object.freeze({
  开心: '亮', 雀跃: '亮', 期待: '亮',
  平静: '稳', 安心: '稳', 释然: '稳', 无所谓: '稳',
  心疼: '暖', 害羞: '暖', 感动: '暖',
  疲惫: '沉', 低落: '沉', 委屈: '沉', 怅然: '沉',
  烦躁: '紧', 生气: '紧', 害怕: '紧', 愧疚: '紧',
  惊讶: '动', 羡慕: '动',
})

/**
 * 同义词归一。只在“模型输出解析”里用（模型很爱把开心写成高兴），
 * 插件本体保持严格：只认 allowlist 里的原字，免得两个入口两套标准。
 */
export const LABEL_ALIASES = Object.freeze({
  高兴: '开心', 快乐: '开心', 愉快: '开心', 兴奋: '雀跃', 激动: '雀跃',
  放松: '平静', 淡然: '平静', 平稳: '平静', 无聊: '无所谓', 随意: '无所谓',
  累: '疲惫', 疲倦: '疲惫', 困: '疲惫',
  难过: '低落', 伤心: '低落', 沮丧: '低落', 失落: '低落', 发闷: '低落',
  烦: '烦躁', 焦躁: '烦躁', 不耐烦: '烦躁',
  担心: '害怕', 紧张: '害怕', 不安: '害怕', 忐忑: '害怕', 慌: '害怕',
  内疚: '愧疚', 自责: '愧疚', 不好意思: '害羞', 害臊: '害羞', 脸红: '害羞',
  温暖: '感动', 触动: '感动', 动容: '感动',
  踏实: '安心', 放心: '安心',
  吃惊: '惊讶', 意外: '惊讶', 诧异: '惊讶',
  失落感: '怅然', 空落: '怅然', 惆怅: '怅然',
  嫉妒: '羡慕', 眼馋: '羡慕',
  委屈感: '委屈',
})

/** 当前允许的标签集合（扩展关掉时只剩规范那 12 个） */
export function allowedLabelSet (allowExtended = true) {
  return new Set(allowExtended ? ALL_LABELS : CORE_LABELS)
}

/** 把模型写的标签擦干净并统一到规范写法；不认识就原样返回（由上层决定丢不丢） */
export function normalizeLabel (raw) {
  if (typeof raw !== 'string') return ''
  const s = raw
    .replace(/[「」『』【】\[\]（）()]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .trim()
  if (!s) return ''
  return LABEL_ALIASES[s] || s
}

export function familyOf (label) {
  return LABEL_FAMILY[label] || '其它'
}

/** 给提示词用的标签清单（一行，别太长） */
export function labelHint (allowExtended = true) {
  return (allowExtended ? ALL_LABELS : CORE_LABELS).join(' / ')
}
