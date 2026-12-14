import assert from 'node:assert/strict'
import test from 'node:test'
import { capabilityModelRoute, runtimeModelProfile, RUNTIME_CHAT_COMPAT, RUNTIME_NATIVE_THINKING } from '../../bot/lib/model-api-route.mjs'
import { composeRuntimeToolset, createChatCompletion, createRuntimeCompletion, verifiedReplyToolset } from '../../bot/lib/atori-runtime/chat-completion.mjs'
import { actionSchemas, evidenceSchemas } from '../../bot/lib/atori-runtime/evidence-tools.mjs'
import { prepareRuntimeText, runTurn } from '../../bot/lib/atori-runtime/turn.mjs'

// Reserved domains and synthetic credentials only. Every transport gets an
// injected, in-memory fetch; the stub never opens a socket (including loopback).
const PRIMARY = 'https://primary.example.invalid/v1'
const TOOLS = 'https://tools.example.invalid/v2'
const primaryKey = 'unit-test-primary-bearer'
const toolKey = 'unit-test-tool-bearer'
const config = Object.freeze({ baseUrl: PRIMARY, model: 'fixture/chat@v1', apiKey: primaryKey })
const toolConfig = Object.freeze({ baseUrl: TOOLS, model: 'fixture/tool+v2', apiKey: toolKey, maxTokenField: 'max_completion_tokens' })
const routeRev = 1
const primaryRoute = { ...capabilityModelRoute(config, 'toolApi'), routeRev }
const toolRoute = { ...capabilityModelRoute({ ...config, toolApi: toolConfig }, 'toolApi'), routeRev }
const messages = Object.freeze([{ role: 'system', content: 'Offline fixture.' }, { role: 'user', content: 'Return a fixture answer.' }])
const req = (extra = {}) => ({ messages, routeRev, maxTokens: 37, signal: new AbortController().signal, ...extra })
const ordinary = (content = 'fixture answer', extra = {}) => ({ role: 'assistant', content, ...extra })
const wireTool = (name, args = '{"query":"fixture"}', id = 'fixture-call_1') => ({ id, type: 'function', function: { name, arguments: args } })
const toolMessage = (name, args, extra = {}) => ({ role: 'assistant', content: null, tool_calls: [wireTool(name, args)], ...extra })
const answer = ({ model = 'fixture/alias@server', index = 0, finish = 'stop', message = ordinary(), mime = 'application/json' } = {}) =>
  new Response(JSON.stringify({ model, choices: [{ index, finish_reason: finish, message }], usage: { total_tokens: 7, rejected: 'ignore' } }),
    { status: 200, headers: { 'content-type': mime } })
const reject = (param, status = 400) => Response.json({ error: { code: 'unsupported_parameter', param, message: 'fixture diagnostic must not be returned' } }, { status })
const fixtureFetch = (...replies) => {
  const sent = []
  return { sent, fetchImpl(url, init) {
    const index = sent.length
    sent.push({ url, ...init, payload: JSON.parse(init.body) })
    if (index >= replies.length) throw new Error('Unexpected extra attempt')
    if (replies[index] instanceof Error) throw replies[index]
    return replies[index]
  } }
}

const offlineTurn = async (t, { link, ...options }) => {
  const context = prepareRuntimeText({ account: '100001', bot: '100001', peer: '100002', eventId: '100003', eventAt: Date.now(),
    text: 'Return a fixture answer.', baseSystem: 'Offline fixture.', isCurrent: () => true })
  assert.ok(context)
  t.after(context.finish)
  return runTurn({ ...context, complete: link, fitsRequest: link.fitsRequest, reserveCall: () => true,
    limits: { outputTokens: 37, maxCalls: 3, maxReads: 0 }, ...options })
}

