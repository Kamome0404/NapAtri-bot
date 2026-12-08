// Structured OneBot ingress and source-bound attachments. Only known QQ
// endpoints and bytes; no raw CQ, OS paths, arbitrary fetch or actions.
import { qqPictureUrl } from './flash-vision-wire.mjs'

export const INBOUND_COMPONENT_PROTOCOL='napatri-inbound-components-v1'
export const OBSERVED_MEDIA_ACTION='napatri_get_observed_media'
export const MAX_MEDIA_BYTES=8*1024*1024
export const QQ_AUDIO_FORMATS=new Set(['wav','amr','mp3','ogg','flac','m4a','wma','spx'])
const MEDIA=new Set(['image','record','video','file'])
const QQ=/^[1-9][0-9]{4,19}$/u, MESSAGE=/^-?[1-9][0-9]{0,19}$/u
const STRING_CONTROL=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const string=(value,max)=>typeof value==='string'&&value.length<=max&&!STRING_CONTROL.test(value)?value:''
const numeric=(value,grammar)=>(typeof value==='string'||Number.isSafeInteger(value))&&grammar.test(String(value))?String(value):''
const handle=value=>typeof value==='string'&&/^[A-Za-z0-9_+=.-]{1,512}$/u.test(value)&&!value.startsWith('.')?value:''
const immutableFile=value=>typeof value==='string'&&/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\.[a-z0-9]{1,8})?$/iu.test(value)?value:''
const nameOf=value=>{const text=string(value,240);return text&&!/[\\/:*?"<>|\r\n\t\u202a-\u202e\u2066-\u2069]/u.test(text)&&text.trim()&&text!=='.'&&text!=='..'?text:''}
const unsigned=(v,max=Number.MAX_SAFE_INTEGER)=>(typeof v==='number'||typeof v==='string'&&/^\d{1,16}$/u.test(v))&&Number.isSafeInteger(Number(v))&&Number(v)>=0&&Number(v)<=max?Number(v):null
const obType=value=>value==='voice'?'record':value
const extraCdn=new Set(['multimedia.nt.qq.com','gftn.qq.com','c2c-file.qq.com','file.qq.com','grouptalk.c2c.qq.com','c2cfile.c2c.qq.com','c2cfile.qq.com'])

export function qqAttachmentUrl(value){
  const image=qqPictureUrl(value)
  if(image)return image
  if(typeof value!=='string'||!value||value.length>4096||/[\s\\]/u.test(value))return ''
  try {
    const uri=new URL(value)
    return uri.protocol==='https:'&&!uri.port&&!uri.username&&!uri.password&&!uri.hash&&
      (extraCdn.has(uri.hostname)||/^(?:[a-z0-9-]+\.)+(?:ftn|gftn)\.qq\.com$/u.test(uri.hostname))?uri.href:''
  }catch{return ''}
}

export function projectMessageSegment(row,{rich=false}={}){
  if(!row||typeof row!=='object'||!row.data||typeof row.data!=='object'||Array.isArray(row.data))return null
  const type=obType(row.type), data=row.data
  if(type==='text')return typeof data.text==='string'&&data.text.length<=12000&&!STRING_CONTROL.test(data.text)?{type,data:{text:data.text}}:null
  if(type==='at'){
    const who=data.qq==='all'?'all':numeric(data.qq,QQ)
    return who?{type,data:{qq:who}}:null
  }
  if(!rich)return null
  if(type==='face'){
    const id=unsigned(data.id,999999)
    return id===null?null:{type,data:{id}}
  }
  if(type==='reply'||type==='forward'){
    const id=type==='reply'?numeric(data.id,MESSAGE):string(data.id,512)
    return id&&(type==='reply'||/^[A-Za-z0-9+/=_.-]+$/u.test(id))?{type,data:{id}}:null
  }
  if(MEDIA.has(type)){
    const label=nameOf(data.name)||nameOf(data.file_name)||(type==='file'?nameOf(data.file):'')
    // A generic display filename can collide in the gateway's cache. Only
    // an explicit media ID or immutable hash/UUID usable as a token qualifies.
    const fileId=handle(data.file_id)||handle(data.fileId)||handle(data.file_uuid)||(type==='file'?'':immutableFile(data.file))
    const url=qqAttachmentUrl(data.url)||(type==='file'?'':qqAttachmentUrl(data.file))
    const size=unsigned(data.file_size??data.size)
    return {type,data:{...(label?{name:label}:{}),...(fileId?{file_id:fileId}:{}),...(url?{url}:{}),...(size!==null?{file_size:size}:{})}}
  }
  if(['dice','rps','shake'].includes(type))return {type,data:{}}
  // An unsupported segment never takes the rest of the message down, and
  // its arbitrary payload is not forwarded as URLs, actions or local paths.
  return typeof type==='string'&&/^[a-zA-Z0-9_-]{1,64}$/u.test(type)?{type:'unknown',data:{type}}:null
}

export function mediaWitnesses(message){
  const found={}
  if(!Array.isArray(message))return found
  for(const [index,row] of message.entries()){
    if(!MEDIA.has(row?.type))continue
    const safe=projectMessageSegment(row,{rich:true})
    if(safe&&(safe.data.file_id||safe.data.url))found[index]=Object.freeze({type:safe.type,...safe.data})
  }
  return Object.freeze(found)
}

function base64Bytes(value){
  if(typeof value!=='string'||value.length>Math.ceil(MAX_MEDIA_BYTES/3)*4||value.length%4||!/^[A-Za-z0-9+/]+={0,2}$/u.test(value))return null
  const bytes=Buffer.from(value,'base64')
  return bytes.length&&bytes.length<=MAX_MEDIA_BYTES?bytes:null
}

function mediaFormat(bytes,type){
  const at=(s,offset=0)=>bytes.toString('ascii',offset,offset+s.length)===s
  if(type==='file')return 'bin' // Treat files as opaque, never sniff or execute them.
  if(type==='image'){
    if(bytes.length>=16&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return 'png'
    if(bytes.length>=12&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'jpg'
    if(bytes.length>=14&&(at('GIF87a')||at('GIF89a')))return 'gif'
    if(bytes.length>=16&&at('RIFF')&&at('WEBP',8))return 'webp'
  }
  if(type==='record'){
    if(bytes.length>=44&&at('RIFF')&&at('WAVE',8))return 'wav'
    if(at('#!SILK_V3')||bytes[0]===2&&at('#!SILK_V3',1))return 'silk'
    if(at('#!AMR'))return 'amr'
    if(at('OggS'))return bytes.subarray(0,128).includes(Buffer.from('Speex   '))?'spx':'ogg'
    if(at('fLaC'))return 'flac'
    if(bytes.length>=16&&at('ftyp',4))return 'm4a'
    if(bytes.length>=16&&bytes.subarray(0,8).equals(Buffer.from('3026b2758e66cf11','hex')))return 'wma'
    if(at('ID3')||(bytes.length>16&&bytes[0]===255&&(bytes[1]&224)===224&&(bytes[1]&6)!==0))return 'mp3'
  }
  if(type==='video'){
    if(bytes.length>=16&&at('ftyp',4))return 'mp4'
    if(bytes.length>=16&&bytes.subarray(0,4).equals(Buffer.from('1a45dfa3','hex')))return 'webm'
  }
  return ''
}

async function fetchBytes(url,fetchImpl,current){
  url=qqAttachmentUrl(url)
  if(!url||!current())return null
  const signal=AbortSignal.timeout(2600)
  const result=await fetchImpl(url,{signal,redirect:'error'})
  const length=result.headers.get('content-length')
  if(!result.ok||!result.body||result.redirected||length!==null&&(unsigned(length,MAX_MEDIA_BYTES)===null)){
    try{await result.body?.cancel()}catch{}
    return null
  }
  const reader=result.body.getReader(), chunks=[]
  let n=0
  try{
    while(current()&&!signal.aborted){
      const {done,value}=await reader.read()
      if(done)return n?Buffer.concat(chunks,n):null
      if(!(value instanceof Uint8Array)||value.byteLength>MAX_MEDIA_BYTES-n)return null
      n+=value.byteLength;chunks.push(Buffer.from(value))
    }
    return null
  }finally{try{void reader.cancel().catch(()=>{})}catch{};reader.releaseLock()}
}

// Media descriptors come exclusively from a live observed packet. Neither
// the caller's supplied URL/filename nor the gateway's local path is read.
export async function readObservedMedia(descriptor,{group='',current,query,fetchImpl=fetch,recordFormat=''}){
  if(!descriptor||!MEDIA.has(descriptor.type)||!current()||descriptor.file_size>MAX_MEDIA_BYTES||
     recordFormat&&(descriptor.type!=='record'||!QQ_AUDIO_FORMATS.has(recordFormat)))return null
  const build=bytes=>{
    const ext=bytes&&mediaFormat(bytes,descriptor.type)
    return ext&&(!recordFormat||ext===recordFormat)&&current()?{type:descriptor.type,ext,base64:bytes.toString('base64'),size:bytes.length,...(descriptor.name?{name:descriptor.name}:{})}:null
  }
  if(descriptor.url&&!recordFormat){
    try{const found=build(await fetchBytes(descriptor.url,fetchImpl,current));if(found)return found}catch{}
  }
  const file=handle(descriptor.file_id)
  if(!file||!current())return null
  try{
    const type=descriptor.type
    const action=type==='file'?(group?'get_group_file_url':'get_private_file_url'):type==='record'?'get_record':type==='image'?'get_image':'get_file'
    const params=type==='file'?{file_id:file,...(group?{group_id:group}:{})}:type==='record'?{file_id:file,out_format:recordFormat||'wav'}:{file}
    const result=await query(action,params)
    if(!result||!current())return null
    const prepared=build(base64Bytes(result.base64))
    if(prepared)return prepared
    const url=qqAttachmentUrl(result.url)
    return url&&url!==descriptor.url?build(await fetchBytes(url,fetchImpl,current)):null
  }catch{return null}
}
