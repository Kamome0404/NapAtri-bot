// Structured replies use the originating command's checked QQ lane.
// Only attachment bytes are sent; no path, URL or generic OneBot action.
import { oneBotSucceeded } from '../atri-pilot/portable-memory-core/onebot-receipt.mjs'

export const COMMAND_REPLY_PROTOCOL = 'napatri-command-reply-v1'
const FORWARD_ACTIONS = new Set(['send_forward_msg','send_group_forward_msg','send_private_forward_msg'])
export const COMMAND_SEND_ACTIONS = new Set(['send_msg','send_group_msg','send_private_msg',...FORWARD_ACTIONS])
export const COMMAND_SEND_LIMIT = 8
const QQ = /^[1-9][0-9]{4,19}$/u, MID = /^-?[1-9][0-9]{0,19}$/u
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const id = (v, shape=QQ) => (typeof v === 'string' || Number.isSafeInteger(v)) && shape.test(String(v)) ? String(v) : ''
const safeText = s => typeof s === 'string' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s)
const MEDIA_BUDGET = 8 * 1024 * 1024
const MAX_TEXT_BYTES = 16000
const MAX_NODE_DEPTH = 3
const filename = s => safeText(s)&&!!s&&s.trim()===s&&!s.endsWith('.')&&Buffer.byteLength(s,'utf8')<=230&&
  !/[/\\:<>"|?*\u202a-\u202e\u2066-\u2069]/u.test(s)&&!s.includes('\n')&&!s.includes('\r')&&!s.includes('\t')&&
  !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(s)

function preparedBlob(type, file, spare) {
  if (typeof file !== 'string' || !file.startsWith('base64://')) return null
  const b64 = file.slice(9)
  if (!b64 || b64.length % 4 !== 0 || b64.length > Math.ceil(spare / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(b64)) return null
  const bytes = Buffer.from(b64,'base64')
  if (!bytes.length || bytes.length > spare) return null
  if (type === 'file') return {file, bytes:bytes.length}
  if (bytes.length < 12) return null
  const at = (s, offset=0) => bytes.subarray(offset,offset+s.length).equals(Buffer.from(s,'ascii'))
  const image = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
    bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff || at('GIF87a')||at('GIF89a')||at('RIFF')&&at('WEBP',8)
  const audio = at('RIFF')&&at('WAVE',8)||at('OggS')||at('ID3')||at('fLaC')||at('#!AMR')||at('#!SILK_V3')||bytes[0]===2&&at('#!SILK_V3',1)||
    bytes[0]===0xff&&(bytes[1]&0xe0)===0xe0&&(bytes[1]&0x06)!==0
  const video = at('ftyp',4) || bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))
  return (type === 'image' ? image : type === 'video' ? video : audio) ? {file, bytes:bytes.length} : null
}

function shortText(text,budget,maxBytes){
  return safeText(text) && Buffer.byteLength(text,'utf8')<=maxBytes && (budget.text+=Buffer.byteLength(text,'utf8'))<=MAX_TEXT_BYTES
}

function normalSegments(segments, source, budget, allowAtAll, insideNode=false){
  const message=[]
  let content=false, quoted=false, records=0
  for (const part of segments) {
    if (++budget.segments>256 || !object(part) || !object(part.data)) return null
    const data=part.data, kind=part.type
    switch (kind) {
      case 'text': {
        const text=data.text
        if (!shortText(text,budget,MAX_TEXT_BYTES)) return null
        if(text)message.push({type:kind,data:{text}})
        if(text.trim())content=true
        break
      }
      case 'face': {
        if ((typeof data.id!=='string'&&!Number.isSafeInteger(data.id)) || !/^(?:0|[1-9][0-9]{0,5})$/u.test(String(data.id))) return null
        message.push({type:kind,data:{id:Number(data.id)}});content=true
        break
      }
      case 'at': {
        const qq = data.qq === 'all' && allowAtAll ? 'all' : id(data.qq)
        if (!source.inGroup || !qq) return null
        message.push({type:kind,data:{qq}})
        break
      }
      case 'reply':
        if (quoted || id(data.id,MID)!==source.anchor) return null
        message.push({type:kind,data:{id:source.anchor}});quoted=true
        break
      case 'file': case 'image': case 'record': case 'video': {
        const blob=preparedBlob(kind,data.file,MEDIA_BUDGET-budget.media)
        if(!blob||(kind==='file'&&!filename(data.name)))return null
        budget.media+=blob.bytes
        if(kind==='record')records++
        message.push({type:kind,data:{file:blob.file,...(kind==='file'?{name:data.name}:{})}});content=true
        break
      }
      default: return null
    }
  }
  if (!content || (!insideNode && records>0 && (records!==1 || message.length!==1))) return null
  return message
}

