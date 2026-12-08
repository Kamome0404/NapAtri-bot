// A configured native plugin's one send operation on the existing QQ lane.
// No scheduler, command context, HTTP write endpoint or broadcast grant here.
import { createHash } from 'node:crypto'
import { confirmedNativeSend } from './portable-astrbot-send.mjs'

export const CONFIGURED_SESSION_PROTOCOL='napatri-configured-session-v1'
const DUPLICATE_MS=120_000
export function createConfiguredSessionLane({allowed,privateGate,transmit,noteGroupReceipt,log=()=>{},now=Date.now}){
  const flights=new Set(), attemptedDigests=new Map(), unconfirmedTargets=new Map()
  return async function submit(plan, current){
    const {type,peer,packets}=plan
    const target=type+':'+peer, isPrivate=type==='private'
    const permit=()=>current()===true&&allowed(type,peer)===true
    if(!permit()||flights.has(target)||flights.size>=6)return {state:'denied',receipts:[]}
    const digest=createHash('sha256').update(JSON.stringify(packets)).digest('hex')
    const stamp=now()
    for(const [key,expires] of attemptedDigests)if(expires<=stamp)attemptedDigests.delete(key)
    for(const [key,expires] of unconfirmedTargets)if(expires<=stamp)unconfirmedTargets.delete(key)
    if(attemptedDigests.has(digest)||unconfirmedTargets.has(target))return {state:'duplicate',receipts:[]}
    if(attemptedDigests.size>=512)return {state:'denied',receipts:[]}
    const gate=isPrivate?privateGate():null, token=gate?.acquire(peer)
    if(isPrivate&&!token)return {state:'denied',receipts:[]}
    flights.add(target)
    const receipts=[], receiptIds=new Set()
    let attempted=false, ambiguous=false, state='denied'
    try{
      for(const payload of packets){
        if(!permit())break
        attempted=true
        attemptedDigests.set(digest,now()+DUPLICATE_MS)
        try{
          const response=await transmit(payload)
          const proof=current()===true&&confirmedNativeSend(response)
          if(!proof||receiptIds.has(String(proof.message_id))){ambiguous=true;state='unconfirmed';break}
          receiptIds.add(String(proof.message_id));receipts.push(proof)
        }catch(error){
          ambiguous=error?._pilotExplicitReject!==true
          state=ambiguous?'unconfirmed':'rejected'
          break
        }
      }
      if(receipts.length===packets.length)state='confirmed'
      else if(receipts.length)state='partial'
    }catch{
      ambiguous=attempted;state=receipts.length?'partial':attempted?'unconfirmed':'denied'
    }finally{
      if(attempted)attemptedDigests.set(digest,now()+DUPLICATE_MS)
      // An adapter/core fallback can offer a differently encoded copy after
      // timeout. Keep only this target from retransmitting the unknown send.
      if(ambiguous)unconfirmedTargets.set(target,now()+DUPLICATE_MS)
      flights.delete(target)
      if(token){
        try{if(!gate.finish(peer,token,ambiguous?'unknown':receipts.length?'sent':'blocked'))log('后台私聊额度状态未确认')}catch{}
      }
      if(!isPrivate&&receipts.length)try{noteGroupReceipt(peer)}catch{}
    }
    try{
      if(state==='confirmed')log('已配置的插件会话收到真实 QQ 回执')
      else if(state==='partial'||state==='unconfirmed')log('后台会话仅部分获回执或结果未知，不重发')
    }catch{}
    return {state,receipts}
  }
}
