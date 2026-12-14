// Project the actual Atri behavior defaults, not the source installation identity.
// Every source setting receives a disposition; neither role import nor this
// preset can grant tool/transport authority or redirect the configured model.
const ROLE = new Set(['llm','reply','memoryTurns','ownerFloor','search','vision','timeGate','link','duel','stickers','human','fileRead',
  'quality','learning','fileFind','sites','warmth','shit','selfReview','humanize','affinity','memory','tone','private','voice','groups',
  'special','poke','qzone','autonomy','memes','agency','innerlife','space','pyexec','ear','proactiveGate','preferenceMining','fork',
  'projects','slang','emotionState','closure','addressing','privateAutonomy','autobio','hippocampusShadow','experiencePlan','sceneRecallV2'])
const BINDINGS = new Set(['llm.baseUrl','llm.apiKey','llm.model','llm.maxTokenField','llm.runtimeEnabled','llm.toolApi','llm.visionApi',
  'reply.groupIds','reply.groupMaxPer10Min','duel.opponents','stickers.learnFrom',
  'vision.baseUrl','vision.pythonPath','vision.cacheDir','vision.ollamaExe','vision.ollamaModels','vision.healthUrl','voice.py','voice.script',
  'voice.cwd','voice.archiveDir','voice.serverUrl','voice.serverPy','voice.serverScript','ear.url','ear.script','ear.py','ear.cwd','fileRead.allowDirs',
  'fileRead.materialsDir','fileFind.roots','sites.browser.script','learning.notesDir','shit.script','memory.permanentDir','qzone.recordFile',
  'pyexec.python','hippocampusShadow.dbPath','special.list','special.levels','groups.muted'])
const GATES = new Set(['reply.private','reply.privateFriendsOnly','reply.contextOnStart','groups.separateMemory','voice.enabled','voice.autoInit',
  'vision.voiceExclusive','vision.autoStart','private.proactive','privateAutonomy.enabled','qzone.enabled','pyexec.enabled','ear.enabled',
  'poke.enabled','poke.pokeBack','space.background','memory.enabled','memory.permanent','memory.privateFacts','warmth.groupSpeak','autonomy.groupSpeak',
  'hippocampusShadow.enabled','hippocampusShadow.recallEnabled','hippocampusShadow.timelineInjection','sceneRecallV2.inboundObserve','sceneRecallV2.modelReplyAuthorized',
  'sceneRecallV2.privateReply','stickers.learn'])
const IDENTITY = new Set(['napcat','webui','owners','aiAccounts','favor','friends','atoriRuntime','autonomySend'])
const META = new Set(['persona','personaFiles'])
const unsafe = new Set(['__proto__','prototype','constructor'])
const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const own = (x,k) => x != null && Object.hasOwn(x,k)
const same = (x,y) => JSON.stringify(x) === JSON.stringify(y)
const noteKey = name => name.startsWith('_') || /^(?:note|notes|baselineNote)$/iu.test(name)
// Budget names such as maxTokens and ownerTokens are behavior, not secrets.
const redactKey = name => /(?:password|secret|api[-_]?key|credential|ownerUid|botUid|selfId)|^(?:token|authorization)$|(?:access|auth|refresh|control|api|ws|session|bearer)[-_]?token/iu.test(name)
const machineValue = value => typeof value === 'string' && (/\b[A-Z]:[/\\]|\\\\[^\s\\]|\b(?:127\.0\.0\.1|localhost)(?=[:/]|$)|\b[1-9]\d{8,19}\b/iu.test(value))
const admissible = value => value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
  || typeof value === 'string' && value.length <= 4600 && !machineValue(value) || Array.isArray(value) && value.length <= 350 && value.every(admissible)
function put(obj, keys, value) {
  let p = obj
  for (const k of keys.slice(0,-1)) p = p[k] ??= {}
  p[keys.at(-1)] = structuredClone(value)
}
export function projectAtoriConfig(config) {
  const preset = {}, dispositions = []
  const walk = (value, parts) => {
    const root = parts[0], name = parts.at(-1), path = parts.join('.')
    let kind = ''
    if (unsafe.has(name) || redactKey(name) || IDENTITY.has(root)) kind = '安装/账号/凭据重新配置'
    else if (META.has(root)) kind = '由人设方案单独保留'
    else if (noteKey(name)) kind = '配置说明注释，不参与运行'
    else if (BINDINGS.has(path)) kind = '设备、角色资料路径或本机关系绑定，重新配置'
    else if (GATES.has(path)) kind = '由新安装验证、独立授权或可用依赖决定'
    else if (!ROLE.has(root)) kind = '未识别或非角色运行设置，不自动移植'
    if (kind) { dispositions.push({ path,kind }); return }
    if (isObj(value)) { for (const [k,v] of Object.entries(value)) walk(v,[...parts,k]); return }
    if (!admissible(value)) { dispositions.push({ path,kind:'包含本机引用/不可移植值，重新配置' }); return }
    put(preset,parts,value)
    dispositions.push({ path,kind:'角色默认值保留' })
  }
  for (const [key, value] of Object.entries(config)) walk(value,[key])
  return { preset, dispositions }
}

// A role preset gives the defaults. An explicit operator setting differing from
// the install template stays explicit. Fresh installs get the actual role defaults.
export function applyAtoriDefaults(raw, preset, template = {}) {
  const verified = projectAtoriConfig(preset || {}).preset
  const walk = (user, role, generic) => {
    const out = isObj(user) ? { ...user } : {}
    for (const [key,value] of Object.entries(role)) {
      if (isObj(value)) out[key] = walk(out[key],value,generic?.[key])
      else if (!own(out,key) || same(out[key],generic?.[key])) out[key] = structuredClone(value)
    }
    return out
  }
  return walk(raw,verified,template)
}