function forwardMetadata(params,budget){
  const out={}
  for(const key of ['source','summary','prompt']){
    if(params[key]===undefined)continue
    if(!shortText(params[key],budget,512))return null
    out[key]=params[key]
  }
  if(params.news!==undefined){
    if(!Array.isArray(params.news)||params.news.length>16)return null
    out.news=[]
    for(const item of params.news){
      if(!object(item)||!shortText(item.text,budget,512))return null
      out.news.push({text:item.text})
    }
  }
  return out
}

function forwardNodes(nodes,source,budget,canAtAll,depth=0){
  if(depth>=MAX_NODE_DEPTH||!Array.isArray(nodes)||!nodes.length||nodes.length>64)return null
  const projected=[]
  for(const node of nodes){
    if(++budget.segments>256||++budget.nodes>32||!object(node)||node.type!=='node'||!object(node.data))return null
    const data=node.data
    if(data.id!=null){
      if(data.content!=null||id(data.id,MID)!==source.anchor)return null
      projected.push({type:'node',data:{id:source.anchor}});continue
    }
    const rawAuthor=data.user_id??data.uin??'0'
    const author=(rawAuthor===0||rawAuthor==='0')?source.account:id(rawAuthor)
    if(!author||![source.account,source.speaker].includes(author)||
       (data.user_id!=null&&data.uin!=null&&String(data.user_id)!==String(data.uin)))return null
    const nickname=data.nickname??data.name??''
    if(!shortText(nickname,budget,160)||!Array.isArray(data.content)||!data.content.length||data.content.length>64)return null
    const hasNested=data.content.some(p=>p?.type==='node')
    // NapCat's forward encoder would discard normal siblings of nested nodes.
    // Reject mixed branches rather than send a silently shorter card.
    if(hasNested&&!data.content.every(p=>p?.type==='node'))return null
    const content=hasNested?forwardNodes(data.content,source,budget,canAtAll,depth+1):normalSegments(data.content,source,budget,canAtAll,true)
    const metadata=hasNested?forwardMetadata(data,budget):{}
    if(!content||!metadata)return null
    const time=data.time
    if(time!==undefined&&(!Number.isSafeInteger(time)||time<0||time>Math.floor(Date.now()/1000)+300))return null
    projected.push({type:'node',data:{user_id:author,nickname,content,...(time?{time}:{}),...metadata}})
  }
  return projected
}

// This is separate from the WebUI's ad-hoc multi-group broadcast. Check the
// admitted command (not just a numeric owner ID supplied by the plugin) and
// the existing live roster. No new switch, grant, or click per send.
export function permittedCommandCrossGroup(source, owner, target, {current, groupAllowed, groupMuted}) {
  const gid=id(target)
  return !!gid&&source?.message_type==='private'&&!!id(owner)&&id(source.user_id)===owner&&
    current()===true&&groupAllowed(gid)===true&&groupMuted(gid)===false
}

// The source is the admitted packet retained by NapAtri, never the caller's
// output frame. A forward is a structured OneBot send in this existing lane.
export function planNativeCommandSend(action, params, source, {canAtAll=false, canCrossGroup}={}) {
  if(!COMMAND_SEND_ACTIONS.has(action)||!object(params)||!source||!['private','group'].includes(source.message_type)||
     Object.keys(params).some(k=>!['message_type','user_id','group_id','message','messages','auto_escape','source','news','summary','prompt'].includes(k))||
     (params.auto_escape!==undefined&&typeof params.auto_escape!=='boolean'))return null
  const forced=action.includes('_group_')?'group':action.includes('_private_')?'private':null
  const type=forced??params.message_type??(params.group_id!=null?'group':'private')
  if(!['group','private'].includes(type)||(params.message_type!=null&&params.message_type!==type))return null
  const sourceType=source.message_type,inGroup=type==='group',speaker=id(source.user_id),account=id(source.self_id),anchor=id(source.message_id,MID)
  const origin=sourceType==='group'?id(source.group_id):speaker, dest=id(inGroup?params.group_id:params.user_id)
  if(!dest||!origin||!speaker||!anchor||
     (inGroup?params.user_id!=null&&id(params.user_id)!==speaker:params.group_id!=null))return null
  const sameSession=type===sourceType&&dest===origin
  // Cross-group sends are authorized by the owning NapAtri process, not by
  // an AstrBot ID, plugin flag supplied over IPC, or a copied session string.
  if(!sameSession&&(!inGroup||typeof canCrossGroup!=='function'||canCrossGroup(dest)!==true))return null
  const explicitForward=FORWARD_ACTIONS.has(action)
  if(explicitForward?params.message!==undefined:params.messages!==undefined)return null
  const input=explicitForward?params.messages:params.message
  if(!Array.isArray(input)||!input.length||input.length>64)return null
  const isForward=explicitForward||input.some(p=>p?.type==='node')
  if(!isForward&&['source','news','summary','prompt'].some(k=>params[k]!==undefined))return null
  // A cross-room message must not reference and expose the private command.
  // Generated nodes may keep the original's real bot/operator identities.
  const budget={media:0,text:0,segments:0,nodes:0}, authority={inGroup,speaker,account,anchor:sameSession?anchor:null}
  const allowAtAll=sameSession&&canAtAll
  const message=isForward?forwardNodes(input,authority,budget,allowAtAll):normalSegments(input,authority,budget,allowAtAll)
  const metadata=isForward?forwardMetadata(params,budget):{}
  return message&&metadata?{message_type:type,...(inGroup?{group_id:dest}:{user_id:dest}),message,...metadata}:null
}

