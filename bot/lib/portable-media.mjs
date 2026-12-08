// Installation media connector. Engines stay external; construction never starts them or opens a connection.
import { randomUUID } from 'node:crypto'
import { spawn as launch } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEars } from './ears.mjs'
import { FUNASR_MODELS, FUNASR_PROTOCOL } from './funasr-asr.mjs'
import { createPortableOllama } from './ollama-ops.mjs'
import { createVoiceTts } from './voice-tts.mjs'
import { createPortableDrawing, normalizeDrawingBinding } from './portable-drawing.mjs'
import { createDrawingNetworkProviders } from './drawing-network-providers.mjs'

const limits = Object.freeze({tts:32*1024*1024,reference:16*1024*1024,asr:16*1024*1024,rvc:64*1024*1024,song:128*1024*1024})
const runnerFile = fileURLToPath(new URL('../tools/rvc_fixed.py', import.meta.url))
const rvcWorker = fileURLToPath(new URL('../tools/rvc_workflow.py', import.meta.url))
const rvcEngine = 'RVC 2.3.260718 官方 VC'
const rvcEngineFiles = ['configs/config.py','infer/vc/modules.py','infer/hubert.py',
  'assets/hubert_base/config.json','assets/hubert_base/preprocessor_config.json']
const hubertModels = ['assets/hubert_base/model.safetensors','assets/hubert_base/pytorch_model.bin']
const modelName = /^[\p{L}\p{N}_][\p{L}\p{N}_ .()-]{0,112}\.(?:pth|ckpt|onnx|th)$/iu
const songType = /\.(?:mp3|wav|flac|m4a|ogg)$/iu
const artifactName = /^(tts|rvc)-([a-f0-9]{32})$/u
const language = /^(?:zh|en|ja|yue|ko|auto|auto_yue|all_zh|all_ja|all_yue|all_ko)$/u
const nativeTts = 'gpt-sovits-v2'
const states = Object.freeze({disabled:'未启用',unbound:'尚未绑定有效本机地址或目录',offline:'外部服务不可达',
  'invalid-reference':'参考 WAV 不存在、无效或不在授权的本机目录内',
  'incompatible-api':'指定端口没有可确认的 GPT-SoVITS 原生 POST /tts；请核对使用的是 api_v2.py',
  'api-ready':'已识别原生 GPT-SoVITS API；未确认声模加载或试听效果',
  'not-loaded':'服务在线，模型尚未加载','missing-dependency':'外部组件或授权本机资料缺失',
  'no-local-storage':'当前安装尚不能写入自己的媒体目录',ready:'已就绪',busy:'有一项本地操作正在执行',closed:'当前安装已停止'})
const shortId = () => randomUUID().replace(/-/g, '')
const object = x => x && typeof x === 'object' && !Array.isArray(x) ? x : {}
const lowerPath = x => process.platform === 'win32' ? x.toLowerCase() : x

// No API paths, credentials, redirects, or non-loopback addresses. Normalize localhost to a literal.
export function localMediaBase(raw) {
  if (typeof raw !== 'string' || raw.length > 200) return ''
  const m = /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?\/?$/iu.exec(raw.trim())
  if (!m || (m[3] !== undefined && !(Number(m[3]) >= 1 && Number(m[3]) <= 65535))) return ''
  try { return new URL(`${m[1].toLowerCase()}://${m[2].toLowerCase() === 'localhost' ? '127.0.0.1' : m[2]}${m[3] ? ':' + m[3] : ''}`).origin }
  catch { return '' }
}

function localPath(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x1f]/u.test(value)) return ''
  const p = value.trim()
  const local = process.platform === 'win32' ? /^[a-z]:[\\/][^:*?"<>|]*$/iu.test(p) : /^\/(?!\/)/u.test(p)
  return local && isAbsolute(p) ? resolve(p) : ''
}
function number(value, fallback, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback
}
function weight(value) { return typeof value === 'string' && modelName.test(value) ? value : '' }

