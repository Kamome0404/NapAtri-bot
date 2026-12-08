// Finite settings and route vocabulary shared by the installed local console and control host.
import { createHash } from 'node:crypto'
import { normalizeMediaBindings } from './portable-media.mjs'
import { FUNASR_PROTOCOL, FUNASR_MODELS } from './funasr-asr.mjs'
import { DRAW_PROVIDER_IDS } from './portable-drawing.mjs'
import { NOVELAI_DRAWING_MODEL } from './drawing-network-providers.mjs'
export function portableFeatureStamp(install, pid) {
  const values=[install?.key,install?.profile,install?.botUid,install?.ownerUid ?? '',install?.connection?.id,String(pid || '')]
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}
const mediaFields = Object.freeze({
  tts:'enabled protocol baseUrl outputDir melodyDir referenceDir referenceAudio textLang promptLang promptText maxChars timeoutMs',
  asr:'enabled protocol baseUrl model recordDir timeoutMs',ollama:'enabled baseUrl',
  rvc:'enabled root py weights index inputDir ffmpeg vadModel separatorExe separatorModelsDir separatorModel deechoModel demucsPy demucsRepo',
  drawing:'provider enabled sketchEnabled qqReply python modelDir lora inputDir device characterPrompt comfyBaseUrl comfyWorkflowPath comfyInputs comfyOutputNode novelModel',
})
const modelId = /^[a-z0-9][a-z0-9_.:/-]{0,127}$/iu
const record = o => o !== null && typeof o === 'object' && !Array.isArray(o)
const statusGroups = Object.freeze({
  space:{get:['status','works','work','tasks','handbook'],post:['submit','run','resolve','cancel','pause']},
  qzone:{get:['status','archive'],post:['grant','preview','confirm','repair']},
  media:{get:['status','models','rvc-models','rvc-job','rvc-list','artifact'],post:['tts-check','tts-preview','ollama-warm','rvc-start','rvc-cancel','drawing-run','drawing-cancel']},
})
export function portableFeatureRoute(path) {
  const m = /^\/api\/features\/(space|qzone|media)\/([a-z-]+)$/u.exec(path)
  if (!m) return null
  const [,group,name]=m, s=statusGroups[group]
  const method=s.get.includes(name) ? 'GET' : s.post.includes(name) ? 'POST' : ''
  return method ? {group,name,method} : null
}
export function portableModuleView(cfg) {
  const normalized=normalizeMediaBindings(cfg.media,cfg.vision)
  const {promptText,...tts}=normalized.tts
  return {media:{...normalized,tts,ollama:{...normalized.ollama,baseUrl:cfg.media?.ollama?.baseUrl ? normalized.ollama.baseUrl : ''}},
    hasPromptText:!!promptText,vision:{model:String(cfg.vision?.model || ''),fastModel:String(cfg.vision?.fastModel || '')},
    space:{enabled:cfg.space?.enabled!==false,background:cfg.space?.background===true,reminderEnabled:cfg.proactiveV5?.enabled===true}}
}
export function savePortableMediaSettings(cfg, body) {
  if (!record(body) || Object.keys(body).some(k=>!['version','media','vision','clearPromptText','resetSection'].includes(k)) ||
      (body.media!==undefined && !record(body.media)) || (body.vision!==undefined && !record(body.vision)) ||
      (body.clearPromptText!==undefined && typeof body.clearPromptText!=='boolean') ||
      (body.resetSection!==undefined && !Object.hasOwn(mediaFields,body.resetSection))) throw Error('媒体设置格式无效。')
  const media = {...(record(cfg.media) ? cfg.media : {})}, vision={...cfg.vision}
  if (body.resetSection) media[body.resetSection] = {enabled:false}
  const checks=[]
  for (const [kind,patch] of Object.entries(body.media || {})) {
    if (!Object.hasOwn(mediaFields,kind) || !record(patch)) throw Error('不是支持的媒体组件。')
    const row={...(record(media[kind])?media[kind]:{})}
    for (const [key,value] of Object.entries(patch)) {
      if (!mediaFields[kind].split(' ').includes(key)) throw Error('媒体组件字段无效。')
      const valid=['enabled','sketchEnabled','qqReply'].includes(key) ? typeof value==='boolean' : key==='comfyInputs' ? record(value) : ['maxChars','timeoutMs'].includes(key) ? Number.isSafeInteger(value) :
        typeof value==='string' && value.length <= (key==='promptText'?500:1024)
      if (!valid) throw Error('媒体组件字段的类型或长度无效。')
      if (kind==='drawing' && key==='provider' && !DRAW_PROVIDER_IDS.includes(value)) throw Error('请选择候选支持的绘图后端。')
      if (kind==='drawing' && key==='novelModel' && value && value!==NOVELAI_DRAWING_MODEL) throw Error('当前仅接入 NovelAI Diffusion Anime V3。')
      if (kind==='drawing' && key==='device' && !['cuda','cpu'].includes(value)) throw Error('请选择 CUDA 或 CPU。')
      if (key==='protocol' && !(kind==='asr' ? ['bridge',FUNASR_PROTOCOL] : ['bridge','gpt-sovits-v2']).includes(value)) {
        throw Error(kind==='asr' ? '请选择支持的 ASR 协议。' : '请选择有效的语音合成协议。')
      }
      if (kind==='asr' && key==='model' && value!=='' && !FUNASR_MODELS.includes(value)) throw Error('FunASR 当前只支持 sensevoice。')
      if (key==='promptText' && !value.trim() && !body.clearPromptText) continue
      if (key==='baseUrl' && kind==='ollama' && !value.trim()) delete row.baseUrl
      else row[key]=typeof value==='string'?value.trim():value
      checks.push([kind,key,value])
    }
    media[kind]=row
  }
  if (body.clearPromptText) media.tts={...media.tts,promptText:''}
  for (const [k,v] of Object.entries(body.vision || {})) {
    if (!['model','fastModel'].includes(k) || typeof v!=='string' || !modelId.test(v.trim())) throw Error('视觉主模型和轻量模型名称无效。')
    vision[k]=v.trim()
  }
  const normalized=normalizeMediaBindings(media,vision)
  if (body.media?.asr && normalized.asr.enabled && normalized.asr.protocol===FUNASR_PROTOCOL && !normalized.asr.model) {
    throw Error('启用 FunASR 前请选择模型 sensevoice。')
  }
  for (const [kind,key,value] of checks) {
    if (kind==='drawing' && key==='comfyInputs' && !normalized.drawing.comfyInputs) throw Error('ComfyUI 至少需有效 prompt 节点；其他可选输入必须映射到固定节点字段。')
    if (typeof value==='number' && normalized[kind][key]!==value) throw Error('输入数值超出了媒体范围。')
    if (typeof value==='string' && value.trim() && !(key==='promptText'&&body.clearPromptText) && !normalized[kind][key]) {
      throw Error(`无效媒体设置：${kind}.${key}；只接受适配器支持的本机地址、路径或选项。`)
    }
  }
  return {...cfg,media,vision}
}
export function savePortableSpaceSettings(cfg, body) {
  if (!record(body) || !record(body.space) || Object.keys(body).some(k=>!['version','space'].includes(k)) ||
      Object.entries(body.space).some(([k,v])=>!['enabled','background','reminderEnabled'].includes(k) || typeof v!=='boolean')) {
    throw Error('本机空间与提醒只接受独立的布尔开关。')
  }
  const {reminderEnabled,...patch}=body.space
  return {...cfg,space:{...cfg.space,...patch},...(typeof reminderEnabled==='boolean'?{proactiveV5:{...cfg.proactiveV5,enabled:reminderEnabled}}:{})}
}
