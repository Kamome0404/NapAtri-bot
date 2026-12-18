import test from 'node:test'
import assert from 'node:assert/strict'
import { conversation } from './lane.mjs'

const ask = '我正在制作「晚风电台」，还没做完。'
const save = '等你放歌\n@@ATORI_BOOKMARK@@留：片头会是什么声音？'
const update = '「晚风电台」的试听终于做完了。'
const revise = '好呀\n@@ATORI_BOOKMARK@@改：还会做第二期吗？'
const old = '「晚风电台」封面定为天蓝色'
const change = '「晚风电台」封面改成草绿色'
const other = '「晚风电台」（夜间）封面定为紫色'
const askCover = '说回「晚风电台」的封面'
const fold = row => row.body.旧事参考?.[0]?.项目

test('a model can save, revise on a trusted reply and release a question without sending metadata', async () => {
  const c = conversation()
  const start = await c.turn(ask, { answer: save })
  assert.ok(start.states.includes('saved'), JSON.stringify(start.events))
  assert.deepEqual(c.sent, ['等你放歌'])
  const casual = await c.turn('晚风电台是个好听的名字')
  assert.ok(!casual.header.includes('片头会是什么声音'))
  const wrong = await c.turn('「另一个节目」终于做完了', { reply: start.id })
  assert.ok(!wrong.header.includes('片头会是什么声音'))
  const next = await c.turn('终于做完了', { reply: start.id, answer: revise })
  assert.match(next.header, /片头会是什么声音/)
  assert.ok(next.states.includes('revised'))
  const release = await c.turn('别再问「晚风电台」了。')
  assert.doesNotMatch(release.header, /第二期/)
  assert.ok(release.states.includes('released'), JSON.stringify(release.events))
  const after = await c.turn(update)
  assert.doesNotMatch(after.header, /第二期|片头会是什么声音/)
  assert.ok(c.sent.every(text => !text.includes('@@ATORI_')))
})
test('casual, hypothetical and third-party mentions never generate an unsolicited pending question', async () => {
  const c = conversation()
  for (const text of ['我想喝橙汁', '也许换个颜色？', '朋友正在制作「晚风电台」，还没做完。']) {
    const row = await c.turn(text, { answer: save })
    assert.doesNotMatch(row.header, /可选私下书签/)
    assert.equal(row.states.length, 0)
  }
})
test('partial send cannot consume the cue and cannot create a bookmark', async () => {
  const c = conversation()
  const result = await c.turn(ask, { answer: '好||' + save, reject: 1 })
  assert.ok(result.states.includes('not_committed'))
  assert.equal(c.deliveries[0].delivery, 'partial')
  assert.ok((await c.turn(ask, { answer: save })).states.includes('saved'))
  const failed = await c.turn(update, { answer: revise, reject: 0 })
  assert.ok(failed.states.includes('not_committed'))
  const retry = await c.turn(update)
  assert.match(retry.header, /片头会是什么声音/)
  assert.doesNotMatch(retry.header, /第二期/)
})
test('a stale source or expired bookmark is invisible, without polling', async () => {
  for (const expiry of [true, false]) {
    const c = conversation()
    const first = await c.turn(ask, { answer: save })
    if (!expiry) c.revoked.add(first.id)
    const row = await c.turn(update, { elapsed: expiry ? 86401000 : 10000 })
    assert.doesNotMatch(row.header, /片头会是什么声音/)
    assert.equal(c.calls.length, 2)
  }
})
test('only an explicit scoped correction links versions, speculation remains pending', async () => {
  const c = conversation()
  await c.turn(old)
  await c.turn(other)
  await c.turn(change)
  await c.turn('「晚风电台」封面暂定为白色')
  const result = await c.turn(askCover)
  const field = fold(result)?.find(x => x.项目 === '封面')
  assert.ok(field, JSON.stringify(result.body))
  assert.equal(field.最初.见近话.轮, 1)
  assert.equal(field.现行.见近话.轮, 3)
  assert.equal(field.未确认.见近话.轮, 4)
  assert.equal(JSON.stringify(result.body).split(change).length, 2)
  assert.ok(!JSON.stringify(result.body).includes('qq:'))
  const atNight = await c.turn('说回「晚风电台」夜间的封面')
  assert.ok(!fold(atNight)?.some(x => x.项目 === '封面'))
  const fixing = await c.turn('「晚风电台」封面改成白色')
  assert.equal(fold(fixing), undefined)
  assert.ok(fold(await c.turn(askCover))[0].中间版本)
})
test('duplicate declarations and lost sources never resurrect an obsolete decision', async () => {
  for (const conflict of [true, false]) {
    const c = conversation()
    await c.turn(old)
    const second = await c.turn(conflict ? '「晚风电台」封面定为红色' : change)
    if (!conflict) c.revoked.add(second.id)
    assert.equal(fold(await c.turn(askCover)), undefined)
  }
})
test('revocation between model and transport cancels the send', async () => {
  const c = conversation()
  const first = await c.turn(old)
  await c.turn(change)
  const action = await c.turn(askCover, { before: revoked => revoked.add(first.id) })
  assert.ok(fold(action))
  assert.equal(c.sent.length, 2)
  assert.equal(c.deliveries.length, 2)
})
test('read mode and original mode keep new state disabled', async () => {
  for (const mode of ['off', 'read']) {
    const c = conversation(mode)
    await c.turn(old)
    await c.turn(change)
    assert.equal(fold(await c.turn(askCover)), undefined)
    assert.ok(!(await c.turn(ask, { answer: save })).states.includes('saved'))
  }
})