const replyPlans = new WeakSet()

// An ordinary structured result has only the exact originating destination.
// Reuse typed bytes, forward depth and mention rules from the native sender.
export function planDecoratedResult(batches,source,{allowPlain=false}={}){
  const type=source?.message_type,inGroup=type==='group',speaker=id(source?.user_id),account=id(source?.self_id),anchor=id(source?.message_id,MID)
  const peer=inGroup?id(source?.group_id):speaker
  if(!['group','private'].includes(type)||!peer||!account||!anchor||!speaker||account===speaker||
    !Array.isArray(batches)||!batches.length||batches.length>6)return null
  const budget={media:0,text:0,segments:0,nodes:0}, authority={inGroup,speaker,account,anchor}, parts=[]
  for(const input of batches){
    if(!Array.isArray(input)||!input.length||input.length>64)return null
    const chain=input.some(p=>p?.type==='node')?forwardNodes(input,authority,budget,false):normalSegments(input,authority,budget,false)
    if(!chain)return null
    const kinds=chain.map(p=>p.type), text=chain.filter(p=>p.type==='text').map(p=>p.data.text).join('')
    if(kinds.length!==input.length||kinds.some((kind,i)=>kind!==input[i].type))return null
    parts.push(Object.freeze({kinds:Object.freeze(kinds),text,payload:Object.freeze({message_type:type,
      ...(inGroup?{group_id:peer}:{user_id:peer}),message:Object.freeze(chain)})}))
  }
  if(!allowPlain&&!parts.some(part=>part.kinds.some(kind=>kind!=='text')))return null
  const plan=Object.freeze({parts:Object.freeze(parts),anchor,account,speaker,source})
  replyPlans.add(plan)
  return plan
}

export const isDecoratedResult=value=>!!value&&replyPlans.has(value)

const attemptedResults=new WeakSet()
export async function executeDecoratedReply(plan,{current,transmit,onAttempt=()=>{},now=Date.now}){
  if(!isDecoratedResult(plan)||attemptedResults.has(plan)||current(0)!==true)return []
  attemptedResults.add(plan)
  const found=[],seen=new Set()
  for(const [index,part] of plan.parts.entries()){
    if(current(index)!==true)break
    try{
      onAttempt(index)
      const proof=confirmedNativeSend(await transmit(part,index))
      const id=String(proof?.message_id??'')
      if(!id||id===plan.anchor||seen.has(id))break
      seen.add(id)
      found.push(Object.freeze({receiptId:id,at:now(),text:part.text,kinds:part.kinds}))
    }catch{break}
  }
  return found
}

export function planConfiguredSessionSend(request, accountId) {
  const account=id(accountId), peer=id(request?.peer), type=request?.message_type
  if(!account||!peer||!object(request)||Object.keys(request).some(key=>!['plugin','message_type','peer','batches'].includes(key))||
    typeof request.plugin!=='string'||!/^[a-f0-9]{32}$/u.test(request.plugin)||!['private','group'].includes(type)||
    (type==='private'&&peer===account)||!Array.isArray(request.batches)||!request.batches.length||request.batches.length>COMMAND_SEND_LIMIT)return null
  const inGroup=type==='group', authority={inGroup,account,speaker:null,anchor:null}, budget={media:0,text:0,segments:0,nodes:0}
  const packets=[]
  for(const batch of request.batches){
    if(!Array.isArray(batch)||!batch.length||batch.length>64)return null
    const message=batch.some(part=>part?.type==='node')?forwardNodes(batch,authority,budget,false):normalSegments(batch,authority,budget,false)
    if(!message)return null
    packets.push({message_type:type,...(inGroup?{group_id:peer}:{user_id:peer}),message})
  }
  return {type,peer,packets}
}

export function nativeSendProof(data) {
  const message_id=data?.message_id
  if(!id(message_id,MID))return null
  const proof={message_id}
  for(const field of ['res_id','forward_id']){
    const value=data[field]
    if(typeof value==='string'&&/^[A-Za-z0-9_./+=:@-]{1,512}$/u.test(value))proof[field]=value
  }
  return proof
}

// Keep a real signed ID and forward handle. Status-only, lossy numeric or
// contradictory acknowledgements remain unconfirmed.
export function confirmedNativeSend(frame) {
  if(!oneBotSucceeded(frame))return null
  const values=[frame.data?.message_id,frame.message_id,frame.messageId].filter(value=>value!=null)
  const proof=id(values[0],MID)
  return proof&&values.every(value=>id(value,MID)===proof)?nativeSendProof({...frame.data,message_id:values[0]}):null
}
