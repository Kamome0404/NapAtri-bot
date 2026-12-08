// 她的状态接线：MOOD 实例、否决权、系统判分提示。底层仍是 lib/mood.mjs。
import { Mood } from './mood.mjs'

export function createMoodRuntime({ file, log = () => {}, globalObj = globalThis, now = Date.now } = {}) {
  const MOOD = new Mood({ file, log })

  function veto(uid, replyText) {
    try {
      if (!/(不算|不认|我当它是|我听着像|不是那个意思|我不难过|我没生气|我不介意|没往心里去)/.test(String(replyText || ''))) return false
      const st = MOOD.s
      const last = [...(st.events || [])].reverse().find(e => e.d < 0)
      if (!last) return false
      st.mood = Math.max(0, Math.min(100, st.mood - last.d * 0.6))
      const k = String(uid || '')
      if (st.trust[k] !== undefined) st.trust[k] = Math.max(0, Math.min(100, st.trust[k] - last.d))
      st.events.push({ t: now(), kind: 'veto', uid: k, d: 0, text: '她拒绝接受这次扣分' })
      MOOD.save()
      log('[状态] 她拒绝了这次扣分：' + String(last.kind))
      return true
    } catch { return false }
  }

  function pendingBlock(uid) {
    try {
      const p = globalObj.__pendingMood
      if (!p || String(p.uid) !== String(uid || '')) return ''
      if (now() - p.at > 120000) return ''
      const word = { insult: '骂人', cold: '批评', gentle: '亲昵/玩笑', praise: '夸她', angry: '在生气', neutral: '普通' }[p.kind] || p.kind
      if (!['insult', 'cold', 'angry'].includes(p.kind)) return ''
      return `## 系统刚把这句话判成「${word}」\n我觉得这话是在闹着玩或夸我时，可以在回复里写「这句我不算」，那样不会记我身上。\n如果我确实觉得受伤，就照常回，不用提这件事。`
    } catch { return '' }
  }

  return { MOOD, veto, pendingBlock }
}
