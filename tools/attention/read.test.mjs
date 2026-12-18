import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, groupId, bot, peer } from './fixtures.mjs'
import { planAttention, attentionMode } from '../../bot/lib/atori-runtime/adaptive-attention.mjs'
import { chooseReplyAngle } from '../../bot/lib/atori-runtime/reply-angle.mjs'
import { createGroupMemory } from '../../bot/lib/portable-service.mjs'
import { byteSize } from '../../bot/lib/atori-runtime/context-view.mjs'

const plan = (...texts) => planAttention({ texts })
const lines = view => view.messages.slice(1, -1).filter(x => x.role === 'user')
  .map(x => JSON.parse(x.content).当轮发言按到达顺序[0])
test('switch, uncertainty, title, negation, speaker and progress affect access independently', () => {
  assert.equal(plan('嗯，我们继续').intent, 'continue')
  assert.equal(plan('换个话题，聊聊之前的书').intent, 'switch')
  assert.equal(plan('上次的曲子怎么样了').intent, 'reopen')
  assert.equal(plan('把封面颜色改成蓝色').intent, 'correct')
  assert.notEqual(plan('要不要把封面颜色改成蓝色？').intent, 'correct')
  for (const speech of ['蓝色的火车真好看', '换个话题，上次的作业', '不要再提上次的事情', '他的新项目终于做完了', '哈哈']) {
    assert.equal(plan(speech).lookup, false, speech)
  }
  const p = plan('「晚风电台」终于做完了')
  assert.equal(p.accepts('「晚风电台」先试做一版'), true)
  assert.equal(p.accepts('「晚风电台」先试做一版', ['「晚风电台」先试做一版']), false)
  assert.equal(p.accepts('「别的电台」那期也提到晚风电台'), false)
  assert.equal(p.accepts('他在做晚风电台'), false)
  assert.equal(p.accepts('晚风吹过的天空'), false)
  assert.equal(plan('她说“不要再提”，我想说回「晚风电台」').blocked, false)
})
test('old explicit quote and correction survive pressure, chronological, complete and unique', () => {
  const prior = ['原计划去春川', '「晚风电台」封面改成深蓝', ...Array.from({ length: 16 }, (_, i) => '餐厅菜单' + i), '下一句']
  const f = fixture('继续「晚风电台」', prior, { replyIds: ['20001'] })
  const view = f.build()
  const selected = lines(view)
  assert.equal(selected.length, 10)
  assert.deepEqual(selected.slice(0, 2), prior.slice(0, 2))
  assert.equal(selected.at(-1), prior.at(-1))
  assert.deepEqual(selected, prior.filter(x => selected.includes(x)))
  assert.equal(JSON.stringify(view.messages).split('原计划去春川').length, 2)
  assert.equal(JSON.parse(view.messages.at(-1).content).本轮引用资料[0].引自.近话第几轮, 1)
  assert.equal(view.refs.length, 20)
  assert.equal(lines(f.build({ attention: null })).length, 19)
  f.live.delete('qq:20001:in')
  const changed = f.build()
  assert.equal(JSON.parse(changed.messages.at(-1).content).本轮引用资料[0].状态, '引用原文暂不可用')
  assert.ok(!lines(changed).includes(prior[0]))
})
test('a large recent pair cannot starve an older match or truncate the current input', () => {
  const f = fixture('「夏日长信」继续。', ['「夏日长信」写好了', '啊'.repeat(2800)])
  const view = f.build({ limits: { inputBytes: 1024, recentBytes: 580, recentTokens: 64 } })
  assert.deepEqual(lines(view), ['「夏日长信」写好了'])
  assert.ok(byteSize(view.messages) <= 1024)
  assert.deepEqual(JSON.parse(view.messages.at(-1).content).当前发言按到达顺序, ['「夏日长信」继续。'])
  assert.deepEqual(lines(f.build({ limits: { recentTokens: 4 } })), [])
  assert.equal(f.build({ limits: { inputBytes: 15 } }), null)
})
test('scope, delivery, speaker and authority checks survive ranking', () => {
  const f = fixture('改成白色', ['封面', '唱片', '试试', '彩排'])
  f.receiptHistory[0].scopeKey = 'unrelated'
  f.receiptHistory[1].delivery = 'unknown'
  f.receiptHistory[2].delivery = 'partial'
  f.receiptHistory[3].refs[0].digest = 'forged'
  const view = f.build()
  assert.deepEqual(lines(view), ['试试'])
  assert.equal(JSON.parse(view.messages[2].content).完整回复未确认, true)
})
test('unasked old detail needs exact model citations, no second chooser call, no stale citation', async () => {
  for (const variant of ['none', 'fabricated', 'recalled', 'both']) {
    const f = fixture('我终于做完了晚风电台')
    const body = '晚风电台我先做片头', ref = f.ref('portable-owner', 'portable-owner:1:e1', 1, body)
    const view = f.build()
    let calls = 0
    const result = await chooseReplyAngle({ view, permit: f.permit, relationship: 'owner', replyTokens: 400,
      eventPage: { probe: true, body, ref, at: f.now - 1000 }, fitsRequest: () => true, complete: async req => {
        calls++
        const sample = JSON.parse(req.messages[1].content)
        assert.equal(sample.事件旧话.原话, body)
        if (variant === 'recalled') f.live.delete(ref.id)
        const evidence = [{ id: sample.当前[0].id, quote: '终于做完' }]
        if (variant !== 'none') evidence.push({ id: sample.事件旧话.id, quote: variant === 'fabricated' ? '拍完了' : '先做片头' })
        return { kind: 'final', text: JSON.stringify({ angle: '片头', evidence }) }
      } })
    assert.equal(calls, 1)
    assert.equal(result.view.refs.length, variant === 'both' ? 1 : 0)
    if (variant !== 'both') assert.equal(result.view, view)
    else {
      assert.ok(result.eventCited)
      f.live.delete(ref.id)
      assert.equal(f.permit.verify(result.view.refs[0], f.permit.frame), false)
    }
  }
})
test('quiet group turn opens the existing lease without reading or losing receipt capture', async () => {
  let reads = 0, writes = 0
  const store = { status: () => ({ allowed: true, gap: false, generation: 1 }),
    read() { reads++; return [] }, capture() { writes++; return true } }
  const memory = createGroupMemory({ portable: () => ({ groupMemory: () => store, groupSourceCurrent: () => true }) })
  const scope = 'group:qq.v1.' + [bot, groupId, peer].join('.')
  const subject = { account: 'onebot', groupId, peer, bot, scope }
  const lease = await memory.open(subject, { before: Date.now(), readHistory: false })
  assert.ok(lease?.current())
  assert.equal(reads, 0)
  const result = await lease.commit({ inputs: [{ bot, groupId, author: peer, id: '60001' }], reply: { bot, groupId, peer, author: bot, id: '60002' } })
  assert.equal(result.portable, true)
  assert.equal(writes, 1)
  await memory.open(subject, { before: Date.now(), query: '上次的约定' })
  assert.equal(reads, 1)
  assert.equal(await memory.open({ ...subject, peer: '99991' }, { before: Date.now() }), null)
})
test('mode rollback and typo handling', () => {
  assert.equal(attentionMode('off'), 'off')
  assert.equal(attentionMode('read'), 'read')
  assert.equal(attentionMode('full'), 'full')
  assert.equal(attentionMode('typo'), 'off')
})

test('elliptical speech inherits the last named desk subject locally without launching an archive lookup', () => {
  const first = '「晚风电台」封面改成深蓝'
  const prior = [first, ...Array.from({ length: 12 }, (_, i) => '早餐' + i), '「晚风电台」的试听']
  const f = fixture('接着聊这个', prior)
  assert.ok(lines(f.build()).includes(first))
  assert.equal(f.attention.lookup, false)
  f.live.delete('qq:20014:in')
  assert.ok(!lines(f.build()).includes(first))
})
test('a coincidental word, multiple titles, or unusual normalized text cannot force unrelated recall', () => {
  assert.equal(plan('我又听了一遍「天空」').accepts('天空真蓝'), false)
  assert.equal(plan('上次「天空」和「晚风」哪首先做的').lookup, false)
  assert.doesNotThrow(() => plan('㍿'.repeat(1000)).relation('㍿'.repeat(900)))
})
