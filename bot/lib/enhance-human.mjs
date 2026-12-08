// 人类化调侃：气氛合适时，给回复追加一句俏皮话。可被开关/概率/COST 挡住。
export function createEnhanceHuman({
  cfg = {}, log = () => {}, model, metaphorRe, metaphorDomain, seriousRe,
  isCostLocked = () => false, getSeriousAt = () => 0, now = Date.now,
  bufLinesFor = () => '', bufLines = () => '', kbForConversation = () => ({ search: () => [] }),
  deMetaphor, recentSaid = [], random = Math.random,
} = {}) {
  async function enhanceHuman(reply, target) {
    try {
      const G = cfg.reply || {}
      if (G.humanTease === false) return reply
      const r = String(reply || '').trim()
      if (!r) return reply
      if (r.split('||').length >= 3) return reply
      if (target?._longTask) return reply
      const his = String(target?.text || '')
      if (!his || his.length > 60) return reply
      if (metaphorRe.test(r) || metaphorDomain.test(r)) {
        log('[人味] 原句已经有比喻，不追加')
        return reply
      }
      if (seriousRe.test(his)) return reply
      if (/(生气|滚|闭嘴|烦不烦|有病|失望|分手|别烦我|不想理)/.test(his)) return reply
      if (/晚安|睡了|拜拜|再见|下次聊|先走了/.test(his)) return reply
      if (G.humanTeaseVibe !== false) {
        let ctx3 = ''
        try { ctx3 = bufLinesFor(target, 3) } catch {}
        let vibe = 'NO'
        try {
          const v = await model([
            { role: 'system', content: '你是气氛判断器，只输出 YES 或 NO。' },
            { role: 'user', content: `最近几句：\n${ctx3 || '（无）'}\n\n他现在说：「${his}」\n\n现在这个气氛适合接一句玩笑/调侃吗？（他在难受、在办正事、在生气、在道别 → NO）\n只输出 YES 或 NO。` },
          ], 0.1, 8)
          vibe = /^yes/i.test(String(v || '').trim()) ? 'YES' : 'NO'
        } catch {}
        if (vibe !== 'YES') { log('[人味] 气氛不合适，不接梗'); return reply }
        if (isCostLocked()) { log('[人味] 她还欠着账，不接梗'); return reply }
        if (now() - (getSeriousAt() || 0) < 10 * 60000) { log('[人味] 刚才他在难受，不接梗'); return reply }
      }
      const rate = G.humanTeaseRate ?? 0.35
      if (random() > rate) return reply

      let samples = []
      try { samples = kbForConversation(target).search('调侃', 2, 'humanstyle') } catch {}
      const sampleText = samples.length
        ? '真实聊天里人类是这么玩的（照结构，不要照抄）：\n' + samples.map(x => '- ' + String(x).slice(0, 60)).join('\n')
        : ''

      let ctxApp = ''
      try { ctxApp = bufLines(String(target.gid || target.uid || ''), 3) } catch {}
      const prompt = `最近几句（带说话人）：
${ctxApp || '（无）'}

他刚说：「${his}」
我本来要回：「${r}」

我闲聊时有兴致会顺口逗一句：
- **不许替他说出他的心思**：不许出现「你不就是…」「这不就是等着…嘛」「原来你是…」「你这是…」「说明你…」这类解读他动机的句子
- **不许当旁白**：不评论"你们俩"，只说我自己的反应，或问一句具体的
- 我从自己的角度说，不站在旁边解释局面
- 只能贴着**他刚说的这件事**玩，不许引入别的东西
- **不许职场腔**：老板、领导、加班、绩效、KPI、汇报、对接、项目、方案、复盘、客户、流程、闭环、赋能、懂事、配合、建议您、已收到 全部禁止
- **不许比喻**（像/好像/一样）
- 不许自己现起跟话题无关的名字

${sampleText}

请**追加一句**这样的话（不要改原句，只追加）：
- **禁止比喻、禁止拟人抒情、禁止"像/仿佛/好像"这类句子**（这是最容易显得假的）
- **禁止复述/呼应我上一句说过的话**——必须是一条新信息
- 12~20 字，一句
- 不解释笑点，不加括号
- 不荤、不擦边、不损对方家人
- 想不出具体的 → 只输出 SKIP（宁可不说）

只输出那句，或输出 SKIP`

      const out = await model([
        { role: 'system', content: '我是亚托莉，正在闲聊。只输出一句追加的话，或输出 SKIP。' },
        { role: 'user', content: prompt },
      ], 0.95, 80)
      const line = String(out || '').trim().replace(/^["「]|["」]$/g, '').split('\n')[0].slice(0, 60)
      if (!line || /^SKIP$/i.test(line) || line.length < 5) return reply
      if (/(你不就是|这不就是|原来你是|你这是|说明你|你其实|你压根就是|你就是想)/.test(line)) {
        log(`[人味] 这句在解读他的心思，丢掉：${line.slice(0, 24)}`)
        return reply
      }
      if (metaphorRe.test(line) || metaphorDomain.test(line)) {
        log(`[俏皮] 又是比喻/引申，丢掉：${line.slice(0, 20)}`)
        return reply
      }
      const WORK_RE = /(老板|领导|老板大气|老板说得对|加班|绩效|KPI|汇报|对接|排期|项目|方案|复盘|客户|需求|业务|流程|闭环|赋能|落地|抓手|对齐|懂事|配合|辛苦你了|建议您|已收到|明白您的意思|打工|上班摸鱼|打工人)/
      if (WORK_RE.test(line)) {
        log(`[俏皮] 职场腔，丢掉：${line.slice(0, 20)}`)
        return reply
      }
      const grams = t2 => { const g = new Set(); for (let i = 0; i < t2.length - 1; i++) g.add(t2.slice(i, i + 2)); return g }
      const sim = (x, y) => {
        const ga = grams(x), gb = grams(y)
        if (!gb.size) return 0
        let hit = 0
        for (const g of gb) if (ga.has(g)) hit++
        return hit / gb.size
      }
      if (sim(r, line) > 0.35) {
        log(`[人味] 跟原句重复太多（${sim(r, line).toFixed(2)}），丢掉：${line.slice(0, 20)}`)
        return reply
      }
      const nearDup = recentSaid.find(x => sim(x, line) > 0.5)
      if (nearDup) {
        log(`[人味] 跟她之前说过的太像，丢掉：${line.slice(0, 16)} ≈ ${nearDup.slice(0, 16)}`)
        return reply
      }
      const cleanLine = await deMetaphor(line, target)
      if (cleanLine !== line && (metaphorRe.test(cleanLine) || metaphorDomain.test(cleanLine))) return reply
      log(`[人味] 追加：${cleanLine.slice(0, 30)}`)
      return r + '||' + cleanLine
    } catch (e) {
      log('[人味] 追加失败：', String(e.message).slice(0, 40))
      return reply
    }
  }

  return { enhanceHuman }
}
