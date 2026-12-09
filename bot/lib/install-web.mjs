// Routes mounted by the existing loopback WebUI, not a separate service.
import { installOperatorSettings, gatewayNeedsToken, gatewayUrl, isRoleId, installCardTable, listInstallCards, modelBase, readInstallCard, releaseBootIssues, replaceJson, writeInstallCard } from './release-runtime.mjs'
import { draftPersona } from './persona-draft.mjs'
import { renderCard } from './persona-card.mjs'
import { describeQqProfile, readQqRegistry, saveQqProfile, selectQqProfile } from './qq-access-config.mjs'
import { chooseLauncherDirectory, detectLaunchers, localLauncherManager } from './qq-launchers.mjs'
import { createOfficialQrDraft } from './qq-official-enrollment.mjs'
import { portableModuleView, savePortableMediaSettings, savePortableSpaceSettings } from './release-feature-spec.mjs'

const BASE = '/api/install'
// 2026-12-08：界面上的「管理者 QQ」只写 installation.ownerUid，而 autobio / 情绪影子
// 等按顶层 owners[0] 找主人；保存时顺手对齐，避免「填了却仍报 owner missing」。
function ownerListPatch(current, installation) {
  const owner = String(installation?.ownerUid || '').trim()
  if (!/^[1-9]\d{4,19}$/u.test(owner)) return {}
  const rest = Array.isArray(current.owners) ? current.owners.map(String).filter(id => id !== owner) : []
  return { owners: [owner, ...rest] }
}
const local = url => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
const answer = (code, body) => ({ code, body })
const ok = payload => answer(200, { ok: true, ...payload })
const invalid = (msg, code = 400) => answer(code, { ok: false, msg })
const keyOf = (cfg, env) => String(cfg.llm?.apiKey || env.BOT_LLM_API_KEY || '').trim()
function signalOf(ms, signal) { return signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms) }
async function smallJson(response, limit = 200_000) {
  if (!response.body) throw Error('没有可解析的响应')
  if (Number(response.headers.get('content-length')) > limit) { await response.body.cancel(); throw Error('响应太大') }
  const reader = response.body.getReader(), parts = []
  let bytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > limit) { await reader.cancel(); throw Error('响应太大') }
      parts.push(chunk.value)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  } finally { reader.releaseLock() }
}
export async function directModelRequest(kind, cfg, input = {}, { signal, env = process.env, fetcher = fetch, approvedCard, publicRoleText = '' } = {}) {
  const fixed = modelBase(cfg.llm?.baseUrl)
  const target = input.baseUrl ? modelBase(input.baseUrl) : fixed
  const model = String(input.model || cfg.llm?.model || '').trim()
  let key = String(input.apiKey || '').trim()
  if (!target || (kind !== 'models' && !/^[a-zA-Z0-9_.:/-]{1,90}$/u.test(model))) return { ok: false, msg: '模型地址或模型名无效。' }
  if (!key && target !== fixed && (keyOf(cfg, env) || !local(target))) return { ok: false, msg: '换地址时请填写该地址的 Key，不会复用已存密钥。' }
  if (target === fixed && !key) key = keyOf(cfg, env)
  if (!key && !local(target)) return { ok: false, msg: '请先填写模型 API Key。' }
  const models = kind === 'models', preview = kind === 'preview', format = kind === 'format'
  let messages
  if (format) {
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 12000) return { ok: false, msg: '人设稿应为 1–12000 字。' }
    messages = [{ role: 'system', content: '你在整理本机人设稿。只做排版和断句，保留原意，不新增设定、不改人格、不评论、不解释。\n规则：\n1. 只输出 Markdown 正文，第一行是「# 标题」，标题取原文的角色名或栏目名，不要带文件编号。\n2. 去掉多余符号（单独出现的 @ # 、连续标点、行尾空格、不可见字符）。\n3. 把逗号连成一串的短语改成「- 项目：内容」的列表项，或改成自然短句，每条一句，句末加句号。\n4. 原文没有的信息不要补；拿不准的地方保留原话。\n5. 不要输出代码块、不要加解释。' },
      { role: 'user', content: input.text }]
  } else if (preview) {
    if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 700) return { ok: false, msg: '试写文本应为 1–700 字。' }
    messages = [{ role: 'system', content: '这是本地角色试写，只生成草稿。不联网查资料、不调用工具、不接触 QQ 或任何聊天历史。\n' + (publicRoleText || renderCard(approvedCard)) },
      { role: 'user', content: input.text.trim() }]
  } else messages = [{ role: 'user', content: '这是模型连接测试，只回复一个字：好。' }]
  const body = { model, messages, max_tokens: format ? 2400 : preview ? 320 : 16 }
  if (target === 'https://api.deepseek.com' && /deepseek-(?:flash|v4-pro)/iu.test(model)) body.thinking = { type: 'disabled' }
  const before = Date.now()
  try {
    const headers = { accept: 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) }
    const r = await fetcher(target + (models ? '/models' : '/chat/completions'), models ?
      { headers, redirect: 'error', signal: signalOf(16000, signal) } : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error', signal: signalOf(format ? 60000 : 33000, signal) })
    if (!r.ok) { await r.body?.cancel(); return { ok: false, msg: `模型接口 HTTP ${r.status}。` } }
    const j = await smallJson(r), redact = text => key ? text.replaceAll(key, '[已隐藏]') : text
    if (models) {
      const rows = (Array.isArray(j.data) ? j.data : []).map(x => x?.id).filter(id => typeof id === 'string' && id.length <= 100).slice(0, 150).map(redact)
      return { ok: true, models: rows, count: rows.length }
    }
    const m = j.choices?.[0]?.message
    if (!m || m.tool_calls?.length || typeof m.content !== 'string' || !m.content.trim()) return { ok: false, msg: '模型没有返回可显示的文本。' }
    return { ok: true, sample: redact(m.content.trim()).slice(0, format ? 12000 : preview ? 1500 : 60), ms: Date.now() - before, model }
  } catch { return { ok: false, msg: '模型未响应，或者响应格式不受支持。' } }
}

