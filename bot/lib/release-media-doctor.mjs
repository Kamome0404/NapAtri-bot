// Settings doctor: fixed metadata lookups only. No media connector, model
// probe, process, audio read, account state, or derived output directory.
import { lstatSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeMediaBindings, isPortableAsrBound } from './portable-media.mjs'
import { FUNASR_PROTOCOL } from './funasr-asr.mjs'
import { drawingBindingReport } from './portable-drawing.mjs'

export const RELEASE_MEDIA_DOCTOR_PATH = '/api/install/media/diagnostics'
const settings = Object.freeze({ tts:'enabled protocol baseUrl outputDir referenceDir referenceAudio textLang promptLang',
  asr:'enabled protocol baseUrl model recordDir',ollama:'enabled baseUrl',
  rvc:'enabled root py weights index inputDir ffmpeg vadModel separatorExe separatorModelsDir separatorModel deechoModel demucsPy demucsRepo' })
const modelId = /^[a-z0-9][a-z0-9_.:/-]{0,127}$/iu
const engineFiles = ['configs/config.py','infer/vc/modules.py','infer/hubert.py','assets/hubert_base/config.json','assets/hubert_base/preprocessor_config.json']
const hubertFiles = ['assets/hubert_base/model.safetensors','assets/hubert_base/pytorch_model.bin']
const MAX_REFERENCE_BYTES = 16 * 1024 * 1024
const here = dirname(fileURLToPath(import.meta.url))
const fields = (object, keys) => Object.fromEntries(keys.split(' ').filter(k=>Object.hasOwn(object ?? {},k)).map(k=>[k,object[k]]))

// Walk from the volume root, not from the leaf: do not follow a configured
// directory link or a junction part way through a path. No directory listings.
function metadata(path, kind) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null
  const root = parse(path).root
  if (!root || (process.platform === 'win32' && !/^[a-z]:[\\/]$/iu.test(root))) return null
  const parts = relative(root,path).split(/[\\/]/u).filter(Boolean)
  if (parts.length > 64 || parts.some(x=>x==='..' || x==='.' || /[. ]$/u.test(x))) return null
  try {
    let cursor = root, st = lstatSync(cursor)
    if (!st.isDirectory() || st.isSymbolicLink()) return null
    for (const [i,part] of parts.entries()) {
      cursor = join(cursor,part)
      st = lstatSync(cursor)
      if (st.isSymbolicLink() || (i===parts.length-1 && kind==='file' ? !st.isFile() : !st.isDirectory())) return null
    }
    return kind === 'dir' ? st.isDirectory() ? st : null : st.isFile() && st.size > 0 ? st : null
  } catch { return null }
}
const file = p => !!metadata(p,'file')
const directory = p => !!metadata(p,'dir')
function inside(root, leaf) {
  if (!root || !leaf) return false
  const path = relative(root,leaf)
  return path !== '' && !isAbsolute(path) && !path.split(/[\\/]/u).includes('..')
}
const sameFile = (root,name) => root && name && file(join(root,name))
function summary(enabled, bound, missing, extra = {}) {
  return {enabled,binding:!bound?'unbound':missing.length?'missing-dependency':'binding-checked',
    state:enabled ? !bound?'unbound':missing.length?'missing-dependency':'binding-checked' : 'disabled',
    missing, service:'not-checked', model:'not-checked', inference:'not-tested', ...extra}
}

