// The normal OneBot read contract. No outbound, network, local file or
// generic action proxy lives here. Only an already-bound runtime may use it.
import { OBSERVED_MEDIA_ACTION, QQ_AUDIO_FORMATS, mediaWitnesses, projectMessageSegment, qqAttachmentUrl } from './portable-astrbot-inbound.mjs'
import { commandSingleForwardAction, groupFolderFields, nativeFileUploadProof } from './portable-astrbot-send.mjs'

const QQ=/^[1-9][0-9]{4,19}$/u, MESSAGE=/^-?[1-9][0-9]{0,19}$/u
export const SCOPED_READ_PROTOCOL='napatri-onebot-reads-v1'
export const ASSET_READS=new Set(['get_image','get_record','get_file','get_group_file_url','get_private_file_url','get_forward_msg'])
export const GROUP_FILE_READS=new Set(['get_group_file_system_info','get_group_root_files','get_group_files_by_folder'])
export const SCOPED_READS=new Set(['get_group_list','get_friend_list','get_group_info','get_group_member_info','get_group_member_list',
  'get_msg','get_group_msg_history','get_friend_msg_history',...ASSET_READS,...GROUP_FILE_READS])
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const id=(value,re=QQ)=>typeof value==='string'||Number.isSafeInteger(value)?(re.test(String(value))?String(value):''):''
const numeric=value=>Number.isSafeInteger(Number(value))?Number(value):value
const fields=(value,keys)=>Object.fromEntries(keys.filter(key=>['string','boolean','number'].includes(typeof value?.[key])).map(key=>[key,value[key]]))
const only=(value,keys)=>Object.keys(value).every(key=>keys.includes(key))
const integer=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max
const groups=['group_id','group_name','member_count','max_member_count']
const friends=['user_id','nickname','remark']
const members=['group_id','user_id','nickname','card','sex','age','area','join_time','last_sent_time','level','role','unfriendly','title','title_expire_time','card_changeable']

export function observedReadWitness(packet,canRetain,now=Date.now()){
  const account=id(packet?.self_id), actor=id(packet?.user_id), group=id(packet?.group_id), message=id(packet?.message_id,MESSAGE)
  if(!account||!actor||!['message','notice'].includes(packet?.post_type))return null
  if(packet.post_type==='message'&&(!message||actor===account||
    (packet.message_type==='group'?!group:packet.message_type!=='private'||packet.group_id!=null)||
    (packet.sender?.user_id!=null&&id(packet.sender.user_id)!==actor)))return null
  const peer=group?'':actor===account?id(packet.target_id):actor
  if(!group&&(!peer||peer===account))return null
  return Object.freeze({account,actor,group,peer,message:packet.post_type==='message'?message:'',kind:group?'group':'private',
    time:Number.isSafeInteger(packet.time)?packet.time:0, canRetain:packet.post_type==='message'&&canRetain===true,
    ...(packet.post_type==='message'&&canRetain===true?{media:mediaWitnesses(packet.message),forwards:Object.freeze((Array.isArray(packet.message)?packet.message:[])
      .filter(part=>part?.type==='forward').map(part=>projectMessageSegment(part,{rich:true})?.data.id).filter(Boolean))}:{}),expires:now+120_000})
}

function resolveAssetProof(caller,witnesses,select,now){
  const eligible=row=>row?.account===caller.account&&row.canRetain&&row.message&&row.expires>now
  const own=eligible(caller)&&select(caller)
  if(own)return [caller,own]
  const hits=new Map()
  for(const row of witnesses)if(eligible(row)){
    const match=select(row)
    if(match)hits.set(JSON.stringify([row.kind,row.group,row.peer,row.actor,row.message]),[row,match])
  }
  return hits.size===1?[...hits.values()][0]:null
}

