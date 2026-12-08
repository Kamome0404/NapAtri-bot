// Fixed local Drawing adapter. No generated code, shell, or external service.
import { spawn as ownSpawn } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { crc32, inflateSync } from 'node:zlib'
import { qqPictureFile, qqPictureUrl } from './flash-vision-wire.mjs'
import { normalizeDrawingNetworkBinding, inspectDrawingNetworkBinding } from './drawing-network-providers.mjs'

export const DRAW_WORKER = fileURLToPath(new URL('../tools/portrait-workflow.py',import.meta.url))
const MAX_INPUT = 8*1024*1024, MAX_PNG = 3*1024*1024
const pngSig = Buffer.from('89504e470d0a1a0a','hex')
const documentFiles = ['model_index.json','scheduler/scheduler_config.json','tokenizer/vocab.json','tokenizer/merges.txt','tokenizer/tokenizer_config.json',
  'feature_extractor/preprocessor_config.json','unet/config.json','vae/config.json','text_encoder/config.json','safety_checker/config.json']
const tensorFiles = ['unet/diffusion_pytorch_model.safetensors','vae/diffusion_pytorch_model.safetensors','text_encoder/model.safetensors','safety_checker/model.safetensors']
const names = Object.freeze({portrait:'自画像',sketch:'线稿'})
const secureName = /^(?![. ])(?!.+\.(?:\.|$))(?!(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\.)[\p{L}\p{N}_ ()·.,-]{1,120}\.(?:png|jpe?g|webp|gif|bmp)$/iu
const safeText = /^[\p{L}\p{N} ,;_.()-]{1,160}$/u
const local = s => typeof s==='string' && s.length<=1024 && !/[\u0000-\u001f\u007f]/u.test(s) &&
  (process.platform==='win32'?/^[a-z]:[\\/][^:*?"<>|]*$/iu.test(s.trim()):/^\/(?!\/)/u.test(s.trim())) && isAbsolute(s.trim()) ? resolve(s.trim()) : ''
const sceneWords = [['beach',/海边|沙滩|海滩|海面/u],['sunset',/日落|夕阳|黄昏/u],['window',/窗/u],['room',/房间|室内/u],['garden',/草地|公园|花园|树下/u],
  ['night',/夜晚|夜空|月光|星空/u],['rain',/下雨|雨天/u],['snow',/下雪|雪地/u],['closeup',/头像|特写|近照|正脸/u]]
export const drawingScene = text => sceneWords.find(([,re])=>re.test(String(text || '').slice(0,180)))?.[0] || 'plain'
const messages = Object.freeze({disabled:'这个绘图组件没有开启。',unbound:'这个绘图组件还没有绑定，用可选媒体页检查。','missing-dependency':'绘图文件有缺项，先看可选媒体页的安装检查。',
  'no-local-storage':'当前角色的作品目录不可用。',busy:'当前有一项绘图作业；等它结束后再试。',rejected:'这次请求的权限或连接已失效。',
  'input-required':'请把要描的那一张图和请求放在同一条消息里。本机文件只能在控制台从授权目录选。',
  'input-unavailable':'没取到可核验的授权图片。',timeout:'这次绘图超时，没有确认新作品。',stopped:'这次绘图已请求停止，未确认新作品。',
  'engine-error':'绘图未执行成功；请看绑定与依赖提示。','safety-rejected':'安全检查未给出允许的结果，本次没有保留图。',
  unknown:'已发出的生成请求尚未取得可确认结果；先核对所选后端和费用，不重复提交。',
  'invalid-output':'没有得到经回读校验的图，未把它当成作品。',closed:'本机绘图正在退出。'})
const fail = state => ({ok:false,state,err:messages[state] || '本机绘图没有完成。'})

export const DRAW_PROVIDER_IDS = Object.freeze(['none','local-diffusers','comfyui','novelai'])
export function normalizeDrawingBinding(raw = {}) {
  const p = raw && typeof raw==='object' ? raw : {}
  const provider = p.provider==null || p.provider==='' ? 'none' : DRAW_PROVIDER_IDS.includes(p.provider) ? p.provider : ''
  const {comfyBaseUrl,comfyWorkflowPath,comfyInputs,comfyOutputNode,novelModel}=normalizeDrawingNetworkBinding(p)
  return Object.freeze({enabled:p.enabled===true,sketchEnabled:p.sketchEnabled===true,qqReply:p.qqReply===true,provider,
    comfyBaseUrl,comfyWorkflowPath,comfyInputs,comfyOutputNode,novelModel,
    python:local(p.python),modelDir:local(p.modelDir),lora:local(p.lora),inputDir:local(p.inputDir),
    device:p.device==null || p.device==='' || p.device==='cuda'?'cuda':p.device==='cpu'?'cpu':'',
    characterPrompt:typeof p.characterPrompt==='string' && safeText.test(p.characterPrompt.trim()) ? p.characterPrompt.trim() : ''})
}
function stat(path, kind) {
  if (!path || !isAbsolute(path)) return null
  try {
    const root = parse(path).root, pieces = relative(root,path).split(/[\\/]/u).filter(Boolean)
    if (pieces.length>64 || pieces.some(s=>s==='..' || /[ .]$/u.test(s))) return null
    let dest=root, st=lstatSync(dest)
    if (!st.isDirectory() || st.isSymbolicLink()) return null
    for (const [i,name] of pieces.entries()) {
      dest=join(dest,name);st=lstatSync(dest)
      if (st.isSymbolicLink() || (i===pieces.length-1 && kind==='file' ? !st.isFile() || st.nlink>1 : !st.isDirectory())) return null
    }
    return kind==='dir' ? st.isDirectory()?st:null : st.isFile() && st.size>0 ? st:null
  } catch { return null }
}
function readBytes(path, cap) {
  const original=stat(path,'file')
  if (!original || original.size>cap) return null
  let fd
  try {
    fd=openSync(path,'r');const before=fstatSync(fd)
    const same=s=>s?.isFile() && s.size===original.size && s.ino===original.ino && s.dev===original.dev && s.mtimeMs===original.mtimeMs && s.nlink===1
    if(!same(before))return null
    const b=Buffer.alloc(before.size)
    for(let i=0;i<b.length;){const n=readSync(fd,b,i,b.length-i,i);if(!n)return null;i+=n}
    return same(fstatSync(fd)) && same(stat(path,'file')) ? b : null
  } catch { return null } finally { if(fd!==undefined)closeSync(fd) }
}
function ownDir(parent,name) {
  if (!stat(parent,'dir')) return ''
  const p=join(parent,name)
  try { mkdirSync(p,{mode:0o700}) } catch(e) { if(e?.code!=='EEXIST')return '' }
  return stat(p,'dir')?p:''
}
export function drawingBindingReport(binding, worker = DRAW_WORKER) {
  const b=normalizeDrawingBinding(binding), check=[]
  if (!stat(b.python,'file') || process.platform==='win32' && !/^python(?:\d+(?:\.\d+)*)?\.exe$/iu.test(basename(b.python))) check.push('可信本机 Python 解释器')
  if (!stat(worker,'file')) check.push('本包固定绘图工作器')
  const portrait=b.provider==='local-diffusers'?[...check]:[]
  if (b.provider==='local-diffusers') {
    if (!stat(b.modelDir,'dir')) portrait.push('已授权 SD 1.x Diffusers 模型目录')
    else for (const name of [...documentFiles,...tensorFiles]) if (!stat(join(b.modelDir,name),'file')) portrait.push('模型固定项：'+name)
    if (!/\.safetensors$/iu.test(b.lora) || !stat(b.lora,'file')) portrait.push('独立授权的 .safetensors LoRA')
    if (!b.device) portrait.push('明确选择 CUDA 或 CPU')
  } else if (b.provider==='comfyui' || b.provider==='novelai') portrait.push(...inspectDrawingNetworkBinding(b).missing)
  else portrait.push('选择一个图像生成后端')
  const sketch=[...check], inputDirBound=!!b.inputDir && !!stat(b.inputDir,'dir')
  if (b.inputDir && !inputDirBound) sketch.push('已填写的画像输入目录不可用；清空则仅接受当前消息图片')
  return { portrait,sketch,inputDirBound,enabled:b.enabled,sketchEnabled:b.sketchEnabled,qqReply:b.qqReply }
}
export function cleanDrawingPng(bytes) {
  // Only bounded non-animated 8-bit RGB/RGBA PNG. Do not decode metadata:
  // discard it before saving/forwarding (some engines embed full prompts).
  if (!Buffer.isBuffer(bytes) || bytes.length<57 || bytes.length>MAX_PNG || !bytes.subarray(0,8).equals(pngSig))return null
  let pos=8,width=0,height=0,channels=0,endedData=false,chunks=[]
  const kept=[pngSig]
  while(pos+12<=bytes.length){
    const n=bytes.readUInt32BE(pos), type=bytes.toString('ascii',pos+4,pos+8), start=pos+8,end=start+n
    if(end+4>bytes.length || !/^[A-Za-z]{4}$/u.test(type) || crc32(bytes.subarray(pos+4,end))!==bytes.readUInt32BE(end))return null
    if(type==='IHDR' && pos===8 && n===13){
      width=bytes.readUInt32BE(start);height=bytes.readUInt32BE(start+4)
      channels=bytes[start+9]===2?3:bytes[start+9]===6?4:0
      if(width<2 || height<2 || width>1536 || height>1536 || width*height>2_100_000 || !channels || bytes[start+8]!==8 ||
          !bytes.subarray(start+10,end).equals(Buffer.from([0,0,0])))return null
      kept.push(bytes.subarray(pos,end+4))
    } else if(type==='IDAT' && width && n && !endedData && chunks.length<200){chunks.push(bytes.subarray(start,end));kept.push(bytes.subarray(pos,end+4))}
    else if(type==='IEND' && n===0 && chunks.length && end+4===bytes.length){
      try {
        const row=width*channels+1, max=row*height, result=inflateSync(Buffer.concat(chunks),{maxOutputLength:max,info:true})
        if(result.buffer.length!==max || result.engine.bytesWritten!==chunks.reduce((s,b)=>s+b.length,0))return null
        for(let p=0;p<max;p+=row)if(result.buffer[p]>4)return null
        return Buffer.concat([...kept,bytes.subarray(pos,end+4)])
      } catch { return null }
    } else if(width && /^[a-z]/u.test(type) && !['acTL','fcTL','fdAT','tRNS'].includes(type)){ if(chunks.length)endedData=true }
    else return null
    pos=end+4
  }
  return null
}
export const verifiedDrawingPng = bytes => !!cleanDrawingPng(bytes)
function isRasterSource(b){return Buffer.isBuffer(b)&&b.length>=12&&(b.subarray(0,8).equals(pngSig) || b[0]===255&&b[1]===216&&b[2]===255 ||
  /^GIF8[79]a$/u.test(b.toString('ascii',0,6)) || b.toString('ascii',0,2)==='BM' || (b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP'))}
async function qqBytes(part,{isCurrent,getImage,fetchImpl,signal}) {
  if (part?.type!=='image' || !isCurrent() || signal.aborted) return null
  const {url,file} = part.data || {}
  const download=async value=>{
    const href=qqPictureUrl(value)
    if (!href || !isCurrent() || signal.aborted) return null
    const response=await fetchImpl(href,{method:'GET',redirect:'error',signal})
    const length=response.headers?.get('content-length')
    if(!response.ok || response.redirected || !response.body || length!=null&&(!/^\d+$/u.test(length)||Number(length)>MAX_INPUT)){
      try { void response.body?.cancel().catch(()=>{}) } catch {};return null
    }
    const reader=response.body.getReader(), chunks=[];let total=0
    try {
      for (;;) {
        if (!isCurrent() || signal.aborted) return null
        const {done,value}=await reader.read()
        if(done){const b=Buffer.concat(chunks,total);return isCurrent()&&!signal.aborted&&isRasterSource(b)?b:null}
        if(value.byteLength>MAX_INPUT-total)return null
        chunks.push(Buffer.from(value));total+=value.byteLength
      }
    } finally { try { void reader.cancel().catch(()=>{}) } catch {};reader.releaseLock() }
  }
  try {const b=await download(url);if(b)return b}catch{}
  const token = qqPictureFile(file)
  if(!token || !isCurrent() || signal.aborted || typeof getImage!=='function')return null
  try {
    const r=await getImage(token), href=qqPictureUrl(r?.status==='ok' && r.retcode===0 ? r.data?.url : '')
    return href && href!==qqPictureUrl(url) ? await download(href) : null
  } catch { return null }
}
const hash = bytes=>createHash('sha256').update(bytes).digest('hex')
const promptText = value=>{
  if(typeof value!=='string' || value.length>600)return ''
  const text=value.trim()
  return /^[\p{L}\p{M}\p{N} ,;_.:!?()\[\]{}'"，。！？：；、（）·\-+]{1,600}$/u.test(text) && !/\bQQ\s*[:：]?\s*\d{5,}|\[CQ:/iu.test(text)?text:''
}
export function fixedDrawingRequest({text,negativePrompt,width,height,seed}={}){
  const prompt=promptText(text)
  if(!prompt)return null
  const negative=negativePrompt==null||negativePrompt===''?'':promptText(negativePrompt)
  const size=n=>n===undefined || Number.isInteger(n)&&n>=256&&n<=1536&&n%64===0
  if((negativePrompt && !negative) || !size(width)||!size(height)|| (width??1024)*(height??1024)>1_572_864 ||
      (seed!==undefined && (!Number.isInteger(seed)||seed<0||seed>0xffff_ffff)))return null
  return Object.freeze({prompt,...(negative?{negativePrompt:negative}:{}),...(width!==undefined?{width}:{}),...(height!==undefined?{height}:{}),...(seed!==undefined?{seed}:{})})
}
function discardJob(job){
  if(!job || !stat(job,'dir') || !/^draw-[a-f0-9]{32}$/u.test(basename(job)))return
  for(const name of ['request.json','input.bin','result.png'])try{const p=join(job,name);if(stat(p,'file'))unlinkSync(p)}catch{}
  try{rmdirSync(job)}catch{} // External caches, if left by the operator's Python, are not recursively removed.
}
// The selected backend is operator configuration only. API adapters receive
// exactly the fixed generation fields plus an abort signal, never job paths,
// raw chat, session identity, the current-scope callback, or QQ permissions.
export function createPortableDrawing({binding,spaceRoot,dataRoot,worker=DRAW_WORKER,spawnImpl=ownSpawn,fetchImpl=fetch,providers={},
  timeoutFor=k=>k==='sketch'?20_000:180_000,log=()=>{}}={}) {
  const b=normalizeDrawingBinding(binding)
  const generate=b.provider!=='local-diffusers'&&b.provider!=='none'&&Object.hasOwn(providers,b.provider) && typeof providers[b.provider]==='function' ? providers[b.provider] : null
  let active=null,closed=false
  function status(){
    const r=drawingBindingReport(b,worker), portraitMissing=[...r.portrait]
    if(b.enabled && !portraitMissing.length && b.provider!=='local-diffusers' && !generate)portraitMissing.push('所选生成后端尚无有效接入')
    const missing=[...new Set([...(b.enabled?portraitMissing:[]),...(b.sketchEnabled?r.sketch:[])])]
    return {ok:true,state:closed?'closed':active?'busy':!b.enabled&&!b.sketchEnabled?'disabled':missing.length?'missing-dependency':'binding-checked',
      enabled:b.enabled,sketchEnabled:b.sketchEnabled,qqReply:b.qqReply,provider:b.provider,inputDirBound:r.inputDirBound,busy:!!active,missing,
      canPortrait:!closed&&b.enabled&&!portraitMissing.length,canSketch:!closed&&b.sketchEnabled&&!r.sketch.length,inference:'not-tested'}
  }
  const allowed = fn=>{try{return typeof fn==='function'&&fn()===true}catch{return false}}
  async function run(kind,{text='',negativePrompt,width,height,seed,name='',part,getImage,isCurrent,signal,role='',origin='',cloudConsent=false}={}){
    if(closed)return fail('closed')
    if(!allowed(isCurrent) || signal?.aborted)return fail('rejected')
    if(kind!=='portrait'&&kind!=='sketch')return fail('rejected')
    if(!(kind==='portrait'?b.enabled:b.sketchEnabled))return fail('disabled')
    if (kind==='portrait' && b.provider==='novelai' && !(origin==='local-control' && cloudConsent===true)) {
      return {ok:false,state:'cloud-consent-required',err:'NovelAI 会把绘图请求发往云端，可能消耗 Anlas；只接受本机控制台逐次确认。'}
    }
    if(active)return fail('busy')
    if(drawingBindingReport(b,worker)[kind].length)return fail('missing-dependency')
    if(kind==='sketch' && !part && !name)return fail('input-required')
    if(kind==='sketch' && (part && (origin!=='qq' || name) || name && origin!=='local-control'))return fail('rejected')
    if(!stat(spaceRoot,'dir') || !stat(dataRoot,'dir'))return fail('no-local-storage')
    let release, closedChild=false, safeResult, stopped='', timeout, watcher
    const control=new AbortController(), job={kind,child:null,stopping:false,exited:new Promise(r=>{release=r})}
    active=job
    const current=()=>!closed&&!stopped&&!signal?.aborted&&allowed(isCurrent)
    let wakeAbort
    const aborted=new Promise(r=>{wakeAbort=r})
    let dir='', externalPending=false
    const interrupted=(code)=>{
      const result=fail(code)
      if(!externalPending)return result
      const cloud=b.provider==='novelai'
      return {...result,mayHaveRun:true,...(cloud?{mayHaveCharged:true}:{}),
        err:result.err+(cloud?' 外部请求可能已被 NovelAI 受理或消耗 Anlas；先核对，不重复提交。':' 外部 ComfyUI 作业可能仍在继续；只结束本机等待，不重复提交。')}
    }
    const stop=(code='stopped')=>{
      if(stopped)return
      stopped=code;job.stopping=true;control.abort();wakeAbort(interrupted(code))
      try{job.child?.kill()}catch{}
    }
    const finish=()=>{
      if(!closedChild && job.child)return
      if(active===job)active=null
      discardJob(dir);release()
    }
    job.stop=stop
    const callerAbort=()=>stop('stopped')
    signal?.addEventListener('abort',callerAbort,{once:true})
    const duration=Number(timeoutFor(kind))
    timeout=setTimeout(()=>stop('timeout'),Number.isFinite(duration)&&duration>0?Math.min(duration,180_000):20_000)
    watcher=setInterval(()=>{if(!current())stop('rejected')},100)
    const task=async()=>{
      const id=randomUUID().replaceAll('-',''), scene=drawingScene(text)
      const character=b.characterPrompt || (role==='atori'?'silver hair, red eyes, blue sailor collar, red ribbon':'character portrait')
      const persist=raw=>{
        if(!current())return fail(stopped||'rejected')
        const bytes=cleanDrawingPng(raw)
        if(!bytes)return fail('invalid-output')
        const works=ownDir(spaceRoot,'创作')
        if(!works || !current())return fail(stopped||'no-local-storage')
        const filename=names[kind]+'-'+id+'.png', path=join(works,filename)
        writeFileSync(path,bytes,{flag:'wx',mode:0o600,flush:true})
        const readback=readBytes(path,MAX_PNG)
        if(!readback?.equals(bytes))return fail('invalid-output')
        safeResult={ok:true,state:'confirmed_local',key:'创作/'+filename,sha256:hash(readback),bytes:readback}
        return safeResult
      }
      if(kind==='portrait' && b.provider!=='local-diffusers'){
        if(!generate)return fail('missing-dependency')
        const gen=fixedDrawingRequest({text,negativePrompt,width,height,seed})
        if(!gen)return {ok:false,state:'invalid-prompt',err:'请输入这次使用的一行绘图提示（不带路径或账号）；尺寸须为 256–1536 的 64 倍数。'}
        externalPending=true
        const result=await generate(gen,Object.freeze({signal:control.signal}))
        if(!current())return interrupted(stopped||'rejected')
        externalPending=false
        if(result?.ok===true)return persist(result.bytes)
        const tags=Object.freeze({unavailable:'missing-dependency',cancelled:'stopped',refused:'rejected'})
        const tag=Object.hasOwn(tags,result?.state)?tags[result.state]:Object.hasOwn(messages,result?.state)?result.state:'engine-error'
        const failure=fail(tag)
        return { ...failure, ...(result?.mayHaveRun===true?{mayHaveRun:true}:{}), ...(result?.mayHaveCharged===true?{mayHaveCharged:true,
          err:failure.err+' 这次可能已消耗 Anlas，先核对 NovelAI。'}:b.provider==='comfyui' && result?.mayHaveRun===true ? {
          err:failure.err+' 外部 ComfyUI 作业可能仍在继续；请先查看原作业，不重复提交。'}:{}) }
      }
      let source
      if(kind==='sketch'){
        if (part) source=await qqBytes(part,{isCurrent:current,getImage,fetchImpl,signal:control.signal})
        else if (typeof name==='string' && secureName.test(name) && b.inputDir && stat(b.inputDir,'dir')) source=readBytes(join(b.inputDir,name),MAX_INPUT)
        if(!current())return fail(stopped||'rejected')
        if(!isRasterSource(source))return fail('input-unavailable')
      }
      const work=ownDir(dataRoot,'drawing-work')
      if(!work || !current())return fail(stopped||'no-local-storage')
      const scratch=join(work,'draw-'+id)
      mkdirSync(scratch,{mode:0o700});dir=scratch
      if(!stat(dir,'dir'))return fail('no-local-storage')
      const req = kind==='sketch'?{kind}:{kind,scene,device:b.device,modelDir:b.modelDir,lora:b.lora,character}
      writeFileSync(join(dir,'request.json'),JSON.stringify(req),{encoding:'utf8',flag:'wx',mode:0o600})
      if(source)writeFileSync(join(dir,'input.bin'),source,{flag:'wx',mode:0o600})
      if(!current())return fail(stopped||'rejected')
      const exit=await new Promise(resolveExit=>{
        try {
          const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|CUDA_PATH(?:_V[0-9_]+)?|CUDA_VISIBLE_DEVICES|NUMBER_OF_PROCESSORS|LANG)$/iu.test(key)))
          const p=spawnImpl(b.python,['-I','-B',worker,'--job',dir],{cwd:dir,shell:false,windowsHide:true,stdio:'ignore',
            env:{...env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',HF_HOME:join(dir,'hf-cache'),TMP:dir,TEMP:dir}})
          job.child=p
          const done=code=>{if(closedChild)return;closedChild=true;resolveExit(code);if(stopped)finish()}
          p.once('close',done)
          p.on('error',()=>{if(!p.pid)done(null);else stop('engine-error')})
        }catch{closedChild=true;resolveExit(null)}
      })
      if(!current())return fail(stopped||'rejected')
      if(exit!==0)return fail(exit===43?'safety-rejected':'engine-error')
      return persist(readBytes(join(dir,'result.png'),MAX_PNG))
    }
    try{return await Promise.race([task().catch(()=>externalPending?interrupted('unknown'):fail('engine-error')),aborted])}
    finally{
      clearTimeout(timeout);clearInterval(watcher);signal?.removeEventListener('abort',callerAbort)
      if(safeResult)try{log('[绘图] 本机作品已回读；不代表发送。')}catch{}
      finish()
    }
  }
  return Object.freeze({status,run,qqReply:b.qqReply,cancel(){if(!active)return false;active.stop();return true},
    async close(waitMs=3000){closed=true;const held=active;if(!held)return true;held.stop();let timer
      try{return await Promise.race([held.exited.then(()=>true),new Promise(r=>{timer=setTimeout(r,Math.min(5000,Math.max(1,waitMs)),false)})])}
      finally{clearTimeout(timer)}
    },available:()=>!closed})
}