// Binding data comes from the local operator, not from roles/messages. Pure and serializable.
export function normalizeMediaBindings(raw, vision = {}) {
  const source = object(raw), legacy = object(vision), t = object(source.tts), a = object(source.asr), r = object(source.rvc), o = object(source.ollama)
  const rvcPaths = ['root','py','weights','index','inputDir','ffmpeg','vadModel','separatorExe','separatorModelsDir','demucsPy','demucsRepo']
  const ttsProtocol = t.protocol == null || t.protocol === '' || t.protocol === 'bridge' ? 'bridge' : t.protocol === nativeTts ? nativeTts : ''
  const lang = value => value == null || value === '' ? 'zh' : typeof value === 'string' && language.test(value) ? value : ''
  const promptText = typeof t.promptText === 'string' && t.promptText.length <= 500 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(t.promptText)
    ? t.promptText.trim() : ''
  return Object.freeze({
    tts:Object.freeze({enabled:t.enabled === true,protocol:ttsProtocol,baseUrl:localMediaBase(t.baseUrl),outputDir:localPath(t.outputDir),melodyDir:localPath(t.melodyDir),
      referenceDir:localPath(t.referenceDir),referenceAudio:localPath(t.referenceAudio),textLang:lang(t.textLang),promptLang:lang(t.promptLang),promptText,
      maxChars:Math.floor(number(t.maxChars,80,1,80)),timeoutMs:Math.floor(number(t.timeoutMs,180_000,1000,180_000))}),
    asr:Object.freeze({enabled:a.enabled === true,baseUrl:localMediaBase(a.baseUrl),recordDir:localPath(a.recordDir),
      protocol:!Object.hasOwn(a,'protocol') ? 'bridge' : a.protocol==='bridge' || a.protocol===FUNASR_PROTOCOL ? a.protocol : '',
      model:FUNASR_MODELS.includes(a.model) ? a.model : '',
      timeoutMs:Math.floor(number(a.timeoutMs,120_000,1000,120_000))}),
    rvc:Object.freeze({enabled:r.enabled === true,...Object.fromEntries(rvcPaths.map(k=>[k,localPath(r[k])])),
      separatorModel:weight(r.separatorModel),deechoModel:weight(r.deechoModel)}),
    drawing:normalizeDrawingBinding(source.drawing),
    ollama:Object.freeze({enabled:o.enabled !== false && legacy.enabled !== false,
      baseUrl:localMediaBase(o.baseUrl ?? legacy.baseUrl ?? 'http://127.0.0.1:11434')}),
  })
}

// Uses a normalized ASR binding; an empty protocol cannot become the legacy bridge.
export function isPortableAsrBound(a) {
  return !!a?.baseUrl && (a.protocol==='bridge' || a.protocol===FUNASR_PROTOCOL && FUNASR_MODELS.includes(a.model))
}