test('a bare outcome can continue just the adjacent project; another subject or delay breaks the link', async () => {
  for (const variant of ['immediate', 'other', 'delay']) {
    const c = conversation()
    await c.turn(ask, { answer: save })
    if (variant === 'other') await c.turn('明天打算去海边')
    const row = await c.turn('终于做完了', { elapsed: variant === 'delay' ? 900000 : 12000 })
    assert.equal(row.header.includes('片头会是什么声音'), variant === 'immediate')
  }
})
test('a real archive lineage survives a covered head, with no extra prompt copies or SDK promotion', async () => {
  const c = conversation()
  const start = await c.turn(old)
  const update = await c.turn(change)
  const head = await c.turn(askCover)
  const receipt = c.deliveries.at(-1)
  assert.ok(fold(head))
  assert.ok(receipt.archiveSources.includes(start.id))
  assert.ok(receipt.archiveSources.includes(update.id))
  assert.equal(receipt.plainSources, null)
})
test('a pending suggestion cannot replace the last confirmed version or bleed across projects', async () => {
  const c = conversation()
  await c.turn(old)
  await c.turn('「晚风电台」封面要不要改成粉色？')
  await c.turn('「晚风海报」封面定为黑色')
  const items = fold(await c.turn(askCover))
  assert.equal(items.length, 1)
  assert.equal(items[0].现行.见近话.轮, 1)
  assert.equal(items[0].未确认.见近话.轮, 2)
  assert.equal(fold(await c.turn('换个话题，之前的「晚风电台」怎么样')), undefined)
})
test('unconfirmed send, changed policy and retransmission do not invent decisions', async () => {
  const c = conversation()
  await c.turn(old, { reject: 0 })
  await c.turn(change)
  assert.equal(fold(await c.turn(askCover)), undefined)
  c.link.invalidate(undefined, 'test')
  assert.equal(fold(await c.turn(askCover)), undefined)
})
test('a superseded original falling out of the receipt window cannot leave an unverified head', async () => {
  const c = conversation()
  await c.turn(old)
  await c.turn(change)
  for (let i = 0; i < 19; ++i) await c.turn('天气晴朗' + i)
  assert.equal(fold(await c.turn(askCover)), undefined)
})

test('travel interest is optional, linked by its actual destination, then dropped by choice', async () => {
  const c = conversation()
  const item = await c.turn('我一直想去青海湖，还没去成。', { answer: '嗯\n@@ATORI_BOOKMARK@@留：站在湖边是什么感觉？' })
  assert.ok(item.states.includes('saved'))
  assert.doesNotMatch((await c.turn('今天的湖水很清澈')).header, /站在湖边/)
  const closed = await c.turn('我终于去青海湖了', { answer: '好美\n@@ATORI_BOOKMARK@@放下' })
  assert.ok(closed.states.includes('dropped'))
  assert.doesNotMatch((await c.turn('我又去青海湖了，终于到了')).header, /站在湖边/)
})

test('plain possessives also bind, and withdrawing just one field leaves the other one in place', async () => {
  const c = conversation()
  await c.turn('晚风电台的封面定为天蓝色')
  await c.turn('把晚风电台的封面改成草绿色')
  await c.turn('晚风电台的片头定为雨声')
  await c.turn('晚风电台的片头改成海浪')
  assert.equal(fold(await c.turn('说回晚风电台的封面'))[0].项目, '封面')
  await c.turn('晚风电台的封面方案作废了')
  assert.equal(fold(await c.turn('说回晚风电台的封面')), undefined)
  const fields = fold(await c.turn('说回晚风电台'))
  assert.deepEqual(fields.map(x => x.项目), ['片头'])
})
