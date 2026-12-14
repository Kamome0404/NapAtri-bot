import assert from 'node:assert/strict'
import test from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createFlashVisionWire } from '../../bot/lib/flash-vision-wire.mjs'
import { createChatCompletion } from '../../bot/lib/atori-runtime/chat-completion.mjs'
import { createFlashImageTurn } from '../../bot/lib/flash-image-turn.mjs'
import { releaseBootIssues, preparedRelease } from '../../bot/lib/release-runtime.mjs'
import { directModelRequest } from '../../bot/lib/install-web.mjs'
import { applyAtoriDefaults, projectAtoriConfig } from '../../bot/lib/atori-settings.mjs'
import { capabilityCredentialAddressChanged, capabilityModelRoute, preparePluginModelRequest } from '../../bot/lib/model-api-route.mjs'

const PRIMARY = 'https://primary.example.invalid/v1'
const VISION = 'https://vision.example.invalid/api/v1'
const base = { baseUrl: PRIMARY, model: 'fixture-standard', apiKey: 'fixture-primary-key' }
const pic = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
const imageUrl = 'https://gchat.qpic.cn/fixture-image'
const visionRows = [{ role: 'system', content: 'fixture description' }, { role: 'user', content: [
  { type: 'text', text: '图1' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${pic.toString('base64')}`, detail: 'original' } },
] }]
const signal = () => new AbortController().signal
const msg = (content, model = 'fixture-provider-alias') => Response.json({ model,
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] })

function fixtureDir(t) {
  const parent = resolve(tmpdir()), prefix = 'napatri-runtime-vision-fixture-'
  const dir = mkdtempSync(join(parent, prefix))
  t.after(() => {
    assert.equal(dirname(resolve(dir)), parent)
    assert.ok(resolve(dir).startsWith(join(parent, prefix)))
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('installation enables Runtime for a compatible API without changing login or consent rules', t => {
  const home = fixtureDir(t)
  mkdirSync(join(home, 'portable', 'builtin'), { recursive: true })
  cpSync(new URL('../../bot/portable.release.json', import.meta.url), join(home, 'portable.release.json'))
  cpSync(new URL('../../bot/portable/builtin/neutral.json', import.meta.url), join(home, 'portable', 'builtin', 'neutral.json'))
  const config = JSON.parse(readFileSync(new URL('../../bot/config.portable.example.json', import.meta.url), 'utf8'))
  config.installation = { ...config.installation, profile: 'neutral', botUid: '12345', ownerUid: '12346', privateScope: 'friends', allowedGroups: ['12347'], ownerMemory: false }
  config.webui.controlToken = 'a'.repeat(64)
  config.llm = { ...base, model: 'vendor/standard@fixture' }
  assert.deepEqual(releaseBootIssues(config, {}), [])
  const plan = preparedRelease(home, config, {}, '12345')
  assert.equal(plan.native, false)
  assert.equal(plan.runtimeModel.verifiedMode, 'openai-compatible-v1')
  assert.equal(plan.cfg.atoriRuntime.mode, 'owner-private')
  assert.equal(plan.cfg.atoriRuntime.endpoint, PRIMARY + '/chat/completions')
  assert.deepEqual(plan.cfg.groups.allow, ['12347'])
  assert.deepEqual(plan.cfg.owners, ['12346'])
  assert.equal(plan.cfg.hippocampusShadow.enabled, false)
  assert.throws(() => preparedRelease(home, config, {}, '34567'), /账号/)
  const legacy = preparedRelease(home, { ...config, llm: { ...config.llm, runtimeEnabled: false } }, {}, '12345')
  assert.equal(legacy.cfg.atoriRuntime.mode, 'off')
  const native = preparedRelease(home, { ...config, llm: { ...base, baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' } }, {}, '12345')
  assert.equal(native.native, true)
  assert.equal(native.cfg.atoriRuntime.verifiedMode, 'thinking-native-v1')
})

test('role defaults cannot bind capability providers and an existing secret cannot follow a WebUI address change', () => {
  const proposed = { llm: { baseUrl: VISION, model: 'foreign', toolApi: { baseUrl: VISION, model: 'foreign' },
    visionApi: false, runtimeEnabled: false, maxTokenField: 'max_completion_tokens', temperature: 0.7 } }
  assert.deepEqual(projectAtoriConfig(proposed).preset, { llm: { temperature: 0.7 } })
  assert.deepEqual(applyAtoriDefaults({ llm: base }, proposed).llm, { ...base, temperature: 0.7 })
  const old = { ...base, visionApi: { baseUrl: VISION, model: 'foreign', apiKey: 'fixture-vision-key' } }
  assert.equal(capabilityCredentialAddressChanged(old, { ...old, visionApi: { ...old.visionApi, baseUrl: PRIMARY } }), true)
  assert.equal(capabilityCredentialAddressChanged(old, { ...old, visionApi: { ...old.visionApi, baseUrl: `${VISION}/chat/completions/` } }), false)
  assert.equal(capabilityModelRoute({ ...base, toolApi: { model: 'tool', apiKey: 'fixture-tool-key' } }, 'toolApi'), null)
  assert.equal(capabilityModelRoute({ ...base, toolApi: { baseUrl: VISION, model: 'tool' } }, 'toolApi'), null)
})

test('real two-stage image pipeline runs on an explicit compatible vision API, preserving source and privacy checks', async t => {
  const cacheDir = fixtureDir(t), calls = []
  const visionApi = { baseUrl: VISION, model: 'vision-fixture', apiKey: 'fixture-vision-key', maxTokenField: 'max_completion_tokens' }
  const description = { images: [{ slot: 1, scene: '桌上有一个蓝色杯子', visibleText: '茶', uncertain: false, textUncertain: false }] }
  const meaning = { summary: '一个蓝色杯子', uses: ['standalone'], tones: [], uncertain: false,
    meaning: '杯子', visualQuote: '蓝色杯子', contextEvidence: [], readings: [], links: [], angle: null }
  const wire = createFlashVisionWire({ route: () => ({ ...base, visionApi }), cacheDir,
    getImage: () => assert.fail('fresh visual source must not use a different file'),
    async fetchImpl(url, init) {
      assert.equal(init.redirect, 'error')
      if (url === imageUrl) {
        assert.equal(init.headers, undefined)
        return new Response(pic, { headers: { 'content-type': 'image/png' } })
      }
      assert.equal(url, VISION + '/chat/completions')
      assert.equal(init.headers.authorization, 'Bearer fixture-vision-key')
      const body = JSON.parse(init.body); calls.push(body)
      assert.equal(body.model, 'vision-fixture')
      assert.equal(body.stream, false)
      for (const key of ['thinking', 'reasoning_effort', 'max_tokens', 'response_format', 'tools']) assert.equal(body[key], undefined)
      assert.ok(body.max_completion_tokens > 0)
      if (calls.length === 1) {
        const image = body.messages[1].content[1]
        assert.equal(image.type, 'image_url')
        assert.equal(image.image_url.detail, undefined)
        assert.match(image.image_url.url, /^data:image\/png;base64,/)
        return msg(`\`\`\`json\n${JSON.stringify(description)}\n\`\`\``)
      }
      assert.equal(typeof body.messages[1].content, 'string')
      assert.ok(body.messages[1].content.includes('蓝色杯子'))
      assert.ok(!init.body.includes('base64,'))
      return msg([{ type: 'text', text: JSON.stringify(meaning) }])
    },
  })
  const turn = Object.freeze({ current: () => true, images: [{ url: imageUrl }], count: 1, cacheScope: 'fixture',
    recent: [], audience: '测试对话', caption: '看图', inspect: true, origin: '本轮发图', sameSpeaker: true })
  const observed = []
  const result = await createFlashImageTurn({ wire }).interpret(turn, value => observed.push(value))
  assert.equal(result.status, 'understood')
  assert.equal(result.description.images[0].visibleText, '茶')
  assert.deepEqual(result.meaning.uses, ['standalone'])
  assert.equal(observed.length, 1)
  assert.equal(calls.length, 2)
  assert.deepEqual(readdirSync(cacheDir), [])
})