test('profile normalization and explicit token fields are independent of model names', () => {
  assert.deepEqual(runtimeModelProfile({ ...config, baseUrl: `${PRIMARY}/chat/completions/` }), {
    endpoint: `${PRIMARY}/chat/completions`, model: config.model, verifiedMode: RUNTIME_CHAT_COMPAT, maxTokenField: 'max_tokens',
  })
  assert.equal(runtimeModelProfile({ ...config, maxTokenField: 'max_completion_tokens' }).maxTokenField, 'max_completion_tokens')
  for (const maxTokenField of [null, 'max_output_tokens', 'bad', 1]) assert.equal(runtimeModelProfile({ ...config, maxTokenField }), null)
  assert.equal(runtimeModelProfile({ ...config, runtimeEnabled: false }), null)
  assert.equal(runtimeModelProfile({ ...config, baseUrl: 'http://primary.example.invalid/v1' }), null)
  assert.equal(runtimeModelProfile({ ...config, baseUrl: 'http://127.0.0.1:18000/v1' }).verifiedMode, RUNTIME_CHAT_COMPAT)
})

test('capability credentials inherit only at the same normalized API address', () => {
  for (const capability of ['toolApi', 'visionApi']) {
    assert.equal(capabilityModelRoute(config, capability).key, primaryKey)
    assert.equal(capabilityModelRoute({ ...config, maxTokenField: 'max_completion_tokens', [capability]: {
      baseUrl: `${PRIMARY}/chat/completions/`, model: 'fixture/local-alias',
    } }, capability).maxTokenField, 'max_completion_tokens')
    assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl: `${PRIMARY}/chat/completions/`, model: 'fixture/local-alias' } }, capability).key, primaryKey)
    assert.equal(capabilityModelRoute({ ...config, [capability]: { model: 'fixture/local-alias', apiKey: toolKey } }, capability), null)
    assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl: PRIMARY, model: 'fixture/local-alias', apiKey: toolKey } }, capability).key, toolKey)
    for (const baseUrl of [TOOLS, 'https://primary.example.invalid/other']) {
      assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl, model: 'fixture/independent' } }, capability), null)
      assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl, model: 'fixture/independent', apiKey: '' } }, capability), null)
      assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl, apiKey: toolKey } }, capability), null)
    }
    assert.equal(capabilityModelRoute({ ...config, [capability]: toolConfig }, capability).key, toolKey)
    assert.equal(capabilityModelRoute({ ...config, maxTokenField: 'max_completion_tokens', [capability]: {
      baseUrl: TOOLS, model: 'fixture/independent', apiKey: toolKey,
    } }, capability).maxTokenField, 'max_tokens')
    assert.equal(capabilityModelRoute({ ...config, [capability]: { baseUrl: 'http://127.0.0.1:18000/v1', model: 'fixture/local' } }, capability).key, 'local')
  }
  assert.equal(capabilityModelRoute({ ...config, toolApi: toolConfig }, 'visionApi').key, primaryKey)
  assert.equal(capabilityModelRoute(config, 'arbitraryApi'), null)
})