function checked(p, kind) {
  if (!p) return null
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink() || !(kind === 'dir' ? st.isDirectory() : st.isFile())) return null
    return {path:realpathSync(p),st}
  } catch { return null }
}
function within(root, file) {
  if (!root || !file) return false
  const r = relative(lowerPath(root), lowerPath(file))
  return !!r && !isAbsolute(r) && !r.split(/[\\/]/u).includes('..')
}
function externalFile(root, input, cap) {
  const base = checked(root,'dir'), file = checked(localPath(input),'file')
  if (!base || !file || !within(base.path,file.path) || !file.st.size || file.st.size > cap) return null
  return file
}
function checkedBytes(file, limit) {
  if (!file || file.st.size > limit) return null
  let fd
  try {
    fd = openSync(file.path,'r')
    const st = fstatSync(fd)
    if (!st.isFile() || st.dev !== file.st.dev || st.ino !== file.st.ino || st.size !== file.st.size || st.size > limit) return null
    const bytes = Buffer.alloc(st.size)
    for (let offset=0; offset<bytes.length;) {
      const n = readSync(fd,bytes,offset,bytes.length-offset,offset)
      if (!n) return null
      offset += n
    }
    return bytes
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}
function isWav(bytes) {
  if (!bytes || bytes.length < 44 || bytes.toString('ascii',0,4) !== 'RIFF' || bytes.toString('ascii',8,12) !== 'WAVE') return false
  const end = bytes.readUInt32LE(4) + 8
  if (end > bytes.length) return false
  let fmt = false
  for (let pos=12;pos+8<=end;) {
    const tag = bytes.toString('ascii',pos,pos+4), size = bytes.readUInt32LE(pos+4), next = pos+8+size
    if (next > end) return false
    if (tag === 'fmt ') fmt = size >= 16
    if (tag === 'data' && fmt && size > 0) return true
    pos = next + (size & 1)
  }
  return false
}
function isNativeReferenceWave(bytes) {
  if (!isWav(bytes) || bytes.readUInt32LE(4)+8!==bytes.length) return false
  let fmt
  for (let pos=12;pos+8<=bytes.length;) {
    const tag = bytes.toString('ascii',pos,pos+4), size = bytes.readUInt32LE(pos+4), start = pos+8
    if (start+size>bytes.length) return false
    if (tag==='fmt ' && size>=16) {
      const encoding=bytes.readUInt16LE(start), channels=bytes.readUInt16LE(start+2), rate=bytes.readUInt32LE(start+4)
      const align=bytes.readUInt16LE(start+12), bits=bytes.readUInt16LE(start+14)
      if (encoding!==1 || channels<1 || channels>2 || rate<8000 || rate>192000 || ![16,24,32].includes(bits) || align!==channels*(bits/8)) return false
      fmt={rate,align}
    }
    if (tag==='data') return !!fmt && size%fmt.align===0 && size>=fmt.rate*fmt.align*3 && size<=fmt.rate*fmt.align*10
    pos=start+size+(size&1)
  }
  return false
}
function isMp3(bytes) {
  return !!bytes && bytes.length >= 16 && (bytes.toString('ascii',0,3)==='ID3' || (bytes[0]===0xff && (bytes[1]&0xe0)===0xe0))
}
function boundedWavPayload(audio) {
  const encoded = audio?.b64
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > 4*Math.ceil(limits.asr/3) ||
      encoded.length%4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return null
  const bytes = Buffer.from(encoded,'base64')
  return bytes.length <= limits.asr && isWav(bytes) ? {b64:encoded,ext:'.wav'} : null
}

// Refuse symlink/junction ancestry for installation-owned writable media paths.
function ownDir(path, create = false) {
  if (!path) return ''
  const parent = dirname(path)
  if (parent !== path && !ownDir(parent,create)) return ''
  try {
    let c = checked(path,'dir')
    if (!c && create && parent !== path) {
      try { mkdirSync(path) } catch (e) { if (e.code !== 'EEXIST') throw e }
      c = checked(path,'dir')
    }
    return c && lowerPath(c.path) === lowerPath(path) ? c.path : ''
  } catch { return '' }
}
function mediaStatus(state, extra = {}) {
  return {ok:state === 'ready', state, reason:states[state] || state,...extra}
}

function createStore(dataDir) {
  const base = localPath(dataDir), root = base && join(base,'media'), assets = root && join(root,'artifacts')
  const getArtifact = (id, kind) => {
    const m = typeof id === 'string' && artifactName.exec(id)
    if (!m || kind && m[1] !== kind) return null
    const dir = ownDir(assets), ext = m[1] === 'tts' ? '.wav' : '.mp3'
    if (!dir) return null
    const f = externalFile(dir,join(dir,id+ext),limits[m[1]])
    return f && f.st.nlink === 1 && lowerPath(f.path) === lowerPath(join(dir,id+ext))
      ? {id,file:f.path,size:f.st.size,mtime:f.st.mtimeMs,contentType:m[1]==='tts'?'audio/wav':'audio/mpeg'} : null
  }
  const artifactIdForFile = file => {
    const p = localPath(file)
    if (!p) return ''
    const id = basename(p,extname(p)), entry = getArtifact(id)
    return entry && lowerPath(entry.file) === lowerPath(p) ? id : ''
  }
  const put = (type, bytes) => {
    if (!(type==='tts' ? isWav(bytes) : isMp3(bytes)) || bytes.length>limits[type]) return null
    const dir = ownDir(assets,true)
    if (!dir) return null
    const id = type+'-'+shortId()
    try { writeFileSync(join(dir,id+(type==='tts'?'.wav':'.mp3')),bytes,{flag:'wx',mode:0o600}) } catch { return null }
    return getArtifact(id,type)
  }
  const listArtifacts = (kind,limit = 40) => {
    const dir = ownDir(assets)
    if (!dir || !['tts','rvc'].includes(kind)) return []
    try {
      const entries = readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile() && !e.isSymbolicLink() && e.name.startsWith(kind+'-')).slice(0,2000)
      return entries.map(e=>getArtifact(basename(e.name,extname(e.name)),kind)).filter(Boolean).sort((a,b)=>b.mtime-a.mtime)
        .slice(0,Math.floor(number(limit,40,1,100))).map(({id,size,mtime})=>({id,artifactId:id,size,mtime}))
    } catch { return [] }
  }
  return {root,getArtifact,artifactIdForFile,listArtifacts,put}
}

async function boundedResponse(response, types, max, signal) {
  const type = response?.headers?.get('content-type')?.split(';',1)[0].trim().toLowerCase()
  const len = response?.headers?.get('content-length')
  if (!response?.ok || response.redirected || !response.body || !types.includes(type) ||
      (len != null && (!/^\d+$/u.test(len) || +len <= 0 || +len > max))) {
    void response?.body?.cancel().catch(()=>{})
    return null
  }
  const reader = response.body.getReader(), chunks = []
  let size = 0, finished = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const {done,value} = await reader.read()
      signal.throwIfAborted()
      if (done) {
        finished = true
        return size && (len == null || size===+len) ? Buffer.concat(chunks,size) : null
      }
      if (!(value instanceof Uint8Array) || value.byteLength > max-size) return null
      size += value.byteLength; chunks.push(Buffer.from(value))
    }
  } catch { return null }
  finally { if (!finished) void reader.cancel().catch(()=>{}); reader.releaseLock() }
}

