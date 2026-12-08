// Routing a chat to tools is not authority to execute a drawing.
const ACTION = /(看看|看一下|看下|瞧瞧|读一下|读读|读|打开|列一下|列出来|查一下|检查|整理|写一篇|写点|写个|写一|写首|写封|写进|写在|写|保存|新建|建个|删掉|删了|生成(?!\s*(?:一?[张幅个]\s*)?(?:图片|图像|图))|算一下|算算|计算|跑一下|跑个|用代码|用\s*python)/i
const OBJECT = /(空间|文件夹|目录|文件|信|日记|创作|作品|文|诗|代码|脚本|图|画|肖像|线稿|像素|python|工具)/i
const DRAW_CUE = /画(?:一?[张幅个只份]|一下|出来|图|成线条|\s*\d)|(?:帮我|给我|替我|请(?:你)?)画|绘制|(?:生成|出)\s*(?:一?[张幅个]\s*)?(?:图片|图像|图)|(?:创作|做)一[张幅][^。；]{0,24}(?:画|图)|描(?:一下|成线稿|个轮廓|轮廓|线)|勾(?:个)?轮廓/u

export const hasDrawingCue = text => DRAW_CUE.test(String(text ?? ''))

/** Standalone, present-tense request with a subject. Ambiguous chat is not consent. */
export function readOwnerDrawRequest(text) {
  if (typeof text !== 'string' || text.length > 300 || /[\u0000-\u001f\u007f?？「」『』“”‘’"'`<>]|\[CQ:/iu.test(text)) return null
  const original = text.trim().replace(/[。！!]+$/u, '').trim()
  if (!original || /[。！!；;]|如果|假如|要是|下次|以后|改天|将来|要不要|要不|能不能|可不可以|会不会|怎么画|教我|学画|画过|咋样|怎么样|好不好|行不行|如何|算了|[吗么呢嘛]$/u.test(original) ||
      /(?:别|不要|不用|不必|先不|禁止|取消|停止)\s*(?:(?:再|先|现在|帮我|给我)\s*){0,3}(?:动手|画|绘制|描|勾|生成)|(?:不是|没(?:有)?)(?:真的)?(?:让|要|请)你?画|不画了/u.test(original)) return null
  const addressed = original.replace(/^(?:亚托莉|阿托莉|托莉|小托)\s*[，,：:]?\s*/u, '')
  const prefix = /^(?:(?:请(?:你)?|麻烦(?:你)?|帮我|给我|替我|你去|(?:你)?现在|用\s*(?:python|代码))\s*){1,5}/iu.exec(addressed)?.[0] ?? ''
  // “你先画…” is a directive; this only normalizes the lead-in, not the subject or the consent checks.
  const request = addressed.slice(prefix.length).replace(/^(?:你\s*)?(?:先\s*)?(?=(?:画|绘制|描|勾|把))/u, '')
  const sketch = /^(?:描一下|描个轮廓|描轮廓|勾个轮廓|勾轮廓|描线)\s*(.+)$/u.exec(request) ??
    /^把\s*(.+?)(?:描成线稿|描一下轮廓|勾个轮廓|画成线条)$/u.exec(request)
  const draw = /^(?:画(?:\s*一?[张幅个只份]|一下|出来?)|绘制\s*一?[张幅个]|(?:生成|出)\s*(?:一?[张幅个]\s*)?(?:图片|图像|图)\s*[：:])\s*(.+)$/u.exec(request) ??
    (prefix ? /^(?:画|绘制)\s*(.+)$/u.exec(request) : /^画\s*((?:数字\s*)?\d{1,12}|你(?:自己|在.+)?|亚托莉)$/u.exec(request))
  const subject = (sketch?.[1] ?? draw?.[1] ?? '').trim()
  if (!/[\p{L}\p{N}]/u.test(subject) || /^(?:一?[张幅个只份]\s*)?(?:(?:图|图片|图像|画|画画|面|风|展|家|画像|肖像|一下|出来|随便|试试|什么)(?:而已|一下)?)?[吧呀啊]*$/u.test(subject) ||
      (!sketch && /^(?:这|那)(?:[个张幅](?:图|图片|画)?|样)[吧呀啊]*$/u.test(subject))) return null
  const selfPortrait = !sketch && /^(?:自画像|你自己|你(?:本人|在|穿|坐|站|戴|拿|的(?:自画像|画像|肖像|样子))|亚托莉(?:的(?:自画像|画像|肖像|样子)|在|穿|坐|站)|你[吧呀啊]*$|亚托莉[吧呀啊]*$)/u.test(subject)
  return Object.freeze({ kind: sketch ? 'sketch' : 'draw', subject, selfPortrait })
}

/** True only for a plausible owner tool request, not general conversation. */
export function wantsOwnerToolRequest(text) {
  const t = String(text || '').trim()
  if (!t || t.length > 300) return false
  return !!readOwnerDrawRequest(t) || (ACTION.test(t) && OBJECT.test(t))
}