export function createInstallRoutes({ home, configPath, installed, snapshot, canChange = async () => false,
  probeOneBot = async () => false, qr = createOfficialQrDraft(), launchers = localLauncherManager() } = {}) {
  let drafting = false, applying = false, choosingDirectory = false
  const operatorEnv = () => installed ? process.env : { BOT_LLM_API_KEY: process.env.DEEPSEEK_API_KEY || '' }
  function status() {
    if (!installed) return { installed: false, draftOnly: true }
    const current = snapshot(), c = current.cfg, i = c.installation
    const issues = releaseBootIssues(c), qq = readQqRegistry(c)
    return { installed:true,version:current.version,installation:i,gateway:{url:c.napcat?.wsUrl || '',configured:!!c.napcat?.token},
      qq:{activeId:qq.activeId,profiles:qq.profiles.map(describeQqProfile), launcher:launchers.status(qq.active)},
      modelReady:!issues.some(item=>item.startsWith('填写模型')),issues,cards:listInstallCards(home) }
  }
  async function update(b, doWrite) {
    if (applying) return invalid('正在保存另一项设置。', 409)
    applying = true
    try {
      // 2026-12-08：允许机器人运行中保存；改动在下次启动才生效，不再强制先停。
      const restartNeeded = !(await canChange())
      const current = snapshot()
      if (b.version !== current.version) return invalid('配置已在别处修改，请刷新后再保存。', 409)
      const next = doWrite(current.cfg)
      if (next) replaceJson(configPath, next.cfg)
      next?.afterSave?.()
      return ok({ ...status(), applied: next?.applied || '', ...next?.detail, needsRestart: restartNeeded,
        ...(restartNeeded ? { msg: '已保存；重启 NapAtri 后生效（当前运行中的连接不受影响）。' } : {}) })
    } catch (e) { return invalid(e.message || '保存失败。') }
    finally { applying = false }
  }
  function guardMutation() { return applying || qr.busy() }
  async function qqRoutes(path, method, query, body) {
    const action = path.slice((BASE+'/qq/').length)
    if (method === 'GET' && action === 'qr') {
      const draft = qr.status(query?.get('enrollment'))
      return draft ? ok(draft) : invalid('没有这次官方扫码任务。',404)
    }
    if (method === 'GET' && action === 'detect') return ok({ launchers:detectLaunchers(home) })
    if (method !== 'POST') return invalid('操作需要明确提交。',405)
    if (action === 'pick-folder') {
      if (choosingDirectory) return invalid('本机目录选择窗口已经打开。',409)
      choosingDirectory=true
      try { return ok({ path:await chooseLauncherDirectory() }) }
      catch(e) { return invalid(e.message) }
      finally { choosingDirectory=false }
    }
    if (action === 'qr-cancel') return qr.cancel(body.enrollment) ? ok({cancelled:true}) : invalid('没有这次任务。',404)
    if (action === 'qr-start') {
      if (applying || qr.busy()) return invalid('已有一个接入操作；请先保存或取消旧的扫码。',409)
      applying=true
      try {
        // 2026-12-08：不再要求先停连接；绑定完成后重启 NapAtri 生效。
        const restartNeeded = !(await canChange())
        if (body.version !== snapshot().version) return invalid('接入配置已更新，请刷新。',409)
        return ok({ ...(await qr.start()), needsRestart: restartNeeded,
          ...(restartNeeded ? { msg: '官方机器人扫码已就绪；保存后需重启 NapAtri 生效。' } : {}) })
      } catch(e) { return invalid(e.message) }
      finally { applying=false }
    }
    if (action === 'save') return update(body, current => {
      const draft = body.enrollment ? qr.credentials(body.enrollment) : null
      if (body.enrollment && (!draft || body.profile?.kind !== 'official')) throw Error('扫码凭据尚未就绪或已过期。')
      if (qr.busy() && !draft) throw Error('请先处理当前扫码任务。')
      const { access, id } = saveQqProfile(current,{...body.profile,...draft},{activate:body.activate===true})
      const selected = readQqRegistry({qqAccess:access}).profiles.find(row=>row.id===id)
      if (selected.direction === 'reverse' && [current.webui?.uiPort ?? current.webui?.port ?? 3211,current.webui?.apiPort ?? 3210].includes(selected.port)) {
        throw Error('反向端口不能和控制台或控制 API 共用。')
      }
      return {cfg:{...current,qqAccess:access},applied:id,afterSave:()=>{if (draft) qr.consumed(body.enrollment)}}
    })
    if (action === 'select') return update(body,current=> {
      if (qr.busy()) throw Error('先保存或取消当前扫码。')
      return {cfg:{...current,qqAccess:selectQqProfile(current,body.id)},applied:body.id}
    })
    const snap = snapshot(), {active} = readQqRegistry(snap.cfg)
    if (body.id !== active.id || body.version !== snap.version || active.kind !== 'onebot') return invalid('仅对当前选中的 OneBot 生效；请刷新后确认。',409)
    if (action === 'reverse-credentials' && active.direction === 'reverse') return ok({ url:describeQqProfile(active).url,token:active.token })
    if (action === 'launch' && body.confirmed === true) {
      if (applying || qr.busy()) return invalid('已有接入操作在进行。',409)
      applying=true
      try {
        if (await probeOneBot(active)) return ok({ status:launchers.status(active),stage:'already_connected',msg:'当前账号已经连通，未重复启动。' })
        const launch = await launchers.start(active)
        return ok({ status:launch,stage:'launcher_started',msg:(launch.quickLogin?'已拉起登录器（用保存的登录态免扫码）。':'已拉起登录器。')+'账号在线以连接核验为准。' })
      } catch(e) { return invalid(e.message) }
      finally { applying=false }
    }
    if (action === 'restart' && body.confirmed === true) {
      if (active.launcher !== 'napcat') return invalid('只有本机 NapCat 接入支持这个重启按钮。',409)
      if (applying || qr.busy()) return invalid('已有接入操作在进行。',409)
      applying=true
      try {
        const status = await launchers.restart(active)
        return ok({ status,stage:'restarted',msg:'已重启 NapCat；有保存的登录态会自动登录，否则会生成新二维码。' })
      } catch(e) { return invalid(e.message) }
      finally { applying=false }
    }
    return invalid('当前操作不支持或缺少确认。',404)
  }
  async function handle(path, { method, query, body = {}, signal } = {}) {
    if (!path.startsWith(BASE + '/') && path !== BASE) return null
    if (path === BASE && method === 'GET') {
      try { return ok(status()) } catch { return invalid('无法读取本机角色库或安装配置。', 500) }
    }
    if (path === BASE + '/draft' && method === 'POST') {
      if (drafting) return invalid('已有一个角色草稿正在生成。', 409)
      if (Object.keys(body).some(k => !['text', 'fill', 'searchHint'].includes(k))) return invalid('只接受人设文本、补全选项和公开搜索线索。')
      drafting = true
      try {
        const { cfg } = snapshot()
        const draft = await draftPersona(body, { config: cfg, env: operatorEnv(), signal })
        return ok({ draft })
      } catch (error) { return invalid(error.code ? error.message : '暂时无法生成角色草稿。') }
      finally { drafting = false }
    }
    if (path === BASE + '/preview' && method === 'POST') {
      if (drafting) return invalid('已有一个草稿在生成。', 409)
      drafting = true
      try {
        const selected = installed && isRoleId(body.profileId) ? installCardTable(home,body.profileId) : null
        const card = selected ? readInstallCard(home,body.profileId) : body.card
        return answer(200,await directModelRequest('preview',snapshot().cfg,{text:body.text},{env:operatorEnv(),signal,approvedCard:card,publicRoleText:selected?.publicCoreText || ''}))
      }
      catch { return invalid('预览需要有效的角色名、简介和试写文本。') }
      finally { drafting = false }
    }
    if (!installed) return invalid('生产工作区仅开放草稿预览，不保存或切换现用人设。', 405)
    if (path.startsWith(BASE+'/qq/')) return qqRoutes(path,method,query,body)
    if (path===BASE+'/media' || path===BASE+'/space') {
      const media = path.endsWith('/media')
      if (method==='GET') {
        try {
          const {cfg,version}=snapshot()
          return ok({version,...portableModuleView(cfg),connection:readQqRegistry(cfg).active.kind})
        } catch { return invalid('读取模块设置失败。',500) }
      }
      if (method!=='POST') return invalid('操作需要 GET 或 POST。',405)
      return update(body,current=>{
        if (readQqRegistry(current).active.kind!=='onebot') throw Error('请选择 OneBot 接入再设置这套本机模块。')
        const cfg = media ? savePortableMediaSettings(current,body) : savePortableSpaceSettings(current,body)
        return {cfg,detail:{...portableModuleView(cfg),connection:'onebot'}}
      })
    }
    if (path === BASE + '/profile' && method === 'GET') {
      try { const id=query.get('id'), card=readInstallCard(home,id), table=installCardTable(home,id);
        return ok({ card,id,tableFiles:table?.count || 0,unused:table?.unused || [],fullAtori:table?.bundled === true }) } catch { return invalid('没有这份有效的人设卡。', 404) }
    }
    if (method !== 'POST') return invalid('操作需要 POST。', 405)
    if (path === BASE + '/event-memory') return update(body, current => {
      if (readQqRegistry(current).active.kind !== 'onebot') throw Error('事件记忆开关用于 OneBot 接入。')
      if (typeof body.enabled !== 'boolean') throw Error('开启或关闭需传入布尔值。')
      // This is the existing feature switch, not a consent/revoke operation.
      if (current.installation.eventMemory === body.enabled) return null
      return { cfg: { ...current, installation: { ...current.installation, eventMemory: body.enabled } } }
    })
    if (path === BASE + '/operator-consent') return update(body, current => {
      if (typeof body.enabled !== 'boolean') throw Error('统一授权开关需传入布尔值。')
      // 统一授权：只改设置，不写同意、不删历史；下次启动按新值生效。
      const enabled = current.installation?.operatorConsent !== false
      if (enabled === body.enabled) return null
      return { cfg: { ...current, installation: { ...current.installation, operatorConsent: body.enabled } } }
    })
    if (path === BASE + '/group-memory') return update(body, current => {
      if (typeof body.enabled !== 'boolean') throw Error('群记忆开关需传入布尔值。')
      // 群记忆只改设置；实际授权在运行时按 (群, 成员) 自动补齐。
      const enabled = current.installation?.groupMemory !== false
      if (enabled === body.enabled) return null
      return { cfg: { ...current, installation: { ...current.installation, groupMemory: body.enabled } } }
    })
    if (path === BASE + '/gateway') return update(body, current => {
      if (current.qqAccess !== undefined) {
        // Connection details are owned by the selected registry. These are
        // only the existing OneBot owner/friend/memory choices.
        const active = readQqRegistry(current).active
        if (active.kind !== 'onebot') throw Error('QQ 官方不使用个人 QQ 管理者或好友范围设置。')
        const v = installOperatorSettings({ allowedGroups:current.installation?.allowedGroups || [],...body,
          botUid:active.expectedBot,wsUrl:'ws://127.0.0.1:3001',token:'' })
        const installation = { ...current.installation, ...v.installation }
        return { cfg: { ...current, installation, ...ownerListPatch(current, installation) } }
      }
      const v = installOperatorSettings({ allowedGroups:current.installation?.allowedGroups || [], ...body })
      const sameGateway = v.wsUrl === gatewayUrl(current.napcat?.wsUrl)
      const token = v.token || (sameGateway ? current.napcat?.token || '' : '')
      if (gatewayNeedsToken(v.wsUrl) && !token) throw Error('非本机 NapCat 地址需要该网关的访问令牌。')
      const installation = { ...current.installation, ...v.installation }
      const next = { ...current, napcat: { ...current.napcat, wsUrl: v.wsUrl, token },
        installation, ...ownerListPatch(current, installation) }
      return { cfg: next }
    })
    if (path === BASE + '/activate') return update(body, current => {
      if (!isRoleId(body.id)) throw Error('角色 ID 无效。')
      readInstallCard(home,body.id); installCardTable(home,body.id)
      return { cfg: { ...current, installation: { ...current.installation, profile: body.id } }, applied: body.id }
    })
    if (path === BASE + '/save') {
      if (body.activate === true) return update(body, current => {
        const { id,tableFiles,unused } = writeInstallCard(home,body.card,body.table)
        return { cfg:{ ...current, installation:{ ...current.installation,profile:id } }, applied:id, detail:{tableFiles,unused} }
      })
      try { const {id,tableFiles,unused}=writeInstallCard(home,body.card,body.table); return ok({saved:id,tableFiles,unused}) }
      catch (e) { return invalid(e.message || '保存角色失败。') }
    }
    return invalid('操作不存在。', 404)
  }
  return { handle, status, guardMutation }
}
