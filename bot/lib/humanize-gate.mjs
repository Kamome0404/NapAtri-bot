// 人味改写闸门：去比喻、短回复在对方认真时重写一次。
// 不碰 enhanceHuman 的调侃追加。
export function createHumanizeGate({ cfg = {}, log = () => {}, model, metaphorRe, metaphorDomain, seriousRe, casualRe } = {}) {
  async function deMetaphor(text, target) {
    try {
      if (cfg.reply?.noMetaphor === false) return text
      const t = String(text || '').trim()
      if (!t) return text
      if (!metaphorRe.test(t) && !metaphorDomain.test(t)) return text
      const his = String(target?.text || '').slice(0, 80)
      const out = await model([
        { role: 'system', content: '你是改写器。把句子改成"直接说意思"的人话，去掉一切比喻和引申。' },
        {
          role: 'user',
          content: `他刚说：${his || '（无）'}
她本来要说：「${t}」

这句话打了比方（像/好像/一样）或者用了"交作业/复印件/欠条"这类引申。
请改写成**直接说意思**的一句：
- 不许出现 像/好似/仿佛/一样/好比 这类词
- 不许用 作业/考试/复印件/欠条/利息 这类引申
- 保留她的语气（有点孩子气），长度控制在 20 字左右
- 意思要一样，只换说法
只输出改写后的那一句。`,
        },
      ], 0.6, 120)
      const fix = String(out || '').trim().replace(/^["「]|["」]$/g, '').split('\n')[0].slice(0, 60)
      if (!fix || fix.length < 3) return text
      if (metaphorRe.test(fix) || metaphorDomain.test(fix)) {
        log(`[去比喻] 改写后还是比喻，保留原句：${fix.slice(0, 20)}`)
        return text
      }
      log(`[去比喻] 「${t.slice(0, 22)}」→「${fix.slice(0, 22)}」`)
      return fix
    } catch (e) {
      log('[去比喻] 失败：', String(e.message).slice(0, 30))
      return text
    }
  }

  async function humanizeFix(reply, target, ctxLine) {
    try {
      const G = cfg.reply || {}
      if (G.humanizeGate === false) return reply
      const r = String(reply || '').trim()
      if (!r) return reply
      const bare = r.replace(/[\s，。！？~～…|]+/g, '')
      const isDismissive = bare.length <= 3 || /^(哦|喔|噢|嗯|恩|啊|呃|额|哦哦|嗯嗯|行|好吧|是么|是吗|？|\?|？？|…)$/.test(bare)
      if (!isDismissive) return reply
      const his = String(target?.text || '')
      const serious = seriousRe.test(his)
      const casual = casualRe.test(his)
      if (!serious || casual) return reply

      const sys = '我是亚托莉。对方在认真跟我讲一件难事、烦心事或求助，我要接住他那句话，不敷衍。'
      const prompt = `对方刚说：「${his.slice(0, 120)}」
${ctxLine ? '上文：' + String(ctxLine).slice(0, 200) + '\n' : ''}我本来只回了「${r}」，这句放在这种话后面太凉了。

重说一句，要求：
- **不要套话**：「我知道」「这确实」「别难过」「我陪你」「你会好起来的」「抱抱你」「想开点」一律不许出现
- **不要总结他的情绪**（"听起来你很难受"这种），他会觉得你在念稿
- 宁可短：4~24 字，一句就够。「嗯，然后呢」「那你现在呢」这种短而真的回应也完全可以
- 说一个**具体**的东西：问一句具体的、或说说自己的反应，别泛泛地安慰
- 是我平时的口气，但这时候我不闹、不贫
只输出这一句。`

      const out = await model([
        { role: 'system', content: sys },
        { role: 'user', content: prompt },
      ], 0.85, 90)
      const fix = String(out || '').trim().replace(/^["「]|["」]$/g, '').slice(0, 90)
      if (fix && fix.length >= 4 && fix !== r) {
        log(`[人类化] 「${r}」→「${fix.slice(0, 30)}」（他在认真说事，不能敷衍）`)
        return fix
      }
      return reply
    } catch (e) {
      log('[人类化] 改写失败：', String(e.message).slice(0, 40))
      return reply
    }
  }

  return { deMetaphor, humanizeFix }
}
