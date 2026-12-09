// Community packages keep their original AstrBot views and SDK. Only the
// parent frame transport is implemented here; plugin JS stays in its iframe.
(() => {
  'use strict'
  const pane = document.getElementById('tab-plugins')
  if (!pane || document.body.dataset.edition !== 'portable') return
  const el = (tag,text,cls) => {
    const node=document.createElement(tag)
    if(text!=null)node.textContent=String(text)
    if(cls)node.className=cls
    return node
  }
  const $ = id => pane.querySelector('#ast-'+id)
  const button = (text,act,primary=false) => {
    const b=el('button',text,primary?'act':'ghost'); b.type='button'; b.onclick=act
    if(busy)b.disabled=true
    return b
  }
  const base='/api/astrbot/'
  let ready=false, busy=false, everListed=false, lastHost='', statusSeq=0, page=0, total=0, query='', marketSeq=0, configId='', poll=null
  let activeView=null, viewSeq=0, limitsLoaded=false
  // 2026-12-08：插件安装队列（AstrBot 一次只稳定处理一个安装，串行排队）。
  let installQueue=[], installing=null, installStartedAt=0, installTimer=null
  let installButtons=new Map()
  let queueNoticeShown=false
  // 2026-12-08：安装队列落盘，刷新/重开页面不会把选好的安装项弄丢。
  const QUEUE_STORE='napatri.astrbot.queue.v1'
  const saveQueue=()=>{ try{ localStorage.setItem(QUEUE_STORE, JSON.stringify(installQueue.slice(0,20))) }catch{} }
  try{
    const saved=JSON.parse(localStorage.getItem(QUEUE_STORE)||'[]')
    if(Array.isArray(saved)) installQueue=saved.filter(j=>j&&j.body&&typeof j.label==='string').slice(0,20)
  }catch{}
  const LIMIT_FIELDS=Object.freeze([
    ['eventSend','limit-event'],['backgroundSend','limit-background'],
    ['commandSend','limit-command'],['noticeSend','limit-notice'],
  ])
  const LIMIT_DEFAULTS=Object.freeze({eventSend:false,backgroundSend:true,commandSend:true,noticeSend:true})
  const viewDialog=$('view'), CHANNEL='astrbot-plugin-page'
  const note = text => { $('note').textContent=text }
  const json = async (name, body, ms=8000) => {
    const r=await fetch(base+name,{...(body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),signal:AbortSignal.timeout(ms)})
    return r.json()
  }
  function controls(){
    $('start').disabled=busy||ready||lastHost==='starting'
    $('stop').disabled=busy||!ready
    for(const node of pane.querySelectorAll('[data-ast-limit]'))node.disabled=busy
    for(const node of pane.querySelectorAll('#ast-config-save,[data-ast-write],[data-ast-view-open]'))node.disabled=busy||!ready
    // 2026-12-08：安装/排队时不再锁搜索和翻页，可以随时浏览市场。
    $('prev').disabled=!ready||page===0
    $('next').disabled=!ready||(page+1)*30>=total
  }
  function paintLimits(limits){
    for(const [key,id] of LIMIT_FIELDS){
      const node=$(id)
      if(node)node.checked=typeof limits?.[key]==='boolean'?limits[key]:LIMIT_DEFAULTS[key]
    }
  }
  function limitBody(){
    const body={}
    for(const [key,id] of LIMIT_FIELDS)body[key]=$(id)?.checked===true
    return body
  }
  async function loadLimits(){
    try{
      const r=await json('limits')
      if(!r.ok)throw Error(r.msg||'未取得插件边界')
      paintLimits(r.limits);limitsLoaded=true
      const msg=$('limits-msg');if(msg)msg.textContent='初始值就是当前行为；改动保存后下一条插件请求生效。'
    }catch(e){
      const msg=$('limits-msg');if(msg)msg.textContent='读取插件边界失败：'+e.message
    }
  }
  async function saveLimits(){
    const msg=$('limits-msg')
    if(msg)msg.textContent='正在保存插件边界…'
    try{
      const r=await json('limits',limitBody())
      if(!r.ok)throw Error(r.msg||'没有保存')
      paintLimits(r.limits);limitsLoaded=true
      if(msg)msg.textContent='已保存；下一条插件请求开始按新边界执行。'
    }catch(e){if(msg)msg.textContent='没有保存：'+e.message}
  }
  // 2026-12-07：首次安装的进度条。字段来自 /api/astrbot/status 的 progress。
  function showProgress(info){
    const wrap=$('progress'), fill=$('progress-fill'), pct=$('progress-pct'), text=$('progress-text')
    if(!wrap||!fill||!pct||!text)return
    if(!info||ready){wrap.hidden=true;return}
    wrap.hidden=false
    const percent=Number(info.percent), indeterminate=!Number.isFinite(percent)
    fill.classList.toggle('indeterminate', indeterminate)
    fill.style.width=indeterminate?'':Math.max(0,Math.min(100,percent))+'%'
    pct.textContent=indeterminate?'':Math.round(percent)+'%'
    text.textContent=info.text||''
  }
  /* 2026-12-08：插件安装队列 + 进度。安装期间不锁页面，可继续翻市场、连着加下一个。 */
  function paintInstall(){
    const wrap=$('plugin-progress'), text=$('plugin-progress-text'), pct=$('plugin-progress-pct')
    const marketState=$('market-state')
    if(!installing){
      if(wrap)wrap.hidden=true
      if(marketState)marketState.textContent=''
      return
    }
    const secs=Math.max(0,Math.round((Date.now()-installStartedAt)/1000))
    const line='正在安装「'+installing.label+'」· 已用 '+secs+' 秒'
      +(installQueue.length?' · 队列还有 '+installQueue.length+' 个':'')
    if(wrap){ wrap.hidden=false; if(text)text.textContent=line+'（安装期间可以继续浏览市场、加下一个）'; if(pct)pct.textContent=installQueue.length?String(installQueue.length):'' }
    if(marketState)marketState.textContent=line
  }
  function markInstallButton(label, text){
    const b=installButtons.get(label)
    if(!b)return
    b.textContent=text||'安装'
    b.disabled=!!text
  }
  function startInstallClock(){
    clearInterval(installTimer)
    installTimer=setInterval(()=>{ if(installing)paintInstall() },1000)
  }
  async function pumpInstall(){
    if(installing||!installQueue.length||!ready)return
    const job=installQueue.shift()
    saveQueue()
    installing=job; installStartedAt=Date.now(); markInstallButton(job.label,'安装中…'); paintInstall(); startInstallClock()
    let feedback=''
    try{
      const r=await json('install',job.body,185000)
      feedback=r.msg||(r.ok?'操作已确认。':'操作没有完成。')
      if(r.ok&&typeof window.NapAtriFeedback?.result==='function')window.NapAtriFeedback.result('add',r,200)
    }catch{feedback='操作结果尚未确认，请刷新状态后再决定。'}
    finally{
      installing=null; clearInterval(installTimer); installTimer=null; markInstallButton(job.label,''); paintInstall(); saveQueue()
      try{ await status({silent:true}); if(ready){ await inventory(); await market(page) } }catch{}
      // The host confirms the target's registration. A market label (or a
      // repository URL) is not the installed plugin's internal name.
      note(feedback+(installQueue.length?' · 队列还剩 '+installQueue.length+' 个':''))
      controls()
      if(installQueue.length&&ready) void pumpInstall()
    }
  }
  function enqueueInstall(body,label){
    installQueue.push({body,label})
    saveQueue()
    markInstallButton(label,'排队中…')
    paintInstall()
    note('已加入安装队列：「'+label+'」（第 '+installQueue.length+' 个）。')
    if(!ready){ note('组件没有在运行；安装队列会在组件启动后继续。'); return }
    void pumpInstall()
  }
  async function retryFailedPlugins(){
    if(busy||!ready||installing)return
    busy=true;controls();note('正在重试加载失败的插件…')
    try{
      const r=await json('retry-failed',{},60000)
      note(r.ok?(r.failed&&r.failed.length?'仍有失败：'+r.failed.join('、')+'。可以点「重启组件后重试」再试一次。':'失败插件已重新加载。'):(r.msg||'重试失败。'))
      await inventory()
    }catch{note('重试结果未确认，点「刷新状态」看看。')}
    finally{busy=false;controls()}
  }
  async function restartRetryPlugins(){
    if(busy||installing)return
    if(installing||installQueue.length)return note('还有安装没完成，等它装完再重启组件，避免依赖装一半。')
    if(!await confirmAction('重启插件组件？\n\n所有插件会短暂下线（约 5–10 秒），然后重新加载失败的插件。NapAtri 自己的 QQ 连接不受影响。'))return
    busy=true;controls();note('正在重启组件并重新加载插件…')
    try{
      const r=await json('restart-retry',{},120000)
      note(r.ok?'组件已重启，插件已重新加载。':(r.msg||'重启后仍未就绪，点「刷新状态」再看。'))
      await status({silent:true})
      if(ready)await inventory()
    }catch{note('重启结果未确认，点「刷新状态」看看。')}
    finally{busy=false;controls()}
  }
  async function status({silent=false}={}){
    const seq=++statusSeq
    try {
      const r=await json('status')
      if(seq!==statusSeq)return
      ready=r.ok===true; lastHost=r.state
      const labels={ready:'运行中',starting:'正在准备',offline:'未连接',start_error:'启动未确认',python_missing:'缺少 Python 3.12'}
      const pill=$('host-state'); pill.textContent=(labels[r.state]||'待核验')+' · '+(r.version||'4.30.3'); pill.className='pill '+(ready?'on':'info')
      const provider=r.nativeRuntime?.provider, oneBot=r.nativeRuntime?.oneBot
      const modelNote=provider?.available?' · NapAtri 模型 '+provider.model+(provider.verified?'（已实测）':'（已绑定）'):r.nativeRuntime?' · 等待 NapAtri 模型服务连接':''
      const platformNote=oneBot?(oneBot.verified?' · OneBot 原生命令平台已核验':' · 等待 OneBot 账号核验'):''
      const hooks=r.nativeRuntime?.plainRequest
      const hookNote=hooks&&Array.isArray(hooks.handlers)&&hooks.handlers.length
        ? ' · 首批宿主请求钩子 '+hooks.handlers.length+' 项'+(hooks.completed>0?'（回调 '+hooks.completed+' 次）':'（待轮次验收）') : ''
      if(!silent || r.state==='starting' || !ready)note(r.msg || (ready?'AstrBot 组件在线；维护插件不会改变 NapAtri 的 QQ 范围。'+modelNote+platformNote+hookNote:''))
      showProgress(r.progress)
      controls()
      if(!limitsLoaded)void loadLimits()
      if(ready && !everListed){everListed=true; await Promise.allSettled([inventory(),market(0)])}
      if(ready && installQueue.length && !installing){
        if(!queueNoticeShown){queueNoticeShown=true;note('已恢复 '+installQueue.length+' 个待安装项，正在继续…')}
        void pumpInstall()
      }
      if(!ready){
        everListed=false; $('installed').replaceChildren(el('p','组件启动后可以看已安装插件。','muted'))
        $('market').replaceChildren(el('p','启动组件即可在这里搜索。官方目录也可直接打开。','muted'))
      }
      clearTimeout(poll)
      if(r.state==='starting' && !pane.hidden)poll=setTimeout(()=>status(),2200)
    } catch { if(seq===statusSeq){note('未能读取组件状态；不影响 NapAtri 原对话。');controls()} }
  }
  function listLine(title,detail){
    const row=el('div',null,'ast-plugin')
    const main=el('div',null,'ast-plugin-copy'); main.append(el('strong',title),el('p',detail||'没有描述','muted'))
    const acts=el('div',null,'ast-plugin-actions'); row.append(main,acts)
    return {row,main,acts}
  }
  function clearView(){
    ++viewSeq
    if(activeView){
      clearTimeout(activeView.timer)
      activeView.abort.abort()
      for(const c of activeView.streams.values())c.abort()
      activeView=null
    }
    $('view-content').replaceChildren()
  }
  function viewStatus(text){$('view-status').hidden=!text;$('view-status').textContent=text||''}
  function viewPost(view,payload){
    if(activeView!==view||!view.frame?.contentWindow)return
    view.frame.contentWindow.postMessage({channel:CHANNEL,session:view.bridgeSession,...payload},'*')
  }
  async function openView(plugin,page){
    if(!ready||busy||!plugin.enabled)return
    clearView();const seq=viewSeq
    $('view-title').textContent=(plugin.title||plugin.name)+' · '+(page.title||page.name)
    viewStatus('正在打开 AstrBot 原版页面…')
    if(!viewDialog.open)viewDialog.showModal()
    try{
      const theme=document.documentElement.dataset.theme==='dark'?'dark':'light'
      const r=await json('view-entry?'+new URLSearchParams({id:plugin.id,view:page.name,theme}),undefined,15000)
      if(seq!==viewSeq||!viewDialog.open)return
      if(!r.ok||typeof r.session!=='string'||!r.context)throw Error(r.msg||'原插件没有返回页面入口。')
      const src=new URL(r.page.content_path,location.origin)
      if(src.origin!==location.origin||!src.pathname.startsWith('/api/v1/plugins/'))throw Error('原页面入口无效。')
      const frame=el('iframe');frame.title=page.title||page.name
      frame.setAttribute('sandbox','allow-scripts allow-forms allow-downloads')
      frame.referrerPolicy='no-referrer';frame.className='ast-view-frame'
      const view={frame,token:r.session,context:r.context,bridgeSession:crypto.randomUUID(),abort:new AbortController(),streams:new Map(),ready:false,bound:false}
      activeView=view
      frame.src=src.pathname+src.search
      $('view-content').replaceChildren(frame)
      view.timer=setTimeout(()=>{if(activeView===view&&!view.ready)viewStatus('原版页面尚未确认连接；可关闭后重新打开。')},15000)
    }catch(e){if(seq===viewSeq)viewStatus(e.message||'无法打开原页面。')}
  }
  function apiUrl(view,endpoint,params){
    const raw=typeof endpoint==='string'?endpoint.trim().replace(/^\/+/, ''):''
    if(!raw||/[\\?#]/u.test(raw)||raw.includes('://'))throw Error('原插件接口须为插件内相对路径。')
    const segments=raw.split('/')
    if(segments.some(s=>!s||s==='.'||s==='..'))throw Error('无效的插件接口。')
    const url=new URL('/api/astrbot/view-api/'+encodeURIComponent(view.token)+'/'+segments.map(encodeURIComponent).join('/'),location.origin)
    if(params&&typeof params==='object')for(const [key,value] of Object.entries(params)){
      if(value==null)continue
      if(Array.isArray(value))for(const v of value)url.searchParams.append(key+'[]',String(v))
      else url.searchParams.set(key,typeof value==='object'?JSON.stringify(value):String(value))
    }
    return url
  }
  async function responseValue(response){
    const text=await response.text();let value
    try{value=JSON.parse(text)}catch{value=text}
    if(!response.ok||value?.status==='error')throw Error(value?.message||value?.msg||text.slice(0,300)||('HTTP '+response.status))
    return value?.data??value
  }
  function fileName(header){
    const utf8=/filename\*=UTF-8''([^;]+)/i.exec(header||'')
    if(utf8)try{return decodeURIComponent(utf8[1])}catch{}
    return /filename="?([^";]+)"?/i.exec(header||'')?.[1]||'download.bin'
  }
  async function readSse(view,id,response,controller){
    const reader=response.body.getReader(),decoder=new TextDecoder()
    let buffer='',lastEventId=''
    function drain(flush=false){
      // Normalize complete lines, keeping a trailing CR until the next chunk.
      const normalized=buffer.replace(/\r\n/g,'\n').replace(/\r(?!$)/g,'\n')
      const blocks=normalized.split('\n\n')
      buffer=flush?'':blocks.pop()
      for(const block of blocks){
        let eventType='message';const data=[]
        for(const line of block.split('\n')){
          if(!line||line[0]===':')continue
          const index=line.indexOf(':'),key=index<0?line:line.slice(0,index),value=(index<0?'':line.slice(index+1)).replace(/^ /,'')
          if(key==='event')eventType=value||'message'
          else if(key==='data')data.push(value)
          else if(key==='id'&&!value.includes('\0'))lastEventId=value
        }
        if(data.length)viewPost(view,{kind:'sse_message',subscriptionId:id,eventType,lastEventId,data:data.join('\n')})
      }
    }
    try{
      while(!controller.signal.aborted){const {done,value}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});drain()}
      buffer+=decoder.decode();drain(true)
      if(!controller.signal.aborted)viewPost(view,{kind:'sse_state',subscriptionId:id,state:'closed'})
    }catch{if(!controller.signal.aborted)viewPost(view,{kind:'sse_state',subscriptionId:id,state:'error'})}
    finally{if(view.streams.get(id)===controller)view.streams.delete(id);reader.releaseLock()}
  }
  async function handleViewRequest(view,message){
    const {requestId,action}=message
    if(typeof requestId!=='string'||requestId.length>200)return
    const respond=(ok,data)=>viewPost(view,{kind:'response',requestId,ok,...(ok?{data}:{error:String(data)})})
    try{
      if(action==='sse:unsubscribe'){
        const id=String(message.subscriptionId||'');view.streams.get(id)?.abort();view.streams.delete(id);respond(true,{subscriptionId:id});return
      }
      const url=apiUrl(view,message.endpoint,message.params)
      if(action==='api:get'||action==='api:post'){
        const options=action==='api:post'?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(message.body??{})}:{}
        respond(true,await responseValue(await fetch(url,{...options,signal:view.abort.signal,redirect:'error'})));return
      }
      if(action==='files:upload'){
        const source=message.fileBuffer??message.file
        if(!(source instanceof ArrayBuffer)&&!ArrayBuffer.isView(source)&&!(source instanceof Blob))throw Error('缺少上传文件。')
        const blob=source instanceof Blob?source:new Blob([source],{type:message.fileType||'application/octet-stream'})
        const form=new FormData();form.append('file',blob,String(message.fileName||'upload.bin'))
        respond(true,await responseValue(await fetch(url,{method:'POST',body:form,signal:view.abort.signal,redirect:'error'})));return
      }
      if(action==='files:download'){
        const r=await fetch(url,{signal:view.abort.signal,redirect:'error'});if(!r.ok)await responseValue(r)
        const name=String(message.filename||fileName(r.headers.get('content-disposition'))).split(/[\\/]/u).pop()||'download.bin'
        const blob=URL.createObjectURL(await r.blob());const a=el('a');a.href=blob;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(blob),1000)
        respond(true,{filename:name});return
      }
      if(action==='sse:subscribe'){
        const id=String(message.subscriptionId||'');if(!id)throw Error('缺少订阅 ID。')
        view.streams.get(id)?.abort();const controller=new AbortController();view.streams.set(id,controller)
        try{
          const response=await fetch(url,{headers:{Accept:'text/event-stream'},signal:AbortSignal.any([view.abort.signal,controller.signal]),redirect:'error'})
          if(!response.ok)await responseValue(response)
          if(!response.body||!response.headers.get('content-type')?.includes('text/event-stream'))throw Error('原插件没有返回事件流。')
          respond(true,{subscriptionId:id});viewPost(view,{kind:'sse_state',subscriptionId:id,state:'open'});void readSse(view,id,response,controller)
        }catch(error){controller.abort();view.streams.delete(id);throw error}
        return
      }
      throw Error('当前页面不具备此 AstrBot SDK 能力：'+String(action))
    }catch(e){respond(false,e.message||'原插件请求失败。')}
  }
  window.addEventListener('message',event=>{
    const view=activeView,message=event.data
    if(!view||event.source!==view.frame.contentWindow||event.origin!=='null'||message?.channel!==CHANNEL)return
    if(message.session&&message.session!==view.bridgeSession)return
    if(view.bound&&message.session!==view.bridgeSession)return
    if(message.kind==='ready'){
      if(view.ready&&!message.session)return
      view.ready=true;clearTimeout(view.timer);viewStatus('')
      viewPost(view,{kind:'context',context:view.context});return
    }
    if(message.kind==='request'&&view.ready){
      if(message.session===view.bridgeSession)view.bound=true
      void handleViewRequest(view,message)
    }
  })
  $('view-close').onclick=()=>viewDialog.close()
  viewDialog.addEventListener('close',clearView)
  async function inventory(){
    if(!ready)return
    const out=$('installed')
    try {
      const r=await json('plugins'); if(!r.ok)throw Error(r.msg||'未取得安装清单')
      const rows=r.plugins.map(p=>{
        const {row,main,acts}=listLine(p.title||p.name,p.desc)
        const pages=Array.isArray(p.pages)?p.pages:[]
        main.append(el('span',p.version||'版本未登记','tag'),el('span',!p.enabled?'已停用':p.verified?'本次文字结果已验证':'已加载 · 功能待验收','tag'))
        if(pages.length)main.append(el('span','原生页面 '+pages.length,'tag'))
        if(p.commands.length)main.append(el('code',p.commands.slice(0,12).join('　'),'ast-commands'))
        const toggle=button(p.enabled?'停用':'启用',()=>mutate('enable',{id:p.id,enabled:!p.enabled}),!p.enabled)
        toggle.dataset.astWrite=''; acts.append(toggle)
        if(p.configurable){const c=button('配置',()=>openConfig(p));c.dataset.astWrite='';acts.append(c)}
        for(const view of pages){
          const open=button('打开 '+(view.title||view.name),()=>openView(p,view),true)
          if(p.enabled)open.dataset.astViewOpen='';else open.disabled=true
          open.title='AstrBot 原生插件页面';acts.append(open)
        }
        for(const standalone of Array.isArray(p.standaloneViews)?p.standaloneViews:[]){
          try{
            const url=new URL(standalone.url)
            if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||!url.port)continue
            const link=el('a','打开独立控制台 ↗','tertiary');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';acts.append(link)
            main.append(el('span','原版独立 WebUI','tag'))
          }catch{}
        }
        return row
      })
      for(const n of r.failed||[]){
        const line=el('p',null,'note warning')
        line.append(el('span',n+' · AstrBot 加载失败。'))
        const retry=button('重试加载',()=>retryFailedPlugins());retry.dataset.astWrite=''
        const deep=button('重启组件后重试',()=>restartRetryPlugins());deep.dataset.astWrite=''
        line.append(' ',retry,' ',deep)
        rows.push(line)
      }
      out.replaceChildren(...(rows.length?rows:[el('p','还没有社区插件。可在下方市场搜索并安装。','muted')]))
    } catch(e){out.replaceChildren(el('p','读取失败：'+e.message,'note warning'))}
  }
  async function market(next,refresh=false){
    if(!ready)return
    const seq=++marketSeq; page=next
    installButtons=new Map()
    const out=$('market'); out.replaceChildren(el('p','正在读取 AstrBot 官方目录…','muted'))
    try{
      const r=await json('market?'+new URLSearchParams({q:query,page:String(page),refresh:refresh?1:0}),undefined,21000)
      if(seq!==marketSeq)return
      if(!r.ok)throw Error(r.msg||'未取得官方目录')
      total=r.total
      const rows=r.plugins.map(p=>{
        const {row,main,acts}=listLine(p.name,p.desc)
        main.append(el('span','未做 NapAtri 兼容验证','tag'))
        if(p.version)main.append(el('span',p.version,'tag'))
        if(p.requires)main.append(el('span','AstrBot '+p.requires,'tag'))
        if(Array.isArray(p.platforms)&&p.platforms.length)main.append(el('span','平台：'+p.platforms.join('、'),'tag'))
        if(typeof p.repo==='string'&&/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\/|$)/u.test(p.repo)){
          const source=el('a','源码 ↗','tertiary');source.href=p.repo;source.target='_blank';source.rel='noreferrer';acts.append(source)
        }
        const install=button('安装',()=>confirmInstall({id:p.id},p.name),true);install.dataset.astWrite='';acts.append(install)
        installButtons.set(p.name,install)
        return row
      })
      if(r.cached)rows.unshift(el('p','显示上次取得的官方目录；可点「更新目录」。','muted'))
      out.replaceChildren(...(r.total?rows:[...rows,el('p','没有匹配的插件。','muted')]))
      $('paging').hidden=total<=30; $('page').textContent='第 '+(page+1)+' 页 · '+total+' 项'
      controls()
    }catch(e){if(seq===marketSeq)out.replaceChildren(el('p','市场暂不可用：'+e.message+'；已有插件不受影响。','note warning'))}
  }
  async function mutate(action, body){
    if(busy)return
    busy=true;controls(); note(action==='install'?'交给 AstrBot 安装原版包；请等待，不要重复点。':'正在处理…')
    let feedback=''
    try{
      const r=await json(action,body,action==='install'?185000:35000)
      feedback=r.msg || (r.ok?'操作已确认。':'操作没有完成。')
      if(r.ok){
        if(action==='start'){lastHost='starting';await status()}
        else{
          // A stop reply acknowledges intent; let the host close its endpoint before reporting offline.
          if(action==='stop')await new Promise(resolve=>setTimeout(resolve,500))
          await status({silent:true});if(ready)await inventory()
          if(action==='stop' && !ready)feedback='插件入口已经离线，NapAtri 普通聊天不受影响。'
        }
      }
      if(action!=='start' && typeof window.NapAtriFeedback?.result==='function')window.NapAtriFeedback.result(action==='config'?'save':action==='install'?'add':'operation',r,200)
    }catch{feedback='操作结果尚未确认，请刷新状态后再决定。'}
    finally{busy=false;controls();note(feedback);if(action==='start'&&!ready&&!pane.hidden){clearTimeout(poll);poll=setTimeout(()=>status(),1400)}}
  }
  async function confirmInstall(body,label){
    if(!ready)return
    if(!await confirmAction('安装「'+label+'」？\n\n将使用原版仓库的 Python 代码与依赖。请只安装信任的插件；收录不等于已兼容。'))return
    enqueueInstall(body,label)
  }
  async function openConfig(p){
    if(busy||!ready)return
    try{
      const r=await json('config',{id:p.id})
      if(!r.ok)throw Error(r.msg||'未取得配置')
      configId=p.id; $('config-name').textContent=p.title||p.name
      $('config-values').value=JSON.stringify(r.values,null,2)
      $('config').hidden=false; $('config').open=true; $('config-values').focus()
    }catch(e){note('无法读取插件配置：'+e.message)}
  }
  $('config-close').onclick=()=>{$('config').hidden=true; $('config-values').value=''; configId=''}
  $('config-save').onclick=()=>{
    if(!configId||busy)return
    try{const values=JSON.parse($('config-values').value);if(!values||Array.isArray(values)||typeof values!=='object')throw Error();return mutate('config',{id:configId,values})}
    catch{note('配置须为 JSON 对象；未提交。')}
  }
  $('start').onclick=async()=>{if(await confirmAction('启动 AstrBot 插件组件？\n\n首次会在本机数据目录安装 AstrBot 4.30.3 及 Python 依赖，不改变系统 Python，也不会登录 QQ。通常约 15–20 分钟，请勿重复点。'))return mutate('start',{indexUrl:$('pip-source').value})}
  $('stop').onclick=()=>mutate('stop',{})
  $('refresh').onclick=async()=>{await status();if(ready)await inventory()}
  try{const saved=localStorage.getItem('napatri.astrbot.pip');if(saved&&[...$('pip-source').options].some(o=>o.value===saved))$('pip-source').value=saved}catch{}
  $('pip-source').onchange=()=>{try{localStorage.setItem('napatri.astrbot.pip',$('pip-source').value)}catch{}}
  $('search').onsubmit=e=>{e.preventDefault();if(!ready){note('先启动 AstrBot 插件组件，再搜索市场。');return}query=$('query').value.trim();void market(0)}
  $('repo-form').onsubmit=e=>{e.preventDefault();if(!ready){note('先启动 AstrBot 插件组件，再安装插件。');return}const repo=$('repo').value.trim();if(repo)return confirmInstall({repo},repo)}
  $('market-refresh').onclick=()=>market(0,true)
  $('prev').onclick=()=>market(page-1); $('next').onclick=()=>market(page+1)
  for(const [,id] of LIMIT_FIELDS){const node=$(id);if(node)node.onchange=()=>void saveLimits()}
  window.NapAtriAstrBot=Object.freeze({enter:status})
  void loadLimits()
  if(!pane.hidden)void status()
  // 2026-12-08：上次没装完的队列（存在 localStorage）在页面加载时自动续装，
  // 哪怕用户当前不在插件页，也不会“选好的安装项凭空消失”。
  else if(installQueue.length)void status({silent:true})
})()
