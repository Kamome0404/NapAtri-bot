// The installed release has one local config, immutable built-in cards, and
// account/owner/profile-specific state. Without its marker this code changes
// nothing about the source workspace or its production instance.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { cardIdentity, savedCard } from './persona-card.mjs'
import { readRoleTable, checkCustomRoleTable, saveCustomRoleTable } from './role-tables.mjs'
import { applyAtoriDefaults } from './atori-settings.mjs'
import { oneBotBootConfig, readQqRegistry } from './qq-access-config.mjs'
import { normalizeMediaBindings, isPortableAsrBound } from './portable-media.mjs'
import { capabilityModelRoute, chatOutputTokenField, isChatModelId, isNativeFlashChat, modelBase, runtimeModelProfile, RUNTIME_NATIVE_THINKING } from './model-api-route.mjs'
export { modelBase } from './model-api-route.mjs'

// Compatibility marker: display branding is independent of this on-disk format.
export const RELEASE_ID = 'portable-qq-framework-v1'
export const DEFAULT_PROFILE = 'atori'
const BUILTINS = new Set(['atori', 'neutral'])
const CUSTOM = /^role-[a-f0-9]{24}$/u
const QQ = /^[1-9][0-9]{4,19}$/u
const PRIVATE_SCOPES = ['off', 'owner', 'friends']
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]'])
const envKeys = ['ATRI_EVENT_PILOT', 'ATRI_EVENT_PILOT_UID', 'ATRI_EVENT_PILOT_SCOPE', 'ATRI_PORTABLE_MEMORY',
  'ATRI_PORTABLE_USERS', 'ATRI_PORTABLE_DB', 'ATRI_PORTABLE_OWNER_SHADOW', 'ATRI_PORTABLE_OWNER_FORMAL', 'ATRI_PORTABLE_OPERATOR_CONSENT', 'ATRI_PORTABLE_GROUP_MEMORY']
