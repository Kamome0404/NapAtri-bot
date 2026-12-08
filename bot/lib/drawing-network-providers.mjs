// Draws one image on an explicitly selected back end. No network access at
// construction/diagnosis, no background use, queue control, fallback or retry.
import { randomUUID, randomInt } from 'node:crypto'
import { constants, fstatSync, lstatSync, openSync, closeSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve, extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const NOVELAI_DRAWING_MODEL='nai-diffusion-3'
const NOVELAI_URL='https://image.novelai.net/ai/generate-image'
const PROVIDERS=['comfyui','novelai']
const TOKEN_ENV='NAPATRI_NOVELAI_TOKEN'
const MAX_IMAGE=3*1024*1024, MAX_GRAPH=192*1024, MAX_HISTORY=256*1024
const MAX_BASE64=4*Math.ceil(MAX_IMAGE/3), MAX_IMAGE_JSON=MAX_BASE64+96*1024
const MAX_AREA=1_572_864
const REQUEST_KEYS=['prompt','negativePrompt','width','height','seed']
const SIG=Buffer.from('89504e470d0a1a0a','hex')
const utf8=new TextDecoder('utf-8',{fatal:true})
const record=x=>x!==null && typeof x==='object' && !Array.isArray(x)
const id=x=>typeof x==='string' && /^[A-Za-z0-9_-]{1,64}$/u.test(x) && !['__proto__','constructor','prototype'].includes(x)
const own=(x,k)=>record(x) && Object.hasOwn(x,k)
const finite=(x,lo,hi)=>typeof x==='number' && Number.isFinite(x) && x>=lo && x<=hi
const integer=(x,lo,hi)=>Number.isSafeInteger(x) && x>=lo && x<=hi
const side=x=>integer(x,256,1536) && x%64===0
const size=(w,h)=>side(w) && side(h) && w*h<=MAX_AREA
const text=x=>typeof x==='string' && x.length<=1800 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(x)
const basename=x=>typeof x==='string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,102}$/u.test(x) && !x.includes('..') && !/[. ]$/u.test(x)
const modelFile=x=>basename(x) && /\.safetensors$/iu.test(x)
const qualifiedGraphFields={prompt:['CLIPTextEncode','text'],negativePrompt:['CLIPTextEncode','text'],
  width:['EmptyLatentImage','width'],height:['EmptyLatentImage','height'],seed:['KSampler','seed']}

function loopbackHttp(raw){
  if(typeof raw!=='string' || raw.length>120)return ''
  const m=/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/iu.exec(raw.trim())
  if(!m || m[2]!==undefined && !integer(+m[2],1,65535))return ''
  try{return new URL('http://'+(m[1].toLowerCase()==='localhost'?'127.0.0.1':m[1])+(m[2]?':'+m[2]:'')).origin}catch{return ''}
}
function localJsonPath(raw){
  if(typeof raw!=='string' || raw.length>1024 || /[\x00-\x1f]/u.test(raw))return ''
  const v=raw.trim()
  const absolute=process.platform==='win32'?/^[a-z]:[\\/][^:*?"<>|]+$/iu.test(v):/^\/(?!\/)/u.test(v)
  return absolute && isAbsolute(v) && extname(v).toLowerCase()==='.json'?resolve(v):''
}
function normMap(val){
  if(!record(val) || !own(val,'prompt') || Object.keys(val).some(k=>!REQUEST_KEYS.includes(k)))return null
  const mapped=Object.create(null)
  for(const [key,point] of Object.entries(val)){
    if(!record(point) || Object.keys(point).length!==2 || !own(point,'nodeId') || !own(point,'input') ||
      !id(point.nodeId) || point.input!==qualifiedGraphFields[key][1])return null
    mapped[key]=Object.freeze({nodeId:point.nodeId,input:point.input})
  }
  return Object.freeze(mapped)
}
// This projection can be merged with the host's settings without replacing its
// provider, authorization bits or any other keys. It never touches the network.
export function normalizeDrawingNetworkBinding(binding){
  const b=record(binding)?binding:{}
  return Object.freeze({comfyBaseUrl:loopbackHttp(b.comfyBaseUrl),comfyWorkflowPath:localJsonPath(b.comfyWorkflowPath),
    comfyInputs:normMap(b.comfyInputs),comfyOutputNode:id(b.comfyOutputNode)?b.comfyOutputNode:'',
    novelModel:b.novelModel===NOVELAI_DRAWING_MODEL?b.novelModel:''})
}
const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b
function graphFile(path){
  if(!path)return null
  try{const st=lstatSync(path);return st.isFile() && !st.isSymbolicLink() && st.nlink===1 && st.size>0 && st.size<=MAX_GRAPH &&
    samePath(realpathSync.native(path),path)?st:null}catch{return null}
}
function token(env){
  const t=env?.[TOKEN_ENV]
  return typeof t==='string' && /^pst-[A-Za-z0-9_-]{12,240}$/u.test(t)?t:''
}
export function inspectDrawingNetworkBinding(binding,{env=process.env}={}){
  const raw=record(binding)?binding:{}, b=normalizeDrawingNetworkBinding(raw)
  const provider=PROVIDERS.includes(raw.provider)?raw.provider:null, enabled=raw.enabled===true
  const missing=[]
  if(provider==='comfyui'){
    if(!b.comfyBaseUrl)missing.push('合法的 ComfyUI 环回 HTTP 根地址')
    if(!graphFile(b.comfyWorkflowPath))missing.push('明确授权的普通 ComfyUI API JSON 文件（不经目录联接）')
    if(!b.comfyInputs || !b.comfyOutputNode)missing.push('有效输入映射与输出节点')
  }else if(provider==='novelai'){
    if(!b.novelModel)missing.push('明确选择 NovelAI Diffusion Anime V3')
    if(!token(env))missing.push('当前进程中的 NovelAI Persistent API Token')
  }else missing.push('明确选择一个网络绘图后端')
  return {provider,enabled,state:!enabled?'disabled':missing.length?'unbound':'binding-checked',missing,
    service:'not-checked',inference:'not-tested'}
}

// Individually typed built-in nodes for a single conventional text-to-image
// graph. This is not a sandbox for an installed custom-node plugin or model.
const spec={
  CheckpointLoaderSimple:{ckpt_name:modelFile}, VAELoader:{vae_name:modelFile},
  LoraLoader:{model:'link',clip:'link',lora_name:modelFile,strength_model:x=>finite(x,-2,2),strength_clip:x=>finite(x,-2,2)},
  CLIPTextEncode:{clip:'link',text},EmptyLatentImage:{width:side,height:side,batch_size:x=>x===1},
  KSampler:{seed:x=>integer(x,0,Number.MAX_SAFE_INTEGER),steps:x=>integer(x,1,60),cfg:x=>finite(x,0,20),
    sampler_name:x=>typeof x==='string'&&/^[a-z0-9_]{1,40}$/u.test(x),scheduler:x=>typeof x==='string'&&/^[a-z0-9_]{1,40}$/u.test(x),
    denoise:x=>finite(x,0,1),model:'link',positive:'link',negative:'link',latent_image:'link'},
  VAEDecode:{samples:'link',vae:'link'},SaveImage:{images:'link',filename_prefix:basename},PreviewImage:{images:'link'},
}
const isOutput=type=>type==='SaveImage' || type==='PreviewImage'
const isLink=v=>Array.isArray(v) && v.length===2 && id(v[0]) && integer(v[1],0,15)
function readGraph(path){
  const source=graphFile(path)
  if(!source)return null
  let fd
  try{
    fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0))
    const st=fstatSync(fd)
    if(!st.isFile() || st.nlink!==1 || st.size!==source.size || st.ino!==source.ino || st.dev!==source.dev || !graphFile(path))return null
    const bytes=Buffer.alloc(st.size)
    for(let n=0;n<bytes.length;){const len=readSync(fd,bytes,n,bytes.length-n,n);if(!len)return null;n+=len}
    if(fstatSync(fd).mtimeMs!==st.mtimeMs || fstatSync(fd).size!==st.size)return null
    return JSON.parse(utf8.decode(bytes))
  }catch{return null}finally{if(fd!==undefined)closeSync(fd)}
}
function boundGraph(raw,b,q){
  if(!record(raw) || !own(raw,b.comfyOutputNode))return null
  const pairs=Object.entries(raw)
  if(!pairs.length || pairs.length>32)return null
  const out=Object.create(null)
  let sampler=null, outputCount=0, latentCount=0
  for(const [key,n] of pairs){
    if(!id(key) || !record(n) || !own(spec,n.class_type) || !record(n.inputs) || Object.keys(n).some(k=>!['class_type','inputs','_meta'].includes(k)))return null
    const valid=spec[n.class_type], slots=Object.keys(n.inputs), clean=Object.create(null)
    if(slots.length!==Object.keys(valid).length)return null
    for(const slot of Object.keys(valid)){
      const v=n.inputs[slot];if(!own(n.inputs,slot) || !(valid[slot]==='link'?isLink(v):valid[slot](v)))return null
      clean[slot]=Array.isArray(v)?[...v]:v
    }
    if(n.class_type==='KSampler'){if(sampler)return null;sampler={id:key,inputs:clean}}
    if(n.class_type==='EmptyLatentImage')latentCount++
    if(isOutput(n.class_type))outputCount++
    out[key]={class_type:n.class_type,inputs:clean} // _meta stays local
  }
  if(!sampler || outputCount!==1 || latentCount!==1 || !isOutput(out[b.comfyOutputNode].class_type))return null
  const seen=new Set(),pending=new Set()
  function visit(node){
    if(!own(out,node) || pending.has(node))return false
    if(seen.has(node))return true
    pending.add(node)
    for(const v of Object.values(out[node].inputs))if(Array.isArray(v) && !visit(v[0]))return false
    pending.delete(node);seen.add(node);return true
  }
  if(!visit(b.comfyOutputNode) || seen.size!==pairs.length)return null
  const sourceNodes={prompt:sampler.inputs.positive[0],negativePrompt:sampler.inputs.negative[0],
    width:sampler.inputs.latent_image[0],height:sampler.inputs.latent_image[0],seed:sampler.id}
  if(sourceNodes.prompt===sourceNodes.negativePrompt || out[sourceNodes.prompt]?.class_type!=='CLIPTextEncode' ||
    out[sourceNodes.negativePrompt]?.class_type!=='CLIPTextEncode' || out[sourceNodes.width]?.class_type!=='EmptyLatentImage')return null
  const dec=out[out[b.comfyOutputNode].inputs.images[0]]
  if(dec?.class_type!=='VAEDecode' || dec.inputs.samples[0]!==sampler.id)return null
  for(const key of REQUEST_KEYS){
    const m=b.comfyInputs[key]
    if(!m){if(own(q,key))return null;continue}
    if(m.nodeId!==sourceNodes[key] || out[m.nodeId]?.class_type!==qualifiedGraphFields[key][0])return null
    if(own(q,key))out[m.nodeId].inputs[m.input]=q[key]
  }
  const w=out[sourceNodes.width].inputs.width,h=out[sourceNodes.height].inputs.height
  return size(w,h)?{graph:out,w,h,type:out[b.comfyOutputNode].class_type==='SaveImage'?'output':'temp'}:null
}

