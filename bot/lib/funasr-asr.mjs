// Official FunASR HTTP, loopback only. Never opens an external file, launches
// a service, or falls back to a different protocol/model.
export const FUNASR_PROTOCOL = 'funasr-openai'
export const FUNASR_MODELS = Object.freeze(['sensevoice'])
export const FUNASR_WAV_LIMIT = 16 * 1024 * 1024
const JSON_LIMIT = 64 * 1024, TEXT_LIMIT = 8000, PCM_SECONDS = 120
const utf8 = new TextDecoder('utf-8', {fatal:true})
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export function funasrLoopbackBase(input) {
  if (typeof input!=='string' || input.length>200) return ''
  const m=/^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?\/?$/iu.exec(input.trim())
  if (!m || (m[3]!==undefined && (+m[3]<1 || +m[3]>65535))) return ''
  const host=m[2].toLowerCase()==='localhost'?'127.0.0.1':m[2]
  try { return new URL(`${m[1]}://${host}${m[3]?':'+m[3]:''}`).origin } catch { return '' }
}
function pcmWav(audio) {
  if (!plain(audio) || !Object.hasOwn(audio,'b64') || audio.ext!=='.wav' || Object.keys(audio).some(k=>k!=='b64' && k!=='ext')) return null
  const s=audio.b64
  if (typeof s!=='string' || !s.length || s.length>4*Math.ceil(FUNASR_WAV_LIMIT/3) || s.length%4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(s)) return null
  const b=Buffer.from(s,'base64')
  if (b.length<44 || b.length>FUNASR_WAV_LIMIT || b.toString('base64')!==s || b.toString('ascii',0,4)!=='RIFF' ||
      b.toString('ascii',8,12)!=='WAVE' || b.readUInt32LE(4)!==b.length-8) return null
  let rate=0, align=0, data=0, pos=12, count=0
  for (;pos+8<=b.length && ++count<=256;) {
    const tag=b.toString('ascii',pos,pos+4), n=b.readUInt32LE(pos+4), start=pos+8
    pos=start+n+(n&1)
    if (pos>b.length) return null
    if (tag==='fmt ') {
      if (rate || n<16 || b.readUInt16LE(start)!==1) return null
      const channels=b.readUInt16LE(start+2), hz=b.readUInt32LE(start+4), bits=b.readUInt16LE(start+14)
      if (![1,2].includes(channels) || hz<8000 || hz>48000 || ![8,16,24,32].includes(bits)) return null
      align=channels*bits/8;rate=hz*align
      if (b.readUInt32LE(start+8)!==rate || b.readUInt16LE(start+12)!==align) return null
    } else if (tag==='data') {
      if (data || !rate || !n || n%align || n>rate*PCM_SECONDS) return null
      data=n
    }
  }
  return pos===b.length && data?b:null
}
const allowed=f=>{try {return typeof f==='function' && f()===true} catch {return false}}
function discard(body) { try { Promise.resolve(body?.cancel()).catch(()=>{}) } catch {} }
async function responseJson(r,current) {
  if (!current() || r?.ok!==true || r.redirected || !/^application\/json(?:\s*;|\s*$)/iu.test(r.headers?.get('content-type') || '')) {
    discard(r?.body);return null
  }
  const size=r.headers?.get('content-length')
  if (size!=null && (!/^\d{1,12}$/u.test(size) || Number(size)>JSON_LIMIT)) {discard(r.body);return null}
  const reader=r.body?.getReader()
  if (!reader) return null
  const chunks=[]
  let n=0,complete=false
  try {
    while(current()) {
      const {value,done}=await reader.read()
      if (!current()) return null
      if (done) {complete=true;break}
      if (!(value instanceof Uint8Array) || (n+=value.byteLength)>JSON_LIMIT) return null
      chunks.push(value)
    }
    return complete && current()?JSON.parse(utf8.decode(Buffer.concat(chunks,n))):null
  } catch { return null }
  finally {if (!complete) discard(reader);reader.releaseLock()}
}

export function createFunasrAsr({baseUrl,model,timeoutMs=120_000,fetchImpl=fetch,isCurrent=()=>true}={}) {
  const base=funasrLoopbackBase(baseUrl), modelValid=FUNASR_MODELS.includes(model)
  const budget=Number.isSafeInteger(timeoutMs) && timeoutMs>=1000 && timeoutMs<=120_000?timeoutMs:120_000
  const live=()=>allowed(isCurrent)
  const report=state=>({ok:state==='ready'||state==='not-loaded',state,loaded:state==='ready'})
  let sending=false
  function lease(scope) {
    const cancel=scope?.signal instanceof AbortSignal ? scope.signal : null
    return {cancel,current:()=>!cancel?.aborted && live() && (scope===undefined || allowed(scope?.current))}
  }
  async function statusFor(current,signal) {
    if (!current()) return report('closed')
    if (!base) return report('unbound')
    if (!modelValid) return report('unsupported-model')
    try {
      const timeout=AbortSignal.timeout(3000)
      const r=await fetchImpl(base+'/health',{headers:{accept:'application/json'},redirect:'error',credentials:'omit',cache:'no-store',
        signal:signal?AbortSignal.any([signal,timeout]):timeout})
      const health=await responseJson(r,current)
      if (!current()) return report('closed')
      if (!plain(health) || health.status!=='ok' || !Array.isArray(health.models_loaded) || health.models_loaded.length>64 ||
          health.models_loaded.some(name=>typeof name!=='string' || !name.length || name.length>128)) return report('incompatible-api')
      return report(health.models_loaded.includes(model)?'ready':'not-loaded')
    } catch { return report(current()?'offline':'closed') }
  }
  async function transcribe(audio,scope) {
    const {current,cancel}=lease(scope)
    if (!scope || !base || !modelValid || sending || !current()) return ''
    sending=true
    try {
      const wav=pcmWav(audio)
      if (!wav || !current() || !(await statusFor(current,cancel)).loaded || !current()) return ''
      const form=new FormData()
      form.set('file',new Blob([wav],{type:'audio/wav'}),'recording.wav')
      form.set('model',model)
      form.set('response_format','json')
      const timeout=AbortSignal.timeout(budget)
      if (!current()) return ''
      const r=await fetchImpl(base+'/v1/audio/transcriptions',{method:'POST',body:form,headers:{accept:'application/json'},redirect:'error',
        credentials:'omit',cache:'no-store',signal:cancel?AbortSignal.any([cancel,timeout]):timeout})
      const result=await responseJson(r,current)
      const text=plain(result) && typeof result.text==='string'?result.text.trim():''
      return current() && text.length<=TEXT_LIMIT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)?text:''
    } catch { return '' }
    finally {sending=false}
  }
  return Object.freeze({status(scope){const {current,cancel}=lease(scope);return statusFor(current,cancel)},transcribe})
}