function planAsset(action,args,caller,witnesses,now){
  const base={action,account:caller.account}
  if(action==='get_forward_msg'){
    const input=args.id??args.message_id, ref=Number.isSafeInteger(input)?String(input):input
    if(!only(args,['id','message_id'])||typeof ref!=='string'||!/^[A-Za-z0-9+/=_.-]{1,512}$/u.test(ref)||
      args.id!=null&&args.message_id!=null&&String(args.id)!==String(args.message_id))return null
    const found=resolveAssetProof(caller,witnesses,row=>Array.isArray(row.forwards)&&row.forwards.length>0&&
      (row.forwards.includes(ref)||row.message===ref),now)
    if(!found)return null
    const [proof]=found
    return Object.freeze({...base,kind:'forward',proof,group:proof.group,peer:proof.peer,params:{id:ref}})
  }
  const url=action==='get_group_file_url'||action==='get_private_file_url', isGroup=action==='get_group_file_url'
  const format=action==='get_record'?args.out_format??'wav':''
  const file=url?args.file_id:args.file??args.file_id
  const keys=url?(isGroup?['file_id','group_id']:['file_id']):action==='get_record'?['file','file_id','out_format']:['file','file_id']
  const group=isGroup?id(args.group_id):''
  if(!only(args,keys)||typeof file!=='string'||! /^[A-Za-z0-9_+=.-]{1,512}$/u.test(file)||file.startsWith('.')||
    args.file!=null&&args.file_id!=null&&args.file!==args.file_id||isGroup&&!group||
    action==='get_record'&&!QQ_AUDIO_FORMATS.has(format))return null
  const kind=url?'file':action==='get_record'?'record':action==='get_image'?'image':''
  const found=resolveAssetProof(caller,witnesses,row=>{
    if(url&&(row.kind!==(isGroup?'group':'private')||isGroup&&row.group!==group))return null
    const matching=Object.values(row.media??{}).filter(part=>part.file_id===file&&(!kind||part.type===kind))
    return matching.length===1?matching[0]:null
  },now)
  if(!found)return null
  const [proof,media]=found
  return Object.freeze({...base,kind:url?'asset-url':'asset',proof,group:proof.group,peer:proof.peer,media,recordFormat:format,
    ...(url?{params:{file_id:media.file_id,...(isGroup?{group_id:proof.group}:{})}}:{})})
}

function planGroupFiles(base,args){
  const group=id(args.group_id),action=base.action,child=action==='get_group_files_by_folder',stats=action==='get_group_file_system_info'
  const paging=stats?[]:['file_count','start_index']
  if(!group||!only(args,['group_id',...paging,...(child?['folder','folder_id']:[])])||
    args.file_count!==undefined&&!integer(args.file_count,1,2000)||
    args.start_index!==undefined&&!integer(args.start_index,0,1_000_000))return null
  const selector=child?groupFolderFields(args):{}, requested=selector?.folder??selector?.folder_id
  if(!selector||child&&!requested&&args.folder!=='/'&&args.folder_id!=='/')return null
  const params={group_id:numeric(group),...(stats?{}:fields(args,paging))}
  if(child){
    if(requested)Object.assign(params,selector)
    else params[args.folder==='/'?'folder':'folder_id']='/'
  }
  return Object.freeze({...base,kind:'group-files',group,folder:requested??'',params:Object.freeze(params)})
}