export function inspectReleaseMediaBindings(cfg = {}) {
  // In particular, never pass promptText, role/installation state, or a user ID.
  const vision = fields(cfg?.vision,'enabled baseUrl model fastModel')
  const {tts:t,asr:a,ollama:o,rvc:r} = normalizeMediaBindings(Object.fromEntries(Object.entries(settings).map(([k,kinds])=>[k,fields(cfg?.media?.[k],kinds)])),vision)
  const tMissing = []
  if (!t.protocol) tMissing.push('支持的语音服务协议')
  if (!t.baseUrl) tMissing.push('有效的 TTS 环回根地址')
  if (t.protocol === 'bridge' && !directory(t.outputDir)) tMissing.push('旧语音桥输出 WAV 的普通目录')
  if (t.protocol === 'gpt-sovits-v2') {
    if (!directory(t.referenceDir)) tMissing.push('已授权参考音的普通目录')
    const audio = inside(t.referenceDir,t.referenceAudio) && extname(t.referenceAudio).toLowerCase()==='.wav' && metadata(t.referenceAudio,'file')
    if (!audio || audio.size < 44 || audio.size > MAX_REFERENCE_BYTES) tMissing.push('授权目录内非空、至多 16 MiB 的普通参考 WAV')
    if (!t.textLang || !t.promptLang) tMissing.push('API 支持的输出及参考语言')
  }
  const aMissing = []
  if (!a.baseUrl) aMissing.push('有效的 ASR 环回根地址')
  if (!a.protocol) aMissing.push('支持的 ASR 协议（明确无效值不会回退到旧桥）')
  if (a.protocol===FUNASR_PROTOCOL && !a.model) aMissing.push('明确选择 FunASR 模型 sensevoice')
  if (cfg?.media?.asr?.recordDir && !directory(a.recordDir)) aMissing.push('已填写的授权 WAV 目录不可用（可不绑定文件目录）')
  const oMissing = []
  if (!o.baseUrl) oMissing.push('有效的 Ollama 环回根地址')
  for (const [k,label] of [['model','旧链主模型 ID'],['fastModel','旧链轻量模型 ID']]) {
    if (typeof vision[k]!=='string' || !modelId.test(vision[k])) oMissing.push(label)
  }
  const rMissing = []
  for (const [k,label] of [['root','官方 RVC 根目录'],['weights','已授权的 .pth 权重目录'],['inputDir','已授权的音源目录']]) {
    if (!directory(r[k])) rMissing.push(label)
  }
  for (const [k,label] of [['py','RVC Python 可执行文件'],['vadModel','指定的 Silero JIT 模型文件']]) {
    if (!file(r[k])) rMissing.push(label)
  }
  if (!file(r.index) || extname(r.index).toLowerCase()!=='.index' || r.index.includes('trained')) rMissing.push('所选的 .index（完整路径不含 trained）')
  if (!file(r.ffmpeg) || !/^ffmpeg(?:\.exe)?$/iu.test(basename(r.ffmpeg))) rMissing.push('名为 ffmpeg 或 ffmpeg.exe 的工具')
  if (!file(resolve(here,'../tools/rvc_fixed.py')) || !file(resolve(here,'../tools/rvc_workflow.py'))) rMissing.push('本包 RVC 驱动与工作器')
  for (const name of engineFiles) if (!sameFile(r.root,name)) rMissing.push('官方 RVC：'+name)
  if (!hubertFiles.some(name=>sameFile(r.root,name))) rMissing.push('HuBERT 权重（model.safetensors 或 pytorch_model.bin）')
  const hasSeparator = file(r.separatorExe) && directory(r.separatorModelsDir) && sameFile(r.separatorModelsDir,r.separatorModel) &&
    (!cfg?.media?.rvc?.deechoModel || sameFile(r.separatorModelsDir,r.deechoModel))
  if (!hasSeparator && !(file(r.demucsPy) && directory(r.demucsRepo))) rMissing.push('分离器和已选模型，或已绑定的 Demucs Python 与目录')
  const drawing = fields(cfg?.media?.drawing,'provider enabled sketchEnabled qqReply python modelDir lora inputDir device comfyBaseUrl comfyWorkflowPath comfyInputs comfyOutputNode novelModel')
  const drawingFiles=drawingBindingReport(drawing)
  const drawMissing=[...new Set([...(drawingFiles.enabled?drawingFiles.portrait:[]),...(drawingFiles.sketchEnabled?drawingFiles.sketch:[])])]
  return {
    basis:'saved-settings-and-file-metadata',serviceContacted:false,readAudio:false,startedEngine:false,generated:false,
    drawing:summary(drawingFiles.enabled||drawingFiles.sketchEnabled,true,drawMissing,{provider:['local-diffusers','comfyui','novelai'].includes(drawing.provider)?drawing.provider:'none',
      portraitEnabled:drawingFiles.enabled,sketchEnabled:drawingFiles.sketchEnabled,inputDirBound:drawingFiles.inputDirBound}),
    tts:summary(t.enabled,!!t.baseUrl && !!t.protocol,tMissing,{protocol:t.protocol || null,referenceFormat:'not-checked'}),
    asr:summary(a.enabled,isPortableAsrBound(a),aMissing,{protocol:a.protocol || null,bindingModel:a.model || null}),
    ollama:summary(o.enabled,!!o.baseUrl,oMissing),
    rvc:summary(r.enabled,!!r.root,rMissing,{weightsDirectoryListed:false,
      rmvpe:!!sameFile(r.root,'assets/rmvpe/rmvpe.pt')?'weight-file-present':'weight-file-missing'}),
  }
}

// The installed WebUI calls this only after its same-origin loopback guards.
// Never consume request body, query bindings, or call the live control API.
export function releaseMediaDoctorReply({ installed, method, search = '', snapshot } = {}) {
  if (!installed) return {code:404,body:{ok:false,error:'media_diagnostics_unavailable'}}
  if (method!=='GET') return {code:405,body:{ok:false,error:'method_not_allowed'}}
  if (search) return {code:400,body:{ok:false,error:'media_diagnostics_query_not_allowed'}}
  try { return {code:200,body:{ok:true,...inspectReleaseMediaBindings(snapshot().cfg)}} }
  catch { return {code:503,body:{ok:false,error:'media_diagnostics_config_unavailable',msg:'无法检查本安装已保存的媒体配置。'}} }
}
