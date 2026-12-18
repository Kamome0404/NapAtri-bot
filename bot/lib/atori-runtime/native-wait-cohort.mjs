// One temporary membership view of the existing NapAtri lane. It never
// classifies an input, moves its reply target, issues a permit or sends QQ.
export function createPluginWaitCohort(initial, {eligible, live, text, dependencies=()=>[]}){
  const seed=[...initial], rows=[...seed], controller=new AbortController()
  const deps=new Set(seed.flatMap(dependencies))
  const messageId=row=>String(row?.packet?.message_id??'')
  let receiver, attachmentBoundary, next=seed.length, working=false, settled=false
  function attachBoundary(test){
    if(!settled&&!controller.signal.aborted&&typeof test==='function'&&!attachmentBoundary)attachmentBoundary=test
  }
  const current=()=>{
    if(controller.signal.aborted)return false
    try{return live(rows)===true}catch{return false}
  }
  async function pump(){
    if(working||settled||typeof receiver!=='function')return
    working=true
    try{
      while(!settled&&next<rows.length){
        if(!current()){controller.abort('wait_source_changed');return}
        const offset=next++
        if(await receiver(rows[offset].packet,offset)!==true&&!settled){
          controller.abort('wait_followup_not_accepted')
          return
        }
      }
    }catch{if(!settled)controller.abort('wait_followup_error')}
    finally{working=false}
  }
  function attachFollow(fn){
    if(settled||controller.signal.aborted||receiver!==undefined)return
    receiver=typeof fn==='function'?fn:null
    if(receiver===null&&rows.length>seed.length)controller.abort('wait_followup_unavailable')
    else void pump()
  }
  function refresh(prefix,blocked=false,exactBarrier){
    if(settled||controller.signal.aborted)return
    if(blocked&&exactBarrier&&attachmentBoundary&&!working&&next===rows.length&&
       Array.isArray(prefix)&&prefix.length===rows.length&&rows.every((row,i)=>row===prefix[i])){
      let kept=false
      try{kept=attachmentBoundary(exactBarrier)===true}catch{}
      if(kept){controller.abort('wait_attachment_boundary');return}
    }
    if(blocked||!Array.isArray(prefix)||prefix.length<rows.length||prefix.length>8||
      rows.some((row,i)=>row!==prefix[i])||prefix.some(row=>!eligible(row))||
      prefix.reduce((size,row)=>size+Buffer.byteLength(text(row),'utf8'),0)>12000){
      controller.abort('wait_boundary_changed')
      return
    }
    if(prefix.length===rows.length)return
    if(receiver===null){controller.abort('wait_followup_unavailable');return}
    for(const row of prefix.slice(rows.length)){
      rows.push(row)
      for(const dependency of dependencies(row))deps.add(dependency)
    }
    void pump()
  }
  async function prepare(port){
    try{
      const native=await port(seed.map(row=>row.packet),{current,signal:controller.signal,attachFollow,attachBoundary})
      if(!native||!current()||native.current?.()!==true)return null
      const ids=Array.isArray(native.memberIds)?native.memberIds:seed.map(messageId)
      if(ids.length!==rows.length||ids.some((value,i)=>value!==messageId(rows[i])))return null
      return Object.freeze({...native,memberIds:Object.freeze([...ids]),current:()=>current()&&native.current()===true})
    }catch{return null}
    finally{settled=true}
  }
  return Object.freeze({controller,deps,refresh,prepare})
}

export function matchingPluginWait(wait,batch){
  if(!wait||batch?.kind!=='batch'||batch.cutThrough||!Array.isArray(wait.memberIds)||
    batch.members.length!==wait.memberIds.length||batch.members.some((row,i)=>row.eventId!==wait.memberIds[i]))return null
  try{return wait.current()===true?wait:null}catch{return null}
}

export const syncPort = (fn, ...args) => {
  try {
    const result = fn?.(...args)
    if (result instanceof Promise) { void result.catch(() => {}); return null }
    return result
  } catch { return null }
}

// Both original reply lanes use the same admitted wait handoff. No callback
// can replace the lane's source, model auth, policy or confirmed-send claim.
export function prepareAfterPluginWait(nativeWait, prepareRequest) {
  if (!nativeWait && typeof prepareRequest !== 'function') return undefined
  return async options => {
    const waiting = syncPort(nativeWait?.current) === true ? nativeWait : null
    if (waiting?.stopped) return waiting
    const base = typeof prepareRequest === 'function' ? await prepareRequest({...options,waitTicket:waiting?.ticket}) : null
    if (!waiting || syncPort(waiting.current)!==true || base?.stopped) return base
    const prior = base?.patch || {system:'',before:[],after:[]}
    const extra = waiting.patch || (waiting.tail ? {system:'',before:[],after:[waiting.tail]} : null)
    if (!extra) return base
    const patch = {system:[prior.system,extra.system].filter(Boolean).join('\n\n'),
      before:[...prior.before,...extra.before],after:[...prior.after,...extra.after]}
    const withPatch = !!(patch.system || patch.before.length || patch.after.length)
    return {...base, patch:withPatch?patch:null,
      current:()=>syncPort(waiting.current)===true && (!base || syncPort(base.current)===true),
      useNativeWait:true,observeResponse:base?.observeResponse??waiting.afterModel}
  }
}