function validateRequest(q){
  if(!record(q) || Object.keys(q).some(k=>!REQUEST_KEYS.includes(k)) || !own(q,'prompt') || !text(q.prompt) || !q.prompt.trim())return null
  const r={prompt:q.prompt.trim()}
  if(own(q,'negativePrompt')){if(!text(q.negativePrompt))return null;r.negativePrompt=q.negativePrompt.trim()}
  for(const k of ['width','height'])if(own(q,k)){if(!side(q[k]))return null;r[k]=q[k]}
  if(own(q,'seed')){if(!integer(q.seed,0,0xffff_ffff))return null;r.seed=q.seed}
  return r
}
function pngOnly(b,w,h){
  // The host verifies CRC/scanlines and strips metadata before publication.
  return Buffer.isBuffer(b) && b.length>=45 && b.length<=MAX_IMAGE && b.subarray(0,8).equals(SIG) && b.readUInt32BE(8)===13 &&
    b.toString('ascii',12,16)==='IHDR' && b.readUInt32BE(16)===w && b.readUInt32BE(20)===h && b[24]===8 &&
    (b[25]===2 || b[25]===6) && b[26]===0 && b[27]===0 && b[28]===0 && b.toString('ascii',b.length-8,b.length-4)==='IEND'?b:null
}
function fromBase64(s,w,h){
  if(typeof s!=='string' || s.length<60 || s.length>MAX_BASE64 || s.length%4!==0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(s))return null
  const b=Buffer.from(s,'base64')
  return b.toString('base64')===s?pngOnly(b,w,h):null
}
function discard(x){try{Promise.resolve(x?.cancel()).catch(()=>{})}catch{}}
async function readBounded(response,mime,max,signal){
  const header=response?.headers?.get('content-type'), len=response?.headers?.get('content-length')
  if(!response?.ok || response.redirected || header?.split(';',1)[0].trim().toLowerCase()!==mime || !response.body ||
    len!==null && len!==undefined && (!/^\d{1,12}$/u.test(len)||+len>max)){discard(response?.body);return null}
  const reader=response.body.getReader(), buffers=[]
  let length=0, done=false
  try{
    for(;;){
      signal.throwIfAborted()
      const r=await reader.read();signal.throwIfAborted()
      if(r.done){done=true;return length?Buffer.concat(buffers,length):null}
      if(!(r.value instanceof Uint8Array) || r.value.length>max-length)return null
      buffers.push(Buffer.from(r.value));length+=r.value.length
    }
  }finally{if(!done)discard(reader);reader.releaseLock()}
}
async function readJson(response,max,signal){
  const b=await readBounded(response,'application/json',max,signal)
  try{return b?JSON.parse(utf8.decode(b)):null}catch{return null}
}
const failed=(state,msg)=>({ok:false,state,msg})
const success=bytes=>({ok:true,bytes})
const validClientId=x=>typeof x==='string' && /^[A-Za-z0-9_-]{1,96}$/u.test(x)
function submitted(state,msg,provider){
  const cloud=provider==='novelai'
  return {ok:false,state,mayHaveRun:true,...(cloud?{mayHaveCharged:true}:{}),
    msg:msg+(cloud?'本次可能已消耗点数，未重试。':'引擎上的本次作业仍可能继续，未重试。')}
}