export function planScopedRead(action,args,caller,witnesses,now=Date.now()){
  if((!SCOPED_READS.has(action)&&action!==OBSERVED_MEDIA_ACTION)||!object(args)||!caller||caller.expires<=now)return null
  const base={action,account:caller.account}
  if(action===OBSERVED_MEDIA_ACTION){
    if(!only(args,['index'])||!integer(args.index,0,31)||!caller.canRetain||!caller.message||!Object.hasOwn(caller.media??{},args.index))return null
    return Object.freeze({...base,kind:'media',group:caller.group,peer:caller.peer,proof:caller,media:caller.media[args.index]})
  }
  if(ASSET_READS.has(action))return planAsset(action,args,caller,witnesses,now)
  if(GROUP_FILE_READS.has(action))return planGroupFiles(base,args)
  if(action==='get_group_list'||action==='get_friend_list')return only(args,[])?Object.freeze({...base,kind:'roster',params:{}}):null
  if(action==='get_msg'){
    const mid=id(args.message_id,MESSAGE)
    if(!mid||!only(args,['message_id']))return null
    const hits=new Map()
    for(const row of witnesses)if(row.account===caller.account&&row.message===mid&&row.canRetain&&row.expires>now){
      hits.set(JSON.stringify([row.kind,row.group,row.peer,row.actor,row.time]),row)
    }
    if(hits.size!==1)return null
    const [proof]=hits.values()
    return Object.freeze({...base,kind:'message',group:proof.group,peer:proof.peer,proof,params:{message_id:numeric(mid)}})
  }
  if(action==='get_group_msg_history'||action==='get_friend_msg_history'){
    const group=action==='get_group_msg_history', param=group?'group_id':'user_id', target=id(args[param])
    if(!target||!only(args,[param,'count','message_seq','reverseOrder'])||
      (args.count!==undefined&&!integer(args.count,1,100))||
      (args.message_seq!==undefined&&!integer(args.message_seq,0,Number.MAX_SAFE_INTEGER))||
      (args.reverseOrder!==undefined&&typeof args.reverseOrder!=='boolean'))return null
    const params={[param]:numeric(target),count:args.count??20}
    if(args.message_seq!==undefined)params.message_seq=args.message_seq
    if(args.reverseOrder!==undefined)params.reverseOrder=args.reverseOrder
    return Object.freeze({...base,kind:'history',group:group?target:'',peer:group?'':target,params})
  }
  const group=id(args.group_id), member=action==='get_group_member_info', user=member?id(args.user_id):''
  if(!group||(member&&!user)||!only(args,member?['group_id','user_id','no_cache']:['group_id','no_cache'])||
    (args.no_cache!==undefined&&typeof args.no_cache!=='boolean'))return null
  const params={group_id:numeric(group),...(member?{user_id:numeric(user)}:{}),...(args.no_cache===undefined?{}:{no_cache:args.no_cache})}
  return Object.freeze({...base,group,user,kind:action==='get_group_info'?'group':member?'member':'members',params})
}

// A dedicated extension never accepts an arbitrary ID, content or second
// destination. Reuse the observed get_msg witness and the original read ACL.
export function planScopedSingleForward(action,args,source,caller,witnesses,now=Date.now()){
  if(!commandSingleForwardAction(action)||!object(args)||!source||caller?.canRetain!==true)return null
  const groupAction=action==='forward_group_single_msg', key=groupAction?'group_id':'user_id'
  const kind=groupAction?'group':'private',group=groupAction?id(source.group_id):'',actor=id(source.user_id),account=id(source.self_id)
  const peer=groupAction?'':actor,command=id(source.message_id,MESSAGE),forwarded=id(args.message_id,MESSAGE)
  if(source.message_type!==kind||!account||!actor||actor===account||!command||!forwarded||!only(args,[key,'message_id'])||
    !id(args[key])||id(args[key])!==(groupAction?group:peer)||caller.kind!==kind||caller.account!==account||caller.actor!==actor||
    caller.message!==command||caller.group!==group||caller.peer!==peer)return null
  const read=planScopedRead('get_msg',{message_id:forwarded},caller,witnesses,now), proof=read?.proof
  if(!proof||read.group!==group||read.peer!==peer||proof.kind!==kind||!integer(proof.order,1,Number.MAX_SAFE_INTEGER)||
     !integer(caller.order,proof.order,Number.MAX_SAFE_INTEGER)||!integer(proof.time*1000,now-120000,now+4000)||
     !integer(caller.time,proof.time,Number.MAX_SAFE_INTEGER))return null
  return Object.freeze({action,kind,group,peer,account,actor,command,forwarded,caller,read,
    params:Object.freeze({[key]:numeric(groupAction?group:peer),message_id:numeric(forwarded)})})
}

function readSegment(part){
  const safe=projectMessageSegment(part,{rich:true})
  if(!safe)return null
  if(['image','record','video','file'].includes(safe.type)){
    // SDK callers keep standard field names, but a gateway local path never
    // escapes in a get_msg/history/forward response.
    const file=safe.type==='file'?safe.data.name:safe.data.file_id
    if(file||safe.data.url)safe.data.file=file||safe.data.url
  }
  return safe
}