test('generic answers allow wire aliases and text parts but never surface hidden reasoning', async () => {
  const privateTrace = 'fixture-hidden-reasoning'
  const { fetchImpl, sent } = fixtureFetch(answer({ finish: 'end_turn', mime: 'application/vnd.fixture+json; charset=utf-8',
    message: ordinary([{ type: 'text', text: `<think trace="fixture">${privateTrace}</think>` }, { type: 'output_text', text: ' fixture answer ' }],
      { reasoning_content: privateTrace, reasoning_details: [{ text: privateTrace }] }) }))
  const complete = createChatCompletion({ route: primaryRoute, fetchImpl })
  const request = req()
  assert.equal(complete.fitsRequest(request), true)
  assert.equal(sent.length, 0)
  assert.deepEqual(await complete(request), { kind: 'final', text: 'fixture answer', usage: { total_tokens: 7 } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, `${PRIMARY}/chat/completions`)
  assert.equal(sent[0].redirect, 'error')
  assert.equal(sent[0].headers.authorization, `Bearer ${primaryKey}`)
  assert.deepEqual(sent[0].payload, { model: config.model, messages, stream: false, max_tokens: 74 })
})

test('generic partial, refused, hidden-only, protocol-markup and nontext replies cannot form drafts', async () => {
  const { fetchImpl, sent } = fixtureFetch(
    answer({ finish: 'length', message: ordinary('partial') }),
    answer({ message: ordinary('should be ignored', { refusal: 'fixture refusal' }) }),
    answer({ message: ordinary(null, { reasoning_content: 'fixture-only thought' }) }),
    answer({ message: ordinary('<think>unclosed hidden thought') }),
    answer({ message: ordinary('DSML fixture arguments') }),
    answer({ message: ordinary([{ type: 'image', text: 'not plain text' }]) }),
  )
  const complete = createChatCompletion({ route: primaryRoute, fetchImpl })
  for (const [reason, protocolDetail] of [
    ['provider_not_final'], ['provider_protocol', 'provider_refusal'], ['provider_not_final'], ['provider_not_final'],
    ['provider_not_final'], ['provider_not_final'],
  ]) assert.deepEqual(await complete(req()), { kind: 'invalid', reason, usage: { total_tokens: 7 }, ...(protocolDetail ? { protocolDetail } : {}) })
  assert.equal(sent.length, 6)
})

test('canonical declarations compose, lookalikes cannot be sent, and returned tools must be offered and enabled', async () => {
  const evidence = evidenceSchemas.memory
  const tools = composeRuntimeToolset(evidence, actionSchemas)
  assert.ok(Object.isFrozen(tools))
  assert.deepEqual(tools, [...evidence, ...actionSchemas])
  assert.strictEqual(composeRuntimeToolset(evidence, []), evidence)
  assert.strictEqual(composeRuntimeToolset(undefined, actionSchemas), actionSchemas)
  assert.equal(composeRuntimeToolset(structuredClone(evidence), actionSchemas), null)
  assert.equal(composeRuntimeToolset(evidence, structuredClone(actionSchemas)), null)
  assert.equal(composeRuntimeToolset(evidence, [actionSchemas[0], actionSchemas[0]]), null)
  const offered = evidence[0].function.name
  const { fetchImpl, sent } = fixtureFetch(answer({ finish: 'tool_calls', message: toolMessage('fixture-unoffered') }),
    answer({ finish: 'tool_calls', message: toolMessage(offered) }))
  const complete = createChatCompletion({ route: primaryRoute, fetchImpl })
  const cloned = req({ tools: structuredClone(tools), toolChoice: 'auto' })
  assert.equal(complete.fitsRequest(cloned), false)
  assert.equal((await complete(cloned)).reason, 'request_invalid')
  assert.equal(sent.length, 0)
  assert.equal((await complete(req({ tools, toolChoice: 'auto' }))).protocolDetail, 'tool_identity')
  assert.equal((await complete(req({ tools, toolChoice: 'none' }))).protocolDetail, 'tool_when_disabled')
  assert.equal(sent.length, 2)
})

test('explicit tool carrier keeps request, bound tool result, reasoning replay, and final response on the same route', async () => {
  const tools = composeRuntimeToolset(evidenceSchemas.memory, actionSchemas)
  const name = evidenceSchemas.memory[0].function.name
  const reasoning_details = [{ type: 'fixture.token', data: 'opaque-fixture' }]
  const { fetchImpl, sent } = fixtureFetch(answer(), answer({ finish: 'tool_calls', message: toolMessage(name, { query: 'fixture' }, { reasoning_details }) }), answer())
  const complete = createRuntimeCompletion({ route: primaryRoute, toolRoute, fetchImpl })
  assert.equal((await complete(req())).kind, 'final')
  const step = await complete(req({ tools, toolChoice: 'auto' }))
  assert.equal(step.kind, 'tool')
  assert.equal(step.call.function.arguments, '{"query":"fixture"}')
  const continuation = req({ tools, toolChoice: 'none', messages: [...messages, step.assistant, { role: 'tool', tool_call_id: step.call.id, content: '{"status":"ok"}' }] })
  assert.equal(complete.fitsRequest(continuation), true)
  const mismatch = req({ ...continuation, messages: [...continuation.messages.slice(0, -1), { role: 'tool', tool_call_id: 'fixture-wrong-id', content: '{}' }] })
  assert.equal((await complete(mismatch)).reason, 'request_invalid')
  assert.deepEqual(await complete(continuation), { kind: 'final', text: 'fixture answer', usage: { total_tokens: 7 } })
  assert.deepEqual(sent.map(({ url }) => url), [`${PRIMARY}/chat/completions`, `${TOOLS}/chat/completions`, `${TOOLS}/chat/completions`])
  assert.deepEqual(sent.map(({ headers }) => headers.authorization), [`Bearer ${primaryKey}`, `Bearer ${toolKey}`, `Bearer ${toolKey}`])
  assert.equal(sent[1].payload.tool_choice, 'auto')
  assert.equal(sent[2].payload.tool_choice, 'none')
  assert.equal(sent[2].payload.model, toolConfig.model)
  assert.deepEqual(sent[2].payload.messages.at(-2).reasoning_details, reasoning_details)
  assert.equal(sent[2].payload.messages.at(-1).tool_call_id, step.call.id)
  assert.equal(sent[2].payload.max_completion_tokens, 74)
  assert.equal(Object.hasOwn(sent[2].payload, 'max_tokens'), false)
})

test('unsupported token fields or tools, redirects and connection failures cannot retry or switch carriers', async () => {
  for (const [response, withTools, reason] of [
    [reject('max_tokens'), false, 'provider_token_field_unsupported'],
    [reject('tool_choice', 422), true, 'provider_tools_unsupported'],
    [new Response(null, { status: 302, headers: { location: `${PRIMARY}/different` } }), true, 'provider_http'],
    [new Error('fixture unavailable'), true, 'provider_unavailable'],
  ]) {
    const { fetchImpl, sent } = fixtureFetch(response)
    const complete = createRuntimeCompletion({ route: primaryRoute, toolRoute, fetchImpl })
    const request = req(withTools ? { tools: evidenceSchemas.memory, toolChoice: 'auto' } : {})
    assert.deepEqual(await complete(request), { kind: 'invalid', reason, usage: null })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, `${withTools ? TOOLS : PRIMARY}/chat/completions`)
    assert.equal(sent[0].redirect, 'error')
  }
})