export function createDrawingNetworkProviders(binding,{fetchImpl=fetch,env=process.env,timeoutMs=150_000,pollMs=700}={}){
  const raw=record(binding)?binding:{}, b=normalizeDrawingNetworkBinding(raw)
  const provider=raw.provider,enabled=raw.enabled===true, selected=Object.freeze({...b,provider,enabled})
  const deadline=integer(timeoutMs,1,180_000)?timeoutMs:150_000, interval=integer(pollMs,5,3000)?pollMs:700
  let active=false
  function get(u,{method='GET',body,headers={},signal}={}){
    signal.throwIfAborted()
    return fetchImpl(u,{method,redirect:'error',credentials:'omit',cache:'no-store',signal,
      headers:{accept:'application/json',...(body?{'content-type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})})
  }
  async function doComfy(q,signal,mark){
    const g=boundGraph(readGraph(b.comfyWorkflowPath),b,q)
    if(!g)return failed('rejected','API 工作流、输入映射或图节点不符合保守的单图文生图格式，没有提交。')
    signal.throwIfAborted();mark()
    const ack=await get(b.comfyBaseUrl+'/prompt',{method:'POST',body:{prompt:g.graph,client_id:randomUUID()},signal})
    if(ack?.status===400 && !ack.redirected){discard(ack.body);return failed('rejected','ComfyUI 拒绝了工作流，没有重试。')}
    const accepted=await readJson(ack,MAX_HISTORY,signal)
    if(!own(accepted,'prompt_id') || !validClientId(accepted.prompt_id) || accepted.error ||
        (record(accepted.node_errors) && Object.keys(accepted.node_errors).length))return submitted('unknown','没有取得这一请求的有效 ComfyUI 任务 ID。','comfyui')
    const key=accepted.prompt_id, history=b.comfyBaseUrl+'/history/'+encodeURIComponent(key)
    for(;;){
      const known=await readJson(await get(history,{signal}),MAX_HISTORY,signal)
      if(!record(known))return submitted('unknown','无法核对本次 ComfyUI 历史。','comfyui')
      if(!Object.keys(known).length){await sleep(interval,undefined,{signal});continue}
      if(!own(known,key) || Object.keys(known).length!==1 || !record(known[key]))return submitted('unknown','历史没有唯一匹配本次任务。','comfyui')
      const result=known[key]
      if (result.status?.status_str==='error')return failed('rejected','本次 ComfyUI 执行失败，没有重试。')
      if (result.status?.completed!==true || result.status.status_str!=='success')return submitted('unknown','未确认本次 ComfyUI 执行完成。','comfyui')
      const selected=own(result.outputs,b.comfyOutputNode)?result.outputs[b.comfyOutputNode]:null, images=selected?.images
      if(!Array.isArray(images) || images.length!==1)return submitted('unknown','指定 ComfyUI 节点没有唯一图片。','comfyui')
      const file=images[0]
      if(!record(file) || !basename(file.filename) || !/\.png$/iu.test(file.filename) || file.subfolder!=='' || file.type!==g.type ||
          Object.keys(file).some(k=>!['filename','subfolder','type'].includes(k)))return submitted('unknown','ComfyUI 图片的文件参数不符合限界，未读取。','comfyui')
      const query=new URLSearchParams({filename:file.filename,subfolder:'',type:g.type})
      const bytes=pngOnly(await readBounded(await get(b.comfyBaseUrl+'/view?'+query,{headers:{accept:'image/png'},signal}),'image/png',MAX_IMAGE,signal),g.w,g.h)
      return bytes?success(bytes):submitted('unknown','ComfyUI 结果不是此作业的合规 PNG。','comfyui')
    }
  }
  async function doNovelAI(q,signal,mark){
    const w=q.width??832, h=q.height??1216
    if(!size(w,h))return failed('rejected','尺寸不在单图范围，没有提交。')
    const seed=q.seed ?? randomInt(0x1_0000_0000), key=token(env)
    if(!key)return failed('unavailable','本机进程没有合法的 NovelAI Persistent API Token。')
    const body={action:'generate',input:q.prompt,model:NOVELAI_DRAWING_MODEL,parameters:{width:w,height:h,seed,negative_prompt:q.negativePrompt || '',
      steps:28,scale:5,n_samples:1,image_format:'png',params_version:1}}
    signal.throwIfAborted();mark()
    const response=await get(NOVELAI_URL,{method:'POST',headers:{authorization:'Bearer '+key},body,signal})
    if (response?.redirected || response?.status!==201) {
      discard(response?.body)
      const rejected=!response?.redirected && [400,401,403,422].includes(response?.status)
      return submitted(rejected?'rejected':'unknown','NovelAI 未返回官方文档的单图 JSON 成功状态。','novelai')
    }
    const result=await readJson(response,MAX_IMAGE_JSON,signal), images=result?.images
    const one=Array.isArray(images) && images.length===1?images[0]:null
    const bytes=fromBase64(own(one,'image')?one.image:null,w,h)
    return bytes?success(bytes):submitted('unknown','NovelAI 未返回合规的单个 PNG。','novelai')
  }
  async function run(id,q,scope={}){
    if(!enabled || id!==provider)return failed('unavailable','没有明确启用此绘图后端。')
    if(active)return failed('unavailable','此安装已经有一个受理中的出图请求。')
    const req=validateRequest(q)
    if(!req)return failed('rejected','只接受有界的文生图文字、尺寸和种子，没有提交。')
    const senderSignal=scope?.signal
    if(senderSignal!==undefined && !(senderSignal instanceof AbortSignal))return failed('rejected','当前操作的取消信号无效。')
    if(senderSignal?.aborted)return failed('stopped','操作已经取消，没有提交。')
    const ready=inspectDrawingNetworkBinding(selected,{env})
    if(ready.state!=='binding-checked')return failed('unavailable','绘图绑定缺项：'+ready.missing.join('、')+'。')
    const timeout=AbortSignal.timeout(deadline), signal=senderSignal?AbortSignal.any([senderSignal,timeout]):timeout
    let mayHaveSent=false
    active=true
    try{
      const mark=()=>{mayHaveSent=true}
      const result=await (id==='comfyui'?doComfy(req,signal,mark):doNovelAI(req,signal,mark))
      signal.throwIfAborted()
      return result
    }catch{
      const state=senderSignal?.aborted?'stopped':timeout.aborted?'timeout':mayHaveSent?'unknown':'unavailable'
      const msg=state==='stopped'?'操作已取消。':state==='timeout'?'本机等待超过时限。':'没有取得可确认的出图结果。'
      return mayHaveSent?submitted(state,msg,id):failed(state,msg+'没有提交。')
    }finally{active=false}
  }
  return Object.freeze(Object.fromEntries(PROVIDERS.map(id=>[id,(q,scope)=>run(id,q,scope)])))
}