// Upstream GPT-SoVITS tag 20250422v4, api_v2.py: FastAPI TTS_Request and audio/wav response.
const nativeFields = ['text','text_lang','ref_audio_path','prompt_text','prompt_lang','media_type','streaming_mode']
function isNativeTtsSchema(data) {
  if (typeof data?.openapi!=='string' || !/^3\.[01]\./u.test(data.openapi)) return false
  const schema = data.paths?.['/tts']?.post?.requestBody?.content?.['application/json']?.schema
  const ref = typeof schema?.$ref==='string' && /^#\/components\/schemas\/([A-Za-z][A-Za-z0-9_.-]{0,99})$/u.exec(schema.$ref)
  const shapes = object(data.components?.schemas)
  const properties = object(ref && Object.hasOwn(shapes,ref[1]) ? shapes[ref[1]]?.properties : schema?.properties)
  return nativeFields.every(k=>Object.hasOwn(properties,k))
}

function createNativeVoiceTts({binding:t, store, request, isClosed, rvcBusy, beginVoice}) {
  let pending = false
  const configured = () => !!(t.baseUrl && t.referenceDir && t.referenceAudio && t.textLang && t.promptLang)
  const readReference = () => {
    if (extname(t.referenceAudio).toLowerCase()!=='.wav') return null
    const file = externalFile(t.referenceDir,t.referenceAudio,limits.reference)
    return file?.st.nlink===1 && isNativeReferenceWave(checkedBytes(file,limits.reference)) ? file : null
  }
  const initialState = () => isClosed() ? 'closed' : !t.enabled ? 'disabled' : !configured() ? 'unbound' :
    !store.root ? 'no-local-storage' : ''
  const checkApi = async (ms=3000) => {
    let response
    const signal = AbortSignal.timeout(Math.max(1,Math.min(3000,Math.ceil(ms))))
    try {
      response = await request(t.baseUrl+'/openapi.json',{method:'GET',redirect:'error',signal,headers:{accept:'application/json'}})
      const bytes = await boundedResponse(response,['application/json'],512*1024,signal)
      return bytes && isNativeTtsSchema(JSON.parse(bytes.toString('utf8'))) ? 'api-ready' : 'incompatible-api'
    } catch { return response ? 'incompatible-api' : 'offline' }
  }
  async function status(ms=3000) {
    const state = initialState() || (!readReference() ? 'invalid-reference' : await checkApi(number(ms,3000,1,180_000)))
    return mediaStatus(state,{protocol:nativeTts,ok:state==='api-ready',enabled:t.enabled,alive:['api-ready','incompatible-api'].includes(state),
      loaded:false,loadedKnown:false,loading:false})
  }
  const configuredHealth = async ms => (await status(ms)).state==='api-ready'
  async function probeVoice() { const h=await status(); return h.ok ? h : null }
  async function voiceServerInit() {
    const h = await status()
    return {ok:h.ok,loaded:false,loadedKnown:false,msg:h.reason}
  }
  const cleanVoiceSayText = text => [...String(text??'').replace(/<sticker:[^>]*>/gu,'').trim()].slice(0,t.maxChars).join('')
  async function say(text,_emotion='',{automatic=false,budgetMs,timeoutMs}={}) {
    const cleaned = cleanVoiceSayText(text)
    if (!cleaned || initialState() || pending || rvcBusy()) return ''
    const budget = Math.min(t.timeoutMs,automatic?60_000:180_000,number(budgetMs ?? timeoutMs,180_000,1,180_000))
    const until = performance.now()+budget
    pending = true
    const release = beginVoice()
    try {
      const ref = readReference()
      if (!ref || await checkApi(Math.max(1,until-performance.now()))!=='api-ready' || initialState()) return ''
      const current = readReference()
      const ms = Math.floor(until-performance.now())
      if (!current || ref.path!==current.path || ref.st.ino!==current.st.ino || ref.st.dev!==current.st.dev ||
          ref.st.mtimeMs!==current.st.mtimeMs || ref.st.size!==current.st.size || ms<=0) return ''
      const signal = AbortSignal.timeout(ms)
      const response = await request(t.baseUrl+'/tts',{method:'POST',redirect:'error',signal,
        headers:{'content-type':'application/json',accept:'audio/wav'},body:JSON.stringify({text:cleaned,text_lang:t.textLang,
          ref_audio_path:current.path,prompt_lang:t.promptLang,prompt_text:t.promptText,media_type:'wav',streaming_mode:false})})
      const bytes = await boundedResponse(response,['audio/wav','audio/x-wav'],limits.tts,signal)
      if (isClosed() || performance.now()>=until || !isWav(bytes) || bytes.readUInt32LE(4)+8!==bytes.length) return ''
      return store.put('tts',bytes)?.file || ''
    } catch { return '' }
    finally { release(); pending=false }
  }
  return {status,probeVoice,voiceServerAlive:configuredHealth,voiceServerInit,startVoiceServer:configuredHealth,
    voiceServiceSay:say,synthVoice:say,cleanVoiceSayText,waitVoiceReady:configuredHealth,ensureVoiceReady:configuredHealth}
}