function forwardContents(rows,budget,depth=0){
  if(depth>2||!Array.isArray(rows)||!rows.length||rows.length>100||budget.nodes+rows.length>128)return null
  budget.nodes+=rows.length
  const result=[]
  for(const row of rows){
    if(!object(row))return null
    const wrapped=row.type==='node'&&object(row.data), member=wrapped?row.data:row
    const raw=member.message??member.content
    if(!Array.isArray(raw)||!raw.length||raw.length>128||budget.parts+raw.length>512)return null
    budget.parts+=raw.length
    const parts=[]
    for(const value of raw){
      const part=typeof value==='string'?{type:'text',data:{text:value}}:value
      if(part?.type==='node'){
        const branch=forwardContents([part],budget,depth+1)
        if(!branch)return null
        parts.push(branch[0])
      }else{
        const safe=readSegment(part)
        if(!safe)return null
        parts.push(safe)
      }
    }
    const identity=fields(member,['user_id','uin','nickname','name','time','message_id','message_seq','real_id'])
    const projected={...identity,message:parts,...(object(member.sender)?{sender:fields(member.sender,['user_id','nickname','card'])}:{})}
    result.push(wrapped?{type:'node',data:{...projected,content:parts}}:projected)
  }
  return result
}

function messageIdentity(row,plan,history){
  if(!object(row))return null
  const actor=id(row.user_id??row.sender?.user_id), message=id(row.message_id,MESSAGE)
  if(!actor||!message||(row.self_id!=null&&id(row.self_id)!==plan.account)||
    (row.sender?.user_id!=null&&id(row.sender.user_id)!==actor))return null
  const kind=plan.group?'group':'private'
  if((row.message_type!=null&&row.message_type!==kind)||(!history&&row.message_type!==kind))return null
  if(plan.group){
    if((row.group_id!=null&&id(row.group_id)!==plan.group)||(!history&&id(row.group_id)!==plan.group))return null
  }else if(row.group_id!=null||(actor!==plan.account&&actor!==plan.peer)||
    (row.target_id!=null&&id(row.target_id)!==(actor===plan.account?plan.peer:plan.account)))return null
  if(plan.proof&&(message!==plan.proof.message||actor!==plan.proof.actor||(plan.proof.time&&row.time!==plan.proof.time)))return null
  return {actor,id:message,group:plan.group||'',peer:plan.peer||''}
}

export function matchesSingleForwardSource(plan,value){
  // Identity suffices for asking the original gateway to forward by ID. Do
  // not parse, copy or reject message parts just because we cannot render them.
  return !!(commandSingleForwardAction(plan?.action)&&plan.read?.proof&&messageIdentity(value,plan.read,false))
}

function messageRow(row,plan,{history=false}={}){
  const identity=messageIdentity(row,plan,history)
  if(!identity||!Array.isArray(row.message)||!row.message.length||row.message.length>128)return null
  const messageParts=row.message.map(readSegment)
  if(messageParts.some(part=>!part))return null
  const raw=messageParts.every(part=>['text','at'].includes(part.type))?fields(row,['raw_message']):{}
  const data={...fields(row,['message_id','real_id','message_seq','message_type','sub_type','time','self_id','user_id','group_id','target_id','font']),...raw,
    sender:fields(row.sender,['user_id','nickname','card','sex','age','area','level','role','title']),message:messageParts}
  if(Buffer.byteLength(JSON.stringify(data),'utf8')>256*1024)return null
  return {...identity,data}
}

const counts=(row,keys)=>Object.fromEntries(keys.flatMap(key=>{
  const value=row[key]
  return integer(value,0,Number.MAX_SAFE_INTEGER)||typeof value==='string'&&/^\d{1,20}$/u.test(value)?[[key,value]]:[]
}))
const names=(row,keys)=>Object.fromEntries(keys.flatMap(key=>{
  const value=row[key]
  return typeof value==='string'&&value.length<=512&&!/[\u0000-\u001f\u007f]/u.test(value)?[[key,value]]:[]
}))
const matchedGroup=(value,group)=>value.group_id==null||id(value.group_id)===group

function groupFileRow(row, group, folder){
  if(!object(row)||!matchedGroup(row,group))return null
  const shared=row.group_id==null?{}:{group_id:row.group_id}
  if(folder){
    const folder_id=row.folder_id??row.folderId
    const selector=groupFolderFields({folder_id})
    if(!selector||!selector.folder_id&&folder_id!=='/'||row.folderId!=null&&row.folderId!==folder_id)return null
    return {...shared,folder_id,...names(row,['folder_name','creator_name']),
      ...counts(row,['creator','create_time','total_file_count']),
      ...(groupFolderFields({folder_id:row.parent_id})?.folder_id||row.parent_id==='/'?{parent_id:row.parent_id}:{})}
  }
  const proof=nativeFileUploadProof(row)
  if(!proof)return null
  return {...shared,...proof,...names(row,['file_name','uploader_name']),
    ...counts(row,['busid','uploader','file_size','size','upload_time','modify_time','dead_time','download_times'])}
}