test('native transport keeps strict model identity, token field, and thinking replay', async () => {
  const route = { ...primaryRoute, model: 'fixture-native', verifiedMode: RUNTIME_NATIVE_THINKING, reasoningEffort: 'low' }
  const name = evidenceSchemas.memory[0].function.name
  const native = extra => answer({ model: route.model, ...extra })
  const { fetchImpl, sent } = fixtureFetch(answer(),
    native({ finish: 'tool_calls', message: toolMessage(name) }),
    native({ finish: 'tool_calls', message: toolMessage(name, { query: 'fixture' }, { reasoning_content: 'native trace' }) }),
    native({ finish: 'tool_calls', message: toolMessage(name, '{"query":"fixture"}', { reasoning_content: 'native trace' }) }), native())
  const complete = createChatCompletion({ route, fetchImpl })
  assert.throws(() => createChatCompletion({ route: { ...route, maxTokenField: 'max_completion_tokens' }, fetchImpl }), /route_not_verified/)
  assert.equal((await complete(req())).protocolDetail, 'model_mismatch')
  const toolRequest = req({ tools: evidenceSchemas.memory, toolChoice: 'auto' })
  assert.equal((await complete(toolRequest)).protocolDetail, 'tool_reasoning_shape')
  assert.equal((await complete(toolRequest)).protocolDetail, 'tool_arguments_shape')
  const step = await complete(toolRequest)
  assert.equal(step.kind, 'tool')
  assert.equal((await complete(req({ tools: evidenceSchemas.memory, toolChoice: 'none', messages: [...messages, step.assistant,
    { role: 'tool', tool_call_id: step.call.id, content: '{}' }] }))).kind, 'final')
  assert.equal(sent.length, 5)
  assert.deepEqual(sent[4].payload.thinking, { type: 'enabled' })
  assert.equal(sent[4].payload.reasoning_effort, 'low')
  assert.equal(sent[4].payload.max_tokens, 74)
  assert.equal(sent[4].payload.messages.at(-2).reasoning_content, 'native trace')
})