function createRvcConnector(binding, store, spawn, voiceBusy) {
  const jobs = new Map(), state = {current:'',jobs}
  let active, closed = false
  function separatorPaths() {
    const uv = checked(binding.separatorExe,'file') && externalFile(binding.separatorModelsDir,join(binding.separatorModelsDir,binding.separatorModel),Infinity)
    const de = uv && binding.deechoModel && externalFile(binding.separatorModelsDir,join(binding.separatorModelsDir,binding.deechoModel),Infinity)
    const demPy = checked(binding.demucsPy,'file'), demRepo = checked(binding.demucsRepo,'dir')
    return {uv:!!uv && (!binding.deechoModel || !!de),dem:!!demPy && !!demRepo}
  }
  function rvcModels() {
    if (!binding.enabled || !checked(binding.weights,'dir')) return []
    try { return readdirSync(binding.weights).filter(f=>f.toLowerCase().endsWith('.pth') && weight(f) && externalFile(binding.weights,join(binding.weights,f),Infinity)).sort().slice(0,200) }
    catch { return [] }
  }
  function status() {
    const models = rvcModels(), extra = {enabled:binding.enabled,models,busy:!!active,engine:rvcEngine,methods:[]}
    if (closed) return mediaStatus('closed',extra)
    if (!binding.enabled) return mediaStatus('disabled',extra)
    if (!store.root) return mediaStatus('no-local-storage',extra)
    const missing = []
    for (const k of ['root','weights','inputDir']) if (!checked(binding[k],'dir')) missing.push(k)
    for (const k of ['py','ffmpeg','index','vadModel']) if (!checked(binding[k],'file')) missing.push(k)
    if (binding.ffmpeg && !/^ffmpeg(?:\.exe)?$/iu.test(basename(binding.ffmpeg))) missing.push('请指定上游可按固定名称找到的 ffmpeg.exe')
    if (!checked(runnerFile,'file') || !checked(rvcWorker,'file')) missing.push('NapAtri RVC 驱动及配套缺失')
    const existsEngineFile = name => !!externalFile(binding.root,join(binding.root,name),Infinity)
    missing.push(...rvcEngineFiles.filter(name=>!existsEngineFile(name)))
    if (!hubertModels.some(existsEngineFile)) missing.push('assets/hubert_base/model.safetensors 或 pytorch_model.bin')
    const idx = checked(binding.index,'file')
    if (idx && (!idx.path.toLowerCase().endsWith('.index') || idx.path.includes('trained'))) missing.push('请选择原样传给官方 VC 的 added_*.index（路径不含 trained）')
    const {uv,dem} = separatorPaths()
    if (!uv && !dem) missing.push('separatorOrDemucs')
    if (!models.length) missing.push('weightsModel')
    const methods = existsEngineFile('assets/rmvpe/rmvpe.pt') ? ['rmvpe','pm'] : ['pm']
    return mediaStatus(missing.length?'missing-dependency':active?'busy':'ready',{...extra,methods,missing,
      ...(missing.length ? {reason:'官方 RVC 整曲接入缺项：'+missing.join('、')} : {})})
  }
  function rvcView(job) {
    if (typeof job === 'string') job = jobs.get(job)
    if (!job) return null
    const { id,tag,status,pitch,phase,log,err,artifactId,startedAt,finishedAt } = job
    return {id,tag,status,pitch,phase,log,err,artifactId,startedAt,finishedAt,sec:Math.round(((finishedAt||Date.now())-startedAt)/1000)}
  }
  function rvcStart(raw) {
    const check = status()
    if (!check.ok || voiceBusy()) return {ok:false,state:voiceBusy()?'busy':check.state,msg:voiceBusy()?'本安装的语音正在合成，请稍后再翻唱。':check.reason}
    const b = object(raw), input = externalFile(binding.inputDir,b.song,limits.song), model = weight(b.model)
    if (!input || !songType.test(input.path)) return {ok:false,msg:'请选授权输入目录下的本地音频。'}
    if (!check.models.includes(model)) return {ok:false,msg:'请选择已绑定权重目录中的模型。'}
    const modelFile = externalFile(binding.weights,join(binding.weights,model),Infinity)
    if (!modelFile) return {ok:false,msg:'所选权重已不可用。'}
    const pitch = b.pitch ?? 0, method = b.method ?? 'rmvpe'
    if (!Number.isInteger(pitch) || pitch < -24 || pitch > 24) return {ok:false,msg:'变调范围 -24 到 24。'}
    if (!['rmvpe','pm'].includes(method)) return {ok:false,msg:method==='harvest'?'官方 RVC 2.3 此入口不支持 harvest；请选择 rmvpe 或 pm。':'此入口只支持 rmvpe 或 pm。'}
    if (!check.methods.includes(method)) return {ok:false,msg:'缺 assets/rmvpe/rmvpe.pt；请补齐该模型或明确选择 pm。'}
    const key = shortId(), id = 'job-'+key, cache = ownDir(join(store.root,'rvc-work'),true)
    const jobDir = cache && ownDir(join(cache,id),true)
    if (!jobDir) return {ok:false,state:'no-local-storage',msg:'当前安装不能写入自己的 RVC 工作目录。'}
    const stopFile = join(jobDir,'cancel'), expected = join(jobDir,'result.mp3'), tag = key
    const params = ['-E','-s','-B','-u',runnerFile,'--root',binding.root,'--work',cache,'--out',expected,'--stop-file',stopFile,
      '--ffmpeg',binding.ffmpeg,'--index',binding.index,'--vad-model',binding.vadModel,'--song',input.path,'--model',modelFile.path,
      '--tag',tag,'--reuse','--pitch',String(pitch),'--method',method,'--index-rate',String(number(b.indexRate,.65,0,1)),
      '--protect',String(number(b.protect,.33,0,.5)),'--vocal',String(number(b.vocal,.9,0,2)),'--inst',String(number(b.inst,.95,0,2))]
    const {uv,dem} = separatorPaths()
    if (uv) {
      params.push('--separator-exe',binding.separatorExe,'--separator-models-dir',binding.separatorModelsDir,'--separator-model',binding.separatorModel)
      if (binding.deechoModel) params.push('--deecho-model',binding.deechoModel)
    }
    if (dem) params.push('--demucs-py',binding.demucsPy,'--demucs-repo',binding.demucsRepo)
    for (const [k,j] of jobs) if (j.finishedAt && jobs.size>=40) jobs.delete(k)
    const job = {id,tag,status:'running',pitch,phase:0,log:'已启动本机转换。',err:'',artifactId:'',startedAt:Date.now(),finishedAt:0}
    jobs.set(id,job); state.current=id
    let settle
    const done = new Promise(r=>{settle=r})
    const owner = {job,stopFile,done,stopping:false,requestRejected:false}
    active = owner
    const finish = (status,err = '') => {
      if (active !== owner) return
      job.status=status; job.finishedAt=Date.now(); job.err=err
      active=null; state.current=''; settle()
    }
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|CUDA_PATH(?:_V[0-9_]+)?|CUDA_VISIBLE_DEVICES|USERPROFILE|APPDATA|LOCALAPPDATA|HOME|LANG)$/iu.test(key)))
      const child = spawn(binding.py,params,{cwd:binding.root,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe'],
        env:{...env,PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1',PYTHONUNBUFFERED:'1',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',TMP:jobDir,TEMP:jobDir}})
      child.stdout?.on('data', buf => {
        for (const marker of String(buf).matchAll(/\[([1-6])(?:\.5)?\/6\]/gu)) job.phase = Math.max(job.phase,Number(marker[1]))
        job.log = job.phase ? `本机转换：步骤 ${job.phase}/6` : '本机转换进行中。'
      })
      child.stderr?.resume?.() // Drain output but never expose private paths or model logs to the UI.
      child.once('error',()=>finish('error','不能启动已绑定的 RVC 运行时。'))
      child.once('close',(code)=>{
        if (active !== owner) return
        if (owner.stopping) return finish('cancelled','已取消本安装的任务。')
        if (code !== 0) return finish('error','外部 RVC 转换失败；请核对组件和本机运行环境。')
        const bytes = checkedBytes(externalFile(jobDir,expected,limits.rvc),limits.rvc)
        const artifact = bytes && store.put('rvc',bytes)
        if (!artifact) return finish('error','未生成可验证的本安装 MP3 产物。')
        job.artifactId=artifact.id; job.phase=6; job.log='本机转换产物已核验。'; finish('done')
      })
    } catch { finish('error','不能启动已绑定的 RVC 运行时。') }
    return job.status === 'error' ? {ok:false,msg:job.err,id} : {ok:true,id,tag}
  }
  function cancel(id) {
    if (!active || active.job.id !== id) return false
    if (active.stopping) return true
    try { writeFileSync(active.stopFile,'cancel\n',{flag:'wx',mode:0o600}); active.stopping=true; active.job.status='cancelling'; return true }
    catch { return false }
  }
  async function close(waitMs = 7000) {
    closed = true
    const owner = active
    if (!owner) return true
    if (!cancel(owner.job.id)) return false
    let timer
    try { return await Promise.race([owner.done.then(()=>true),new Promise(r=>{ timer = setTimeout(r,Math.floor(number(waitMs,7000,1,10_000)),false) })]) }
    finally { clearTimeout(timer) }
  }
  return {state,jobs,status,rvcModels,rvcStart,rvcView,cancel,close,list:()=>store.listArtifacts('rvc')}
}