function groupFileMetadata(plan,value){
  if(!object(value)||!matchedGroup(value,plan.group))return null
  const base=value.group_id==null?{}:{group_id:value.group_id}
  if(plan.action==='get_group_file_system_info'){
    const summary=counts(value,['file_count','limit_count','used_space','total_space'])
    return Object.keys(summary).length?{...base,...summary}:null
  }
  if(value.folder_id!=null||value.folder!=null){
    const selector=groupFolderFields(value)
    if(!selector||(selector.folder??selector.folder_id??'')!==plan.folder)return null
    Object.assign(base,fields(value,['folder_id','folder']))
  }
  const files=value.files??value.file_list, folders=value.folders??value.folder_list
  if(files==null&&folders==null)return null
  for(const [key,raw,isFolder] of [['files',files,false],['folders',folders,true]]){
    if(raw==null)continue
    if(!Array.isArray(raw)||raw.length>5000)return null
    const rows=raw.map(row=>groupFileRow(row,plan.group,isFolder))
    if(rows.some(row=>!row))return null
    base[key]=rows
  }
  if(typeof value.is_end==='boolean')base.is_end=value.is_end
  Object.assign(base,counts(value,['next_index']))
  return Buffer.byteLength(JSON.stringify(base),'utf8')<=1500*1024?base:null
}

// Policies use NapAtri's current original scope and per-author data grants.
// No result can make a cross-scope read succeed merely by supplying an ID.
export function projectScopedRead(plan,value,{groupAllowed,peerAllowed,recordAllowed}){
  if(plan.kind==='roster'){
    if(!Array.isArray(value)||value.length>5000)return null
    return plan.action==='get_group_list'?value.filter(row=>{const gid=id(row?.group_id);return gid&&groupAllowed(gid)}).map(row=>fields(row,groups)):
      value.filter(row=>{const peer=id(row?.user_id);return peer&&peerAllowed(peer)}).map(row=>fields(row,friends))
  }
  if(plan.group&&!groupAllowed(plan.group)||plan.peer&&!peerAllowed(plan.peer))return null
  if(plan.kind==='group-files')return groupFileMetadata(plan,value)
  if(plan.kind==='group')return object(value)&&id(value.group_id)===plan.group?fields(value,groups):null
  if(plan.kind==='member')return object(value)&&id(value.group_id)===plan.group&&id(value.user_id)===plan.user?fields(value,members):null
  if(plan.kind==='members'){
    if(!Array.isArray(value)||value.length>5000)return null
    return value.filter(row=>id(row?.group_id)===plan.group&&id(row?.user_id)).map(row=>fields(row,members))
  }
  if(plan.kind==='forward'||plan.kind==='asset-url'){
    const {group,peer,actor,message}=plan.proof
    if(!recordAllowed({group,peer,actor,id:message}))return null
    if(plan.kind==='asset-url'){
      const url=qqAttachmentUrl(value?.url)
      return url?{url}:null
    }
    const messages=forwardContents(value?.messages,{nodes:0,parts:0})
    return messages&&Buffer.byteLength(JSON.stringify(messages),'utf8')<=1500*1024?{messages}:null
  }
  if(plan.kind==='message'){
    const row=messageRow(value,plan)
    return row&&recordAllowed(row)?row.data:null
  }
  if(plan.kind==='history'){
    if(!object(value)||!Array.isArray(value.messages)||value.messages.length>plan.params.count)return null
    const messages=[]
    let bytes=0
    for(const item of value.messages){
      const row=messageRow(item,plan,{history:true})
      if(!row||!recordAllowed(row))continue
      bytes+=Buffer.byteLength(JSON.stringify(row.data),'utf8')
      if(bytes>1500*1024)return null // fail explicitly rather than truncate an approved page
      messages.push(row.data)
    }
    return {messages}
  }
  return null
}
