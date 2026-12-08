// 回复语气判定：纯正则，无 IO/模型/状态。语音和 poke 共用。
export function detectEmotion(replyText, ctxText) {
  const mine = String(replyText || '')
  const ctx = String(ctxText || '')

  const heavy = /去世|死了|走了|生病|病了|住院|医院|手术|癌|化疗|抑郁|崩溃|自杀|分手|离婚|吵架|冷战|绝交|失业|被开|退学|挂科|考砸|全完|完了|失败|完蛋|撑不住|难受|好累|想哭|哭了|对不起|遗憾|后悔|来不及|葬礼|告别|最后一次|再也|身体不好|情况不太好|不太好|不舒服|离开了/
  if (heavy.test(ctx) || heavy.test(mine)) return 'sad'
  if (/别难过|我陪你|会好起来的|别急|慢慢来|我在/.test(mine) && heavy.test(ctx)) return 'sad'
  if (heavy.test(ctx)) return 'sad'
  if (/难过|想哭|呜呜|舍不得|寂寞|孤单|失落|有点疼|好疼|害怕|委屈|对不起/.test(mine)) return 'sad'
  if (/哼|生气了|不理你|太过分|气死/.test(mine)) return 'angry'
  if (/害羞|脸红|唔…|讨厌|别看我|不好意思|羞/.test(mine)) return 'shy'
  if (/欸嘿|太好了|好耶|最喜欢|好棒|嘻嘻|嘿嘿|！！/.test(mine)) return /！！|[!]{2}/.test(mine) ? 'excited' : 'happy'
  if (/困|累了|好累|想睡|撑不住/.test(mine)) return 'tired'
  if (/哈哈|笑死|好耶|太好了|棒/.test(ctx)) return 'happy'
  return 'neutral'
}