export const isQqId = x => typeof x === 'string' && QQ.test(x)
export const isRoleId = id => typeof id === 'string' && (BUILTINS.has(id) || CUSTOM.test(id))
const obj = x => !!x && typeof x === 'object' && !Array.isArray(x)
const digest = value => createHash('sha256').update(value).digest('hex')
const regular = (file, max) => { const st = lstatSync(file); return st.isFile() && !st.isSymbolicLink() && st.size <= max }
function readJson(file, limit = 512_000) {
  if (!regular(file, limit)) throw Error('需要可读的普通 JSON 文件')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!obj(parsed)) throw Error('需要 JSON 对象')
  return parsed
}
export function releaseMarker(home) {
  const file = join(home, 'portable.release.json')
  if (!existsSync(file)) return null
  let value
  try { value = readJson(file, 8192) } catch { throw Error('NapAtri 安装标记损坏。') }
  if (value.format !== RELEASE_ID) throw Error('NapAtri 安装标记版本不受支持。')
  return value
}
export const installationKey = home => digest(resolve(home).toLowerCase()).slice(0, 16)
export function initInstall(home) {
  if (!releaseMarker(home)) throw Error('当前目录不是 NapAtri 安装目录。')
  const path = join(home, 'config.json')
  if (existsSync(path)) return path
  const template = readJson(join(home, 'config.portable.example.json'))
  if (!isRoleId(template.installation?.profile) || !template.webui) throw Error('首次安装模板无效。')
  template.webui.controlToken = randomBytes(32).toString('hex')
  try { writeFileSync(path, JSON.stringify(template, null, 2) + '\n', { flag: 'wx', mode: 0o600 }) }
  catch (e) { if (e.code !== 'EEXIST') throw e }
  return path
}
function cardPath(home, id) {
  if (!isRoleId(id)) throw Error('角色 ID 无效。')
  return BUILTINS.has(id) ? join(home, 'portable', 'builtin', `${id}.json`) : join(home, 'profiles', `${id}.json`)
}
export function readInstallCard(home, id) {
  try { return savedCard(readJson(cardPath(home, id), 18_000)) }
  catch { throw Error('角色资料无法读取：' + (isRoleId(id) ? id : '无效 ID')) }
}
export function installCardTable(home,id) { return readRoleTable(home,id,releaseMarker(home) || {}) }
export function listInstallCards(home) {
  const dir = join(home, 'profiles')
  const custom = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && !e.isSymbolicLink())
    .map(e => e.name.slice(0, -5)).filter(id => CUSTOM.test(id)).filter(id => existsSync(cardPath(home, id))).sort().slice(0, 1000) : []
  return [...BUILTINS, ...custom].flatMap(id => {
    try { const card = readInstallCard(home,id), table = installCardTable(home,id); return [{ id,name:card.name,description:card.description,builtin:BUILTINS.has(id),
      tableFiles:table?.count || 0, fullAtori:table?.bundled === true }] }
    catch (error) { if (BUILTINS.has(id)) throw error; return [] }
  })
}
export function writeInstallCard(home,input,tableInput) {
  if (!releaseMarker(home)) throw Error('只能向 NapAtri 的角色库保存。')
  const card = savedCard(input)
  if (tableInput !== undefined) checkCustomRoleTable(tableInput)
  const id = 'role-' + randomBytes(12).toString('hex')
  const file = cardPath(home, id), parent = dirname(file)
  mkdirSync(parent, { recursive: true })
  if (lstatSync(parent).isSymbolicLink()) throw Error('角色库不能使用目录链接。')
  const table = tableInput === undefined ? null : saveCustomRoleTable(home,id,tableInput)
  writeFileSync(file, JSON.stringify(card,null,2)+'\n',{flag:'wx',mode:0o600})
  return { id,card,tableFiles:table?.count || 0,unused:table?.unused || [] }
}
export function installStatePaths(home, installation = {}) {
  const id = installation.profile || DEFAULT_PROFILE
  if (!isRoleId(id) || (installation.ownerUid && !isQqId(installation.ownerUid))) throw Error('当前角色或管理者 ID 无效。')
  const account = isQqId(installation.botUid) ? `${installation.botUid}-${installation.ownerUid || 'unmanaged'}` : 'unconfigured'
  const root = resolve(home, 'data', 'profiles', id, account)
  return Object.freeze({ root, data: join(root, 'data'), space: join(root, 'space'), logs: join(root, 'logs'),
    learn: join(root, 'learning.txt'), cache: join(root, 'media-cache'), portableDb: join(root, 'events.sqlite'),
    hippocampus: join(root, 'hippocampus.sqlite'), reminderDb: join(root, 'reminders.sqlite'),
    rosterFile: join(home, 'data', 'accounts', account + '.json'), roleLock: join(home, 'data', 'bot.lock'), runner: join(home, 'data', 'runner.json') })
}
// Shared by the existing cold-start resource port and the verified runtime.
// Platform identity must not decide or copy these operator-owned settings.
export function portableModelSettings(llm, env = process.env) {
  const baseUrl = modelBase(llm?.baseUrl)
  return { ...llm, baseUrl, apiKey: String(llm?.apiKey || env.BOT_LLM_API_KEY || 'local').trim(),
    ...(isNativeFlashChat(baseUrl, llm?.model) ? { reasoningEffort: 'low' } : {}) }
}
export function gatewayUrl(value) {
  try {
    const u = new URL(String(value || '').trim())
    if (u.username || u.password || u.search || u.hash || !(u.protocol === 'wss:' || (u.protocol === 'ws:' && LOCAL.has(u.hostname)))) return ''
    return u.href
  } catch { return '' }
}
export function gatewayNeedsToken(value) {
  const url = gatewayUrl(value)
  return !url || !LOCAL.has(new URL(url).hostname)
}
const scopeOf = install => install.groupScope ?? 'selected'
const optionalId = value => value == null || value === '' || isQqId(value)
const isToken = value => typeof value === 'string' && value.length <= 300 && !/[\x00-\x1f\x7f]/u.test(value)
const mutedIds = value => Array.isArray(value) && value.length <= 25000 && value.every(isQqId) ? [...new Set(value)] : null
const rosterKeys = ['groups','friends']
const capabilities = x => ({ groupBroadcast:x?.groupBroadcast === true, localCode:x?.localCode === true })
const qzoneRights = new Set([1,4,64])
const qzoneRevision = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const qzoneConnection = /^[a-z0-9_.-]{1,128}$/iu
// Qzone is separate from passive roster replies. Corruption in this field
// does not grant capabilities or prevent the existing roster from loading.
export function normalizeReleaseQzoneGrants(input = []) {
  if (!Array.isArray(input) || input.length > 128) return null
  const seen = new Set(), grants = []
  for (const row of input) {
    if (!obj(row) || !isRoleId(row.role) || typeof row.connection !== 'string' || !qzoneConnection.test(row.connection) ||
        typeof row.manual !== 'boolean' || typeof row.auto !== 'boolean' ||
        typeof row.revision !== 'string' || !qzoneRevision.test(row.revision) ||
        !Array.isArray(row.visibility) || row.visibility.length > 3 || !row.visibility.every(v => qzoneRights.has(v)) ||
        new Set(row.visibility).size !== row.visibility.length ||
        (row.manual && !row.visibility.length) || (row.autoVisibility !== 0 && !row.visibility.includes(row.autoVisibility)) ||
        (row.auto && row.autoVisibility === 0)) return null
    const key = `${row.role}:${row.connection.toLowerCase()}`
    if (seen.has(key)) return null
    seen.add(key)
    grants.push({role:row.role,connection:row.connection,manual:row.manual,auto:row.auto,visibility:[...row.visibility],
      autoVisibility:row.autoVisibility,revision:row.revision})
  }
  return grants
}
export function readReleaseRosterPolicy(paths, settings, pinnedCfg = {}) {
  if (!existsSync(paths.rosterFile)) return {
    groups: mutedIds(pinnedCfg.groups?.muted) || [], friends: mutedIds(pinnedCfg.friends?.muted) || [],
    allowGroups: groupIds(pinnedCfg.installation?.allowedGroups) || [], allowFriends: [], sync: { groups:false, friends:false }, features:capabilities(), qzoneGrants:[],
  }
  const record = readJson(paths.rosterFile, 4_000_000)
  const groups = mutedIds(record.groups), friends = mutedIds(record.friends)
  const allowGroups = mutedIds(record.allowGroups ?? []), allowFriends = mutedIds(record.allowFriends ?? [])
  if (record.botUid !== settings.botUid || record.ownerUid !== (settings.ownerUid || '') || !groups || !friends || !allowGroups || !allowFriends ||
      (record.sync && !rosterKeys.every(k => typeof record.sync[k] === 'boolean'))) throw Error('无法确认该账号的群和好友授权配置。')
  const qzoneGrants = normalizeReleaseQzoneGrants(record.qzoneGrants)
  return { groups, friends, allowGroups, allowFriends, sync: { groups:record.sync?.groups === true, friends:record.sync?.friends === true },
    features:capabilities(record.features), qzoneGrants:qzoneGrants || [], ...(qzoneGrants === null ? {qzoneGrantsInvalid:true} : {}) }
}
export function writeReleaseRosterPolicy(paths, settings, policy) {
  const normalized = Object.fromEntries(['groups','friends','allowGroups','allowFriends'].map(k => [k, mutedIds(policy[k])]))
  let qzoneGrants = normalizeReleaseQzoneGrants(policy.qzoneGrants)
  if (!Object.values(normalized).every(Boolean) || qzoneGrants === null || !isQqId(settings.botUid) || !rosterKeys.every(k => typeof policy.sync?.[k] === 'boolean')) throw Error('名单授权配置无效。')
  if (policy.qzoneGrantsInvalid === true) {
    // Preserve the unrecognized field on unrelated roster changes; only an
    // explicit repair may replace it. Never reinterpret it as live authority.
    const prior = readJson(paths.rosterFile, 4_000_000)
    if (prior.botUid !== settings.botUid || prior.ownerUid !== (settings.ownerUid || '') || normalizeReleaseQzoneGrants(prior.qzoneGrants) !== null) throw Error('说说授权记录已经变化，请重连后重试。')
    qzoneGrants = prior.qzoneGrants
  }
  mkdirSync(dirname(paths.rosterFile), {recursive:true})
  if (lstatSync(dirname(paths.rosterFile)).isSymbolicLink()) throw Error('账号配置目录不能为链接。')
  replaceJson(paths.rosterFile,{ botUid:settings.botUid, ownerUid: settings.ownerUid || '', ...normalized, sync: { ...policy.sync }, features:capabilities(policy.features), qzoneGrants })
}
export const groupIds = input => Array.isArray(input) && input.length <= 256 && input.every(isQqId) ? [...new Set(input)] : null
export function releaseBootIssues(config, env = process.env) {
  const i = config.installation || {}, groups = groupIds(i.allowedGroups), base = modelBase(config.llm?.baseUrl)
  const jobs = []
  let channel
  try { channel = readQqRegistry(config).active } catch(e) { jobs.push(e.message) }
  if (!isRoleId(i.profile)) jobs.push('选择一个有效角色')
  if (channel?.kind === 'onebot') {
    const expected = channel.expectedBot
    if (!optionalId(i.ownerUid) || !optionalId(expected) || (i.ownerUid && expected === i.ownerUid) || (i.privateScope === 'owner' && !isQqId(i.ownerUid))) {
      jobs.push('核对可选机器人绑定和管理者 QQ 号')
    }
    if (!PRIVATE_SCOPES.includes(i.privateScope) || !groups || !['joined','selected'].includes(scopeOf(i))) jobs.push('确认 OneBot 会话范围设置')
    if (channel.direction === 'forward') {
      const url = gatewayUrl(channel.wsUrl), token = channel.token.trim()
      if (!url || !isToken(token) || (gatewayNeedsToken(url) && !token)) jobs.push('填写有效的 OneBot 正向地址；非本机地址需要凭据')
    } else if (channel.port === (config.webui?.uiPort ?? config.webui?.port ?? 3211) || channel.port === (config.webui?.apiPort ?? 3210)) {
      jobs.push('OneBot 反向端口不能和控制台或控制 API 共用')
    }
  }
  const llm = config.llm
  if (!base || !isChatModelId(llm?.model) || !chatOutputTokenField(llm) ||
      (llm?.runtimeEnabled !== undefined && typeof llm.runtimeEnabled !== 'boolean') ||
      (!String(llm?.apiKey || env.BOT_LLM_API_KEY || '').trim() && base && !LOCAL.has(new URL(base).hostname))) jobs.push('填写模型地址、模型名和适用的 API Key，并检查模型高级选项')
  if (llm?.runtimeEnabled !== false) {
    const model = portableModelSettings(llm, env)
    if (llm?.toolApi !== undefined && !capabilityModelRoute(model, 'toolApi')) jobs.push('填写有效的工具模型地址、模型名和对应 API Key')
    if (llm?.visionApi !== undefined && llm.visionApi !== false && !capabilityModelRoute(model, 'visionApi')) jobs.push('填写有效的看图模型地址、模型名和对应 API Key')
  }
  if (!/^[a-f0-9]{64}$/u.test(config.webui?.controlToken || '')) jobs.push('生成本机控制令牌')
  return jobs
}
export function installOperatorSettings(value) {
  const groups = groupIds(value?.allowedGroups)
  if (!optionalId(value?.ownerUid) || !optionalId(value?.botUid) || (value.ownerUid && value.ownerUid === value.botUid) ||
      value.privateScope === 'owner' && !value.ownerUid) throw Error('管理者和机器人可留空；固定时须为不同的 QQ 号。仅管理者私聊需要管理者号。')
  if (!groups || !PRIVATE_SCOPES.includes(value.privateScope) || !['joined','selected'].includes(scopeOf(value))) throw Error('群和私聊范围无效。')
  const wsUrl = gatewayUrl(value.wsUrl)
  if (!wsUrl) throw Error('NapCat 地址须为本机 ws:// 或受保护的 wss://，不带凭据或查询参数。')
  const token = typeof value.token === 'string' ? value.token.trim() : ''
  if (!isToken(token)) throw Error('NapCat 凭据格式无效。')
  if (value.eventMemory !== undefined && typeof value.eventMemory !== 'boolean') throw Error('事件记忆总开关无效。')
  if (value.operatorConsent !== undefined && typeof value.operatorConsent !== 'boolean') throw Error('记忆统一授权开关无效。')
  if (value.groupMemory !== undefined && typeof value.groupMemory !== 'boolean') throw Error('群记忆开关无效。')
  return { wsUrl, token, installation: { botUid:value.botUid || '', ownerUid:value.ownerUid || '',
    privateScope:value.privateScope, groupScope:scopeOf(value), allowedGroups:groups, ownerMemory:value.ownerMemory === true,
    ...(typeof value.eventMemory === 'boolean' ? { eventMemory:value.eventMemory } : {}),
    ...(typeof value.operatorConsent === 'boolean' ? { operatorConsent:value.operatorConsent } : {}),
    ...(typeof value.groupMemory === 'boolean' ? { groupMemory:value.groupMemory } : {}) } }
}
export function releaseGroupAllowed(installation, group, joined = false) {
  const id = String(group || '')
  if (!isQqId(id)) return false
  return scopeOf(installation) === 'joined' ? joined === true : groupIds(installation.allowedGroups)?.includes(id) === true
}
export function permitsPacket(installation, packet, { login, friend = false, joined = false, groupPermitted } = {}) {
  const i = installation || {}
  if (!isQqId(i.botUid) || String(login || '') !== i.botUid || String(packet?.self_id || '') !== i.botUid) return false
  if (packet.message_type === 'group') return typeof groupPermitted === 'boolean' ? groupPermitted && isQqId(String(packet.group_id || '')) : releaseGroupAllowed(i, packet.group_id, joined)
  if (packet.message_type !== 'private' || packet.group_id != null || i.privateScope === 'off') return false
  const peer = String(packet.user_id || '')
  if (!isQqId(peer) || peer === i.botUid || (packet.sender?.user_id != null && String(packet.sender.user_id) !== peer)) return false
  return (i.privateScope === 'owner' || i.privateScope === 'friends') && peer === i.ownerUid || i.privateScope === 'friends' && friend === true
}
export function preparedRelease(home, config, env = process.env, verifiedBot) {
  const marker = releaseMarker(home)
  if (!marker) return null
  const missing = releaseBootIssues(config, env)
  if (missing.length) throw Error('还不能启动机器人：' + missing.join('；'))
  const channel = readQqRegistry(config).active
  config = oneBotBootConfig(config, channel)
  verifiedBot ??= channel.expectedBot
  const raw = config.installation
  if (!isQqId(verifiedBot) || raw.botUid && raw.botUid !== verifiedBot) throw Error('NapCat 登录账号尚未确认，或不符合手动绑定。')
  if (raw.ownerUid === verifiedBot) throw Error('管理者号不能等于已登录的机器人 QQ。')
  const i = { ...raw, botUid:verifiedBot, ownerUid:raw.ownerUid || '', groupScope:scopeOf(raw) }
  const profile = readInstallCard(home,i.profile), names = cardIdentity(profile)
  const table = readRoleTable(home,i.profile,marker)
  if (table?.bundled) {
    const generic = readJson(join(home,'config.portable.example.json'))
    config = applyAtoriDefaults(config,table.metadata.preset,generic)
  }
  const llm = portableModelSettings(config.llm,env)
  const p = installStatePaths(home, i), gateway = gatewayUrl(config.napcat.wsUrl)
  const runtimeModel = runtimeModelProfile(llm)
  const native = runtimeModel?.verifiedMode === RUNTIME_NATIVE_THINKING
  const settings = Object.freeze({ ...i, allowedGroups: Object.freeze(groupIds(i.allowedGroups)) })
  const policy = readReleaseRosterPolicy(p, settings, raw.botUid === verifiedBot ? config : {})
  // This switch only enables the entry. It must never change per-peer consent or stored records.
  const memoryEntryOn = i.eventMemory !== false
  const ownerMemory = memoryEntryOn && !!i.ownerUid && i.ownerMemory === true
  const eventMemory = memoryEntryOn && (i.eventMemory === true || ownerMemory)
  // 统一授权默认开：一次开关覆盖情绪、海马体和所有私聊事件记忆。
  const operatorConsent = eventMemory && i.operatorConsent !== false
  const operatorGroupMemory = operatorConsent && i.groupMemory !== false
  const media = normalizeMediaBindings(config.media,config.vision)
  const t = media.tts
  const voiceBound = t.enabled && !!t.baseUrl && (t.protocol==='gpt-sovits-v2'
    ? !!(t.referenceDir && t.referenceAudio && t.textLang && t.promptLang) : t.protocol==='bridge' && !!t.outputDir)
  const cfg = {
    ...config, installation: settings, owners: i.ownerUid ? [i.ownerUid] : [],
    napcat: { ...config.napcat, wsUrl: gateway },
    llm,
    groups: { ...config.groups, allow: [...settings.allowedGroups], muted:policy.groups },
    friends: { ...config.friends, muted:policy.friends },
    reply: { ...config.reply, private: i.privateScope !== 'off', privateFriendsOnly: true, groupIds: [], contextOnStart: 0 },
    addressing: { ...config.addressing, clean: table?.bundled ? config.addressing?.clean === true : true },
    atoriRuntime: { mode: runtimeModel ? 'owner-private' : 'off', ownerUid: i.ownerUid, botUid: i.botUid,
      verifiedMode: runtimeModel?.verifiedMode || '', endpoint: runtimeModel?.endpoint || '',
      scopedText: { privateChatMode: i.privateScope === 'off' ? 'off' : 'allowed-private', groupStage: true, groupMode: 'allowed-groups' } },
    hippocampusShadow: { ...config.hippocampusShadow, enabled: ownerMemory, dbPath: ownerMemory ? p.hippocampus : '',
      recallEnabled: ownerMemory && config.hippocampusShadow?.recallEnabled !== false,
      timelineInjection: ownerMemory && config.hippocampusShadow?.timelineInjection !== false },
    sceneRecallV2: { ...config.sceneRecallV2, inboundObserve: ownerMemory },
    vision: { ...config.vision, cacheDir: p.cache },
    memory: { ...config.memory, permanentDir: join(p.data, 'knowledge') },
    stickers: { ...config.stickers, activeDir: stickerDirFor(join(p.data, 'stickers'), join(home, 'stickers', '新')), oldDir: join(p.data, 'old-stickers') },
    fileFind: { ...config.fileFind, roots: Array.isArray(config.fileFind?.roots) ? config.fileFind.roots : [] },
    shit: { ...config.shit, script: join(dirname(home), 'tools', 'browser', 'bili-search.mjs') },
    sites: { ...config.sites, browser: { ...config.sites?.browser, script: join(dirname(home), 'tools', 'browser', 'fetch-page.mjs') } },
    pyexec: { ...config.pyexec, enabled: !!i.ownerUid && policy.features.localCode },
    persona: i.profile, personaFiles: table?.routing || { enabled:false },
    // These local bindings come from the operator, not from role files.
    media:config.media || {},
    voice: { ...config.voice, enabled:voiceBound, maxChars:t.maxChars, autoInit:false, lazy:true },
    ear: { ...config.ear, protocol:media.asr.protocol, model:media.asr.model, externalOnly:true,
      enabled:media.asr.enabled && isPortableAsrBound(media.asr) },
  }
  const memory = eventMemory ? { ATRI_PORTABLE_MEMORY: '1', ATRI_PORTABLE_DB: p.portableDb,
    ATRI_PORTABLE_USERS: i.eventMemory === true ? '*' : i.ownerUid, ...(ownerMemory ? { ATRI_PORTABLE_OWNER_FORMAL: '1' } : {}),
    ...(operatorConsent ? { ATRI_PORTABLE_OPERATOR_CONSENT: '1' } : {}),
    ...(operatorGroupMemory ? { ATRI_PORTABLE_GROUP_MEMORY: '1' } : {}) } : {}
  function stickerDirFor(dataDir, packedDir) {
    const images = dir => {
      try {
        return readdirSync(dir, { withFileTypes: true }).filter(e =>
          e.isFile() && !e.name.startsWith('.') && !['manifest.json', 'meta.json'].includes(e.name) &&
          /\.(png|jpe?g|gif|webp)$/i.test(e.name)).map(e => e.name)
      } catch { return [] }
    }
    // 首次运行把包内表情复制到角色目录，之后所有管理操作都写同一个可写目录。
    if (!images(dataDir).length) {
      const packed = images(packedDir)
      if (packed.length) {
        try {
          mkdirSync(dataDir, { recursive: true })
          for (const name of packed) if (!existsSync(join(dataDir, name))) copyFileSync(join(packedDir, name), join(dataDir, name))
        } catch {}
      }
    }
    return images(dataDir).length ? dataDir : (images(packedDir).length ? packedDir : dataDir)
  }
  return Object.freeze({ marker, settings, profile, names, table, paths:p, cfg, native, runtimeModel, rosterPolicy:policy, memory:Object.freeze(memory) })
}
export function byReleaseEnvironment(plan, env = process.env) {
  if (plan) { for (const k of envKeys) delete env[k]; Object.assign(env, plan.memory) }
}
// Fixed sibling temp path, never tear an existing config if the final replacement fails.
export function replaceJson(file, data) {
  const tmp = join(dirname(file), `.portable-${randomUUID()}.tmp`)
  let fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8')
    closeSync(fd); fd = null
    renameSync(tmp, file)
  } catch (error) {
    if (fd !== null) try { closeSync(fd) } catch {}
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}