const sdkSpec = { type: 'function', function: { name: 'fixture_sdk_lookup', description: 'Offline fixture only.', parameters: { type: 'object' } } }
test('generic runTurn invokes a registered tool once, after reserving its same-carrier continuation', async t => {
  const order = []
  const { fetchImpl, sent } = fixtureFetch(answer({ finish: 'tool_calls', message: toolMessage(sdkSpec.function.name, '{}') }), answer())
  const link = createRuntimeCompletion({ route: primaryRoute, toolRoute, fetchImpl })
  const tools = verifiedReplyToolset([sdkSpec])
  assert.ok(tools)
  const draft = await offlineTurn(t, { link,
    reserveCall() { order.push('initial-reservation'); return true },
    reserveReplyToolCall(request) { order.push('continuation-reservation'); return request.toolChoice === 'none' },
    preparePluginRequest: () => ({ current: () => true, registeredTools: { tools,
      invoke() { order.push('invoke'); return { content: '{"status":"ok"}' } }, close() { order.push('close') },
    } }),
  })
  assert.equal(draft.kind, 'draft')
  assert.equal(draft.text, 'fixture answer')
  assert.equal(draft.calls, 2)
  assert.deepEqual(order, ['initial-reservation', 'continuation-reservation', 'invoke', 'close'])
  assert.deepEqual(sent.map(({ url, payload }) => [url, payload.tool_choice]), [[`${TOOLS}/chat/completions`, 'auto'], [`${TOOLS}/chat/completions`, 'none']])
})

test('generic runTurn refuses unregistered tools and does not invoke a registered tool without reservation', async t => {
  for (const registered of [false, true]) {
    const { fetchImpl, sent } = fixtureFetch(answer({ finish: 'tool_calls', message: toolMessage(sdkSpec.function.name, '{}') }))
    const link = createRuntimeCompletion({ route: primaryRoute, toolRoute, fetchImpl })
    let invokes = 0, reservations = 0
    const result = await offlineTurn(t, { link,
      reserveReplyToolCall: () => { reservations++; return false },
      preparePluginRequest: () => ({ current: () => true, registeredTools: {
        tools: registered ? verifiedReplyToolset([sdkSpec]) : [sdkSpec], invoke() { invokes++ },
      } }),
    })
    assert.equal(result.kind, 'unavailable')
    assert.equal(result.reason, registered ? 'budget_exhausted' : 'provider_protocol')
    if (!registered) assert.equal(result.protocolDetail, 'tool_when_disabled')
    assert.equal(invokes, 0)
    assert.equal(reservations, registered ? 1 : 0)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, `${registered ? TOOLS : PRIMARY}/chat/completions`)
  }
})

test('an authorized effect is never invoked without continuation budget; a rejected effect closes once on its carrier', async t => {
  const name = actionSchemas[0].function.name
  for (const [allowContinuation, override] of [[false, true], [true, true], [true, false]]) {
    const { fetchImpl, sent } = fixtureFetch(answer({ finish: 'tool_calls', message: toolMessage(name, '{}') }),
      answer({ message: ordinary('fixture action was rejected') }))
    const link = createRuntimeCompletion({ route: primaryRoute, ...(override ? { toolRoute } : {}), fetchImpl })
    const order = []
    const result = await offlineTurn(t, { link, effectTools: actionSchemas,
      reserveCall(request) { order.push(request.toolChoice); return request.toolChoice === 'auto' || allowContinuation },
      effectInvoke(call) { order.push(call.function.name); return { value: { status: 'invalid_arguments' } } },
    })
    const expectedEndpoint = `${override ? TOOLS : PRIMARY}/chat/completions`
    assert.deepEqual(order, allowContinuation ? ['auto', 'none', name] : ['auto', 'none'])
    if (!allowContinuation) {
      assert.equal(result.kind, 'unavailable')
      assert.equal(result.reason, 'budget_exhausted')
      assert.deepEqual(sent.map(({ url }) => url), [expectedEndpoint])
    } else {
      assert.equal(result.kind, 'draft')
      assert.equal(result.text, 'fixture action was rejected')
      assert.equal(result.toolStatus, 'invalid_arguments')
      assert.equal(result.calls, 2)
      assert.deepEqual(sent.map(({ url, payload }) => [url, payload.tool_choice]), [[expectedEndpoint, 'auto'], [expectedEndpoint, 'none']])
      const tail = sent[1].payload.messages.slice(-2)
      assert.equal(tail[1].tool_call_id, tail[0].tool_calls[0].id)
      assert.deepEqual(JSON.parse(tail[1].content), { status: 'invalid_arguments' })
    }
  }
})
