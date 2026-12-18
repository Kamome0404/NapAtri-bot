// The original admitted media reply's one model completion. No network or
// QQ action is owned here: the host provides the model and settled receipts.
import { withPluginRequestText } from './atori-runtime/turn.mjs'
import { confirmedNativeSend, isDecoratedResult } from './portable-astrbot-send.mjs'

const MAX_TEXT=16000
const literal=(x,n=MAX_TEXT)=>typeof x==='string'&&x.trim()&&!x.includes('\0')&&Buffer.byteLength(x,'utf8')<=n
const yes=fn=>{try{return fn?.()===true}catch{return false}}

export function createRichReplyStage({current,prepare,anchor,transient=false,maxRequestBytes=28000}){
  let attempted=false,hooks,raw,usedPatch=false,edited=false,finished=false,veto=false,structured=null
  const pluginCurrent=()=>yes(current)&&yes(hooks?.current)
  async function model(messages,run,signal){
    if(attempted||!yes(current)||signal?.aborted)return run(messages)
    attempted=true
    try{hooks=await prepare(signal)}catch{}
    if(!pluginCurrent())return run(messages)
    if(hooks.stopped===true){veto=true;return ''}
    const last=messages.length-1
    const candidate=hooks.patch&&typeof messages[last]?.content==='string'&&withPluginRequestText(messages,last,hooks.patch)
    if(candidate&&Buffer.byteLength(JSON.stringify(candidate),'utf8')<=maxRequestBytes){messages=candidate;usedPatch=true}
    let usage
    raw=await run(messages,value=>{usage=value})
    if(!literal(raw)||!pluginCurrent()||signal?.aborted)return usedPatch&&!pluginCurrent()?'':raw
    let output=raw
    if(typeof hooks.observeResponse==='function'){
      let next
      try{next=await hooks.observeResponse(output,signal,...(usage?[{usage}]:[]))}catch{}
      if(pluginCurrent()){
        if(next?.stopped===true){veto=true;return ''}
        if(literal(next?.text)){output=next.text;edited=true}
      }
    }
    if((usedPatch||!hooks.patch)&&pluginCurrent()&&typeof hooks.decorateResult==='function'){
      let result
      try{result=await hooks.decorateResult(output,signal,{allowStructured:true})}catch{}
      if(pluginCurrent()){
        if(result?.stopped===true){veto=true;return ''}
        if(isDecoratedResult(result?.plan)&&result.plan.anchor===anchor){structured=result.plan;edited=true}
        else if(literal(result?.text)){output=result.text;edited=true}
      }
    }
    return (usedPatch||edited)&&!pluginCurrent()?'':output
  }
  function settle(records,expected){
    if(finished||veto||transient||structured||!literal(raw)||!pluginCurrent()||!usedPatch&&hooks.patch||typeof hooks.confirmDelivered!=='function'||
       !Array.isArray(records)||!Number.isInteger(expected)||expected<1||expected>6||records.length!==expected)return false
    let last=0
    const seen=new Set(),receipts=[]
    for(const row of records){
      const proof=confirmedNativeSend(row?.receipt), id=String(proof?.message_id??'')
      if(!id||id===anchor||seen.has(id)||!literal(row?.text,4000)||!Number.isSafeInteger(row?.at)||row.at<last||row.at>Date.now()+1000)return false
      seen.add(id);last=row.at;receipts.push({id,text:row.text,at:row.at})
    }
    if(!pluginCurrent())return false
    finished=true
    try{void Promise.resolve(hooks.confirmDelivered({modelText:raw,receipts})).catch(()=>{})}catch{return false}
    return true
  }
  function settleStructured(records){
    if(finished||veto||transient||!structured||!literal(raw)||!pluginCurrent()||typeof hooks.confirmDelivered!=='function'||
      !Array.isArray(records)||records.length!==structured.parts.length)return false
    const receipts=[],seen=new Set()
    let last=0
    for(const [index,row] of records.entries()){
      const expected=structured.parts[index],id=row?.receiptId
      if(typeof id!=='string'||!/^[-]?[1-9][0-9]{0,19}$/u.test(id)||id===anchor||seen.has(id)||row.kinds!==expected.kinds||row.text!==expected.text||
        !Number.isSafeInteger(row.at)||row.at<last||row.at>Date.now()+1000)return false
      seen.add(id);last=row.at;receipts.push({id,text:row.text,at:row.at,kinds:row.kinds})
    }
    if(!pluginCurrent())return false
    finished=true
    try{void Promise.resolve(hooks.confirmDelivered({modelText:raw,receipts})).catch(()=>{})}catch{return false}
    return true
  }
  return Object.freeze({model,settle,settleStructured,structured:()=>structured,replyCurrent:()=>!veto&&(!(usedPatch||edited)||pluginCurrent())})
}