test('disabled, untrusted, revoked, and unsupported media do not trigger another provider', async () => {
  const disabled = createFlashVisionWire({ route: () => ({ ...base, visionApi: false }), fetchImpl: () => assert.fail('vision disabled') })
  assert.equal(disabled.available(), false)
  assert.equal(await disabled.readImage({ url: imageUrl }, () => true, signal()), null)
  assert.equal(await disabled.complete(visionRows, 100, () => true, signal()), null)
  const urls = []
  const wire = createFlashVisionWire({ route: () => base, fetchImpl: async url => { urls.push(url); return new Response(null, { status: 400 }) } })
  assert.equal(await wire.readImage({ url: 'https://untrusted.example.invalid/image' }, () => true, signal()), null)
  assert.equal(await wire.complete(visionRows, 100, () => false, signal()), null)
  const unsafe = [...visionRows.slice(0, 1), { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://untrusted.example.invalid/image' } }] }]
  assert.equal(await wire.complete(unsafe, 100, () => true, signal()), null)
  assert.equal(await wire.complete(visionRows, 100, () => true, signal()), null)
  assert.deepEqual(urls, [PRIMARY + '/chat/completions'])
})

test('official Flash vision request keeps its exact wire dialect and image detail', async () => {
  const wire = createFlashVisionWire({ route: () => ({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', key: 'fixture-native-key' }),
    fetchImpl: async (url, req) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer fixture-native-key')
      const body = JSON.parse(req.body)
      assert.deepEqual(body.thinking, { type: 'disabled' })
      assert.deepEqual(body.response_format, { type: 'json_object' })
      assert.equal(body.messages[1].content[1].image_url.detail, 'original')
      assert.equal(body.max_tokens, 200)
      return msg('{"images":[]}', 'DeepSeek-V4.1-Flash-1234')
    } })
  assert.equal(await wire.complete(visionRows, 100, () => true, signal()), '{"images":[]}' )
})

test('the connection probe supports the configured alternate token field without replaying credentials to another address', async () => {
  const cfg = { llm: { ...base, maxTokenField: 'max_completion_tokens' } }
  const fetcher = async (url, req) => {
    assert.equal(url, PRIMARY + '/chat/completions')
    const payload = JSON.parse(req.body)
    assert.ok(payload.max_completion_tokens > 16)
    assert.equal(payload.max_tokens, undefined)
    assert.equal(payload.thinking, undefined)
    return msg('好')
  }
  assert.equal((await directModelRequest('test', cfg, {}, { fetcher, env: {} })).sample, '好')
  assert.equal((await directModelRequest('test', cfg, { baseUrl: VISION }, { fetcher: () => assert.fail('wrong endpoint'), env: {} })).ok, false)
})

test('the existing plugin provider chooses only operator-bound tool or vision endpoints and keeps continuations on that carrier', () => {
  const toolApi = { baseUrl: 'https://tools.example.invalid/v1', model: 'tool-model', apiKey: 'fixture-tools-key', maxTokenField: 'max_completion_tokens' }
  const visionApi = { baseUrl: VISION, model: 'vision-model', apiKey: 'fixture-vision-key' }
  const llm = { ...base, toolApi, visionApi, reasoningEffort: 'low' }
  const messages = [{ role: 'user', content: 'fixture' }]
  const ordinary = preparePluginModelRequest(llm, { model: base.model, messages, max_tokens: 32 })
  assert.equal(ordinary.endpoint, PRIMARY + '/chat/completions')
  assert.equal(ordinary.payload.reasoning_effort, undefined)
  const withTools = preparePluginModelRequest(llm, { model: base.model, messages, tools: [{ type: 'function' }], max_tokens: 64, temperature: 0.8 })
  assert.equal(withTools.endpoint, toolApi.baseUrl + '/chat/completions')
  assert.equal(withTools.payload.model, 'tool-model')
  assert.equal(withTools.payload.max_completion_tokens, 64)
  assert.equal(withTools.payload.max_tokens, undefined)
  assert.equal(withTools.payload.temperature, undefined)
  assert.equal(withTools.headers.authorization, 'Bearer fixture-tools-key')
  const follow = preparePluginModelRequest(llm, { model: base.model, messages: [...messages, { role: 'tool', content: 'fixture result' }] })
  assert.equal(follow.endpoint, withTools.endpoint)
  const image = preparePluginModelRequest(llm, { model: base.model, messages: visionRows })
  assert.equal(image.endpoint, VISION + '/chat/completions')
  assert.equal(image.headers.authorization, 'Bearer fixture-vision-key')
  assert.equal(preparePluginModelRequest(llm, { model: 'unconfigured', messages }), null)
  assert.equal(preparePluginModelRequest({ ...llm, toolApi: { ...toolApi, apiKey: '' } }, { model: base.model, messages, tools: [{ type: 'function' }] }), null)
})

test('compatible local no-auth requests do not send the placeholder as a credential', async () => {
  const config = { baseUrl: 'http://127.0.0.1:18000/v1', model: 'local-model', apiKey: 'local' }
  const localRoute = capabilityModelRoute(config, 'toolApi')
  const complete = createChatCompletion({ route: { ...localRoute, routeRev: 1 }, fetchImpl: async (url, req) => {
    assert.equal(url, 'http://127.0.0.1:18000/v1/chat/completions')
    assert.equal(req.headers.authorization, undefined)
    return msg('本机结果')
  } })
  assert.equal((await complete({ messages: [{ role:'user', content:'本机测试' }], maxTokens: 100, routeRev: 1, signal: signal() })).text, '本机结果')
})