export function createPortableMedia({cfg = {},paths = {},fetchImpl = fetch,spawn = launch,call,log = () => {},drawingProviders} = {}) {
  const bindings = normalizeMediaBindings(cfg.media,cfg.vision), store = createStore(paths.data)
  const lifecycle = new AbortController()
  let closed = false, voiceCalls = 0
  const rvc = createRvcConnector(bindings.rvc,store,spawn,()=>voiceCalls>0)
  const t = bindings.tts, a = bindings.asr, o = bindings.ollama
  const isNative = t.protocol===nativeTts
  const beginVoice = () => {voiceCalls++;return ()=>{voiceCalls--}}
  function bridgeBound() { return !closed && t.protocol==='bridge' && t.enabled && !!t.baseUrl && !!store.root && !!checked(t.outputDir,'dir') }
  const request = (u,opt) => closed ? Promise.reject(new Error('media closed')) : fetchImpl(u,{...opt,
    signal:opt?.signal ? AbortSignal.any([opt.signal,lifecycle.signal]) : lifecycle.signal})
  const voice = isNative ? createNativeVoiceTts({binding:t,store,request,isClosed:()=>closed,rvcBusy:()=>!!rvc.state.current,beginVoice}) : createVoiceTts({
    VOICE:{externalOnly:true,enabled:t.protocol==='bridge' && t.enabled && !!t.baseUrl && !!t.outputDir && !!store.root,
      autoInit:true,serverUrl:t.baseUrl,maxChars:t.maxChars,timeoutMs:t.timeoutMs},
    rvcBusy:()=>!!rvc.state.current,log,fetchImpl:async (u,opt)=>{
      const work = opt?.method === 'POST'
      if (!bridgeBound() || work && rvc.state.current) throw new Error('media unavailable')
      const release = work ? beginVoice() : ()=>{}
      try { const res = await request(u,opt); if (!work) return res
        try { return Response.json(await res.json(),{status:res.status}) } catch { return new Response(null,{status:502}) }
      } finally { release() }
    },stageAudio: (file, at) => {
      if (!bridgeBound() || extname(String(file)).toLowerCase()!=='.wav') return ''
      const found = externalFile(t.outputDir,file,limits.tts)
      if (!found || found.st.mtimeMs < at - 1000) return ''
      const bytes = checkedBytes(found,limits.tts)
      return bytes && store.put('tts',bytes)?.file || ''
    }})
  const {voiceServiceSing,...publicVoice} = voice
  const tts = {...publicVoice,
    async status() {
      if (isNative) return voice.status()
      const flags = {enabled:t.enabled,protocol:t.protocol,loadedKnown:true}
      if (closed) return mediaStatus('closed',flags)
      if (!t.enabled) return mediaStatus('disabled',flags)
      if (!t.protocol || !t.baseUrl || !t.outputDir) return mediaStatus('unbound',flags)
      if (!store.root) return mediaStatus('no-local-storage',flags)
      if (!checked(t.outputDir,'dir')) return mediaStatus('missing-dependency',flags)
      const h = await voice.probeVoice()
      return mediaStatus(!h?'offline':h.loaded!==true?'not-loaded':'ready', {...flags,alive:!!h,loaded:h?.loaded===true,loading:h?.loading===true})
    },
    async preview(text,emotion = 'neutral') {
      if (closed || !t.enabled || !isNative && !bridgeBound() || rvc.state.current) return {ok:false,msg:'本安装的语音暂不可用。'}
      const file = await voice.synthVoice(text,emotion)
      const artifactId = store.artifactIdForFile(file)
      return artifactId ? {ok:true,artifactId} : {ok:false,msg:isNative ? '本次未收到可验证的 WAV；请检查原生 API、声模和所选参考音。' : '未生成本安装可播放的 WAV。'}
    },
    async sing(text,melody) {
      if (!bridgeBound() || !voiceServiceSing || rvc.state.current || typeof text !== 'string' || !text.trim()) return ''
      const ref = externalFile(t.melodyDir,melody,limits.tts)
      if (!ref || !(await voice.ensureVoiceReady(90_000)) || !bridgeBound() || rvc.state.current) return ''
      return voiceServiceSing(text.trim().slice(0,40),ref.path)
    },
  }
  const ear = createEars({cfg:{ear:{enabled:a.enabled&&isPortableAsrBound(a),url:a.baseUrl,externalOnly:true,timeoutMs:a.timeoutMs,
    protocol:a.protocol,model:a.model}},call,log,
    fetchImpl:request, isCurrent:()=>!closed,
    verifiedAudio:(data,acceptFile)=>{
      if (typeof data?.base64 === 'string' || typeof data?.b64 === 'string') return boundedWavPayload({b64:data.base64??data.b64})
      if (!acceptFile || !a.recordDir) return null
      let file = data?.file || data?.path
      if (typeof file !== 'string') return null
      if (file.startsWith('file:///')) try { file = fileURLToPath(file) } catch { return null }
      if (extname(file).toLowerCase()!=='.wav') return null
      const bytes = checkedBytes(externalFile(a.recordDir,file,limits.asr),limits.asr)
      return isWav(bytes) ? {b64:bytes.toString('base64'),ext:'.wav'} : null
    }})
  ear.status = async () => {
    const flags = {enabled:a.enabled,protocol:a.protocol || null}
    if (closed) return mediaStatus('closed',flags)
    if (!a.enabled) return mediaStatus('disabled',flags)
    if (!a.protocol) return mediaStatus('unsupported-protocol',{...flags,reason:'ASR 协议无效，没有回退到旧桥。'})
    if (!a.baseUrl) return mediaStatus('unbound',flags)
    if (!isPortableAsrBound(a)) return mediaStatus('unsupported-model',{...flags,reason:'FunASR 当前只支持明确选择的 sensevoice。'})
    if (a.protocol===FUNASR_PROTOCOL) {
      const h = await ear.nativeStatus()
      const labels = {ready:'原生 FunASR 已报告加载 sensevoice，不代表已经完成听写。',
        'not-loaded':'原生 FunASR 在线，尚未报告加载 sensevoice。',
        'incompatible-api':'服务的 /health 不是已支持的 FunASR 原生格式，没有请求听写。',
        offline:'原生 FunASR 服务不可达。',closed:'当前安装已停止。'}
      const state = h && Object.hasOwn(labels,h.state) ? h.state : 'status-unavailable'
      return mediaStatus(state,{...flags,model:a.model,alive:['ready','not-loaded','incompatible-api'].includes(state),loaded:state==='ready' && h.loaded===true,
        reason:labels[state] || '未确认 FunASR 运行状态，没有验证听写。'})
    }
    const h = await ear.probeEar()
    return mediaStatus(!h?'offline':h.loaded===false?'not-loaded':'ready', {...flags,alive:!!h,loaded:h?.loaded===true})
  }
  const ollama = createPortableOllama({enabled:o.enabled,baseUrl:o.baseUrl,model:cfg.vision?.model,fastModel:cfg.vision?.fastModel,
    timeoutMs:cfg.vision?.timeoutMs,maxSide:cfg.vision?.maxSide,fetchImpl:request,getVision:()=>cfg.vision})
  const providers=drawingProviders ?? createDrawingNetworkProviders(bindings.drawing,{fetchImpl})
  const drawing = createPortableDrawing({binding:bindings.drawing,spaceRoot:paths.space,dataRoot:paths.data,providers,spawnImpl:spawn,fetchImpl,log})
  return Object.freeze({bindings,tts,ear,rvc,ollama,drawing,getArtifact:store.getArtifact,artifactIdForFile:store.artifactIdForFile,listArtifacts:store.listArtifacts,
    async status() {
      const [voice,asr,local] = await Promise.all([tts.status(),ear.status(),ollama.status()])
      return {tts:voice,asr,rvc:rvc.status(),drawing:drawing.status(),ollama:closed?mediaStatus('closed',{enabled:o.enabled}):local}
    },
    async close(waitMs) {
      closed=true;lifecycle.abort()
      const checks=await Promise.allSettled([rvc.close(waitMs),drawing.close(waitMs)])
      return checks.every(r=>r.status==='fulfilled'&&r.value===true)
    },
  })
}
