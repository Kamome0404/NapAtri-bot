/* Browser-only result presentation. It never sends a request or changes a setting. */
(function (root) {
  'use strict'
  const verbs = Object.freeze({ operation:'操作', apply:'应用', add:'添加', save:'保存' })
  const paths = new Map(Object.entries({
    save: [
      '/api/config','/api/install/gateway','/api/install/event-memory','/api/install/operator-consent','/api/install/group-memory',
      '/api/install/media','/api/install/space','/api/persona-editor/save','/api/stickers/settings','/api/stickers/tags',
      '/api/autonomy/switches','/api/qzone/runtime-tool','/api/features/qzone/grant',
    ],
    apply: ['/api/install/activate','/api/install/qq/select'],
    add: ['/api/persona-editor/create-file','/api/persona-editor/create-table','/api/persona-editor/register','/api/features/space/submit'],
    operation: [
      '/api/bot/start','/api/bot/stop','/api/bot/restart','/api/install/qq/launch','/api/persona-editor/delete-file',
      '/api/toggle','/api/roster/action','/api/roster/features','/api/official/grant','/api/memory/gap/resume',
      '/api/autonomy/control','/api/autonomy/send/grant','/api/autonomy/send/revoke',
      '/api/experience/review','/api/forget','/api/stickers/remove','/api/features/space/pause','/api/features/space/cancel',
      '/api/features/space/resolve','/api/features/qzone/repair',
    ],
  }).flatMap(([kind, list]) => list.map(path => [path,kind])))
  function kindOf(path, body) {
    if (path === '/api/install/save' || path === '/api/install/qq/save') return body?.activate === true ? 'apply' : 'save'
    if (path === '/api/stickers/groups') return body?.action === 'create' ? 'add' : body?.action === 'select' ? 'apply' : null
    return paths.get(path) || null
  }
  const clean = value => typeof value === 'string' ? value.replace(/\s+/gu,' ').trim().slice(0,126) : ''
  function ticket(kind, outcome, detail) {
    const label = Object.hasOwn(verbs,kind) ? verbs[kind] : verbs.operation
    const headings = { success:label+'成功', failure:label+'失败', unknown:label+'未确认', partial:'部分'+label+'成功', unchanged:'没有改动', info:'提示' }
    return { outcome, title:headings[outcome] || headings.info, detail:clean(detail) }
  }
  const uncertain = value => typeof value === 'string' && /(?:^|[_-])(?:unknown|unconfirmed|uncertain|timeout|timed_out)(?:$|[_-])/iu.test(value)
  function fromReply(kind, reply, http) {
    if (!kind) return null
    if (reply?.cancelled === true) return null
    const detail = clean(reply?.msg || reply?.note || reply?.reason)
    const nested = reply?.result
    const pending = [reply?.state, reply?.status, reply?.error, nested?.status, nested?.reason].some(uncertain) ||
      /未确认|未能确认|无法确认|结果不确定/u.test(detail)
    if (pending || reply?.ok !== true && reply?.ok !== false) return ticket(kind,'unknown',detail || '请查看页面状态，再决定是否重试。')
    if (reply.ok === false || http >= 400 || nested?.ok === false || nested?.accepted === false) {
      return ticket(kind,'failure',detail || '详情见当前页面。')
    }
    if (reply.changed === false) return ticket(kind,'unchanged',detail || '没有写入新的内容。')
    if (reply.partial === true || Array.isArray(reply.errors) && reply.errors.length || ['/partial','partial'].includes(reply.state)) {
      return ticket(kind,'partial',detail || '部分项目未完成，详情见当前页面。')
    }
    return ticket(kind,'success',detail)
  }
  function fromText(text) {
    const detail=clean(text)
    if (!detail) return null
    const kind = /保存|未保存/u.test(detail) ? 'save' : /应用|切换/u.test(detail) ? 'apply' : /添加|新建/u.test(detail) ? 'add' : 'operation'
    if (/^没有更改|^未变更配置/u.test(detail)) return ticket(kind,'unchanged',detail)
    if (/未确认|未能确认|无法确认/u.test(detail)) return ticket(kind,'unknown',detail)
    if (/失败|没动成|没处理完|未完成|未保存|不成功|没有保存/u.test(detail)) return ticket(kind,'failure',detail)
    if (/^已(?:保存|添加|应用|取消|撤销|恢复|处理|清空|撤回|记一次)|^处理好了|^审核已记录|已保存，重启机器人后生效|^好，[我这]|^先放着。/u.test(detail)) return ticket(kind,'success',detail)
    return ticket(kind,'info',detail)
  }
  if (typeof module === 'object' && module?.exports) {
    module.exports = { kindOf, fromReply, fromText }
    return
  }
  const doc = root.document, box = doc?.getElementById('toast')
  if (!box || doc.body?.dataset.edition !== 'portable') return
  function make(tag, cls) { const node=doc.createElement(tag); node.className=cls; return node }
  const art=make('span','na-feedback-art'), sprite=make('img','na-feedback-sprite')
  art.setAttribute('aria-hidden','true'); sprite.alt=''; sprite.decoding='async'; art.append(sprite)
  const copy=make('span','na-feedback-copy'), title=make('strong','na-feedback-title'), detail=make('span','na-feedback-detail')
  copy.append(title,detail); box.replaceChildren(art,copy)
  box.classList.add('na-feedback-toast'); box.setAttribute('aria-atomic','true')
  const topbar=doc.querySelector('.topbar')
  if(topbar){topbar.append(box);box.dataset.anchor='rail'}
  box.dataset.phase='idle'
  const queue=[]
  let current=null, lastReply=null, releaseTimer, coastTimer
  const same=(a,b)=>!!a&&a.title===b.title&&a.detail===b.detail&&a.outcome===b.outcome
  const reduce=()=>root.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches===true

  // A single native dialog in the page top layer. Callers still own the
  // affirmative/cancel branches and the handling of any operation result.
  function mountConfirmation() {
    const modal=make('dialog','na-confirm-shell')
    if(typeof modal.showModal!=='function') return
    modal.setAttribute('aria-labelledby','na-confirm-title')
    modal.setAttribute('aria-describedby','na-confirm-message')
    const paper=make('div','na-confirm-paper'), character=make('div','na-confirm-art'), photo=make('img','na-confirm-sprite')
    character.setAttribute('aria-hidden','true')
    photo.alt=''; photo.decoding='async'; photo.src='/assets/feedback-question.webp'
    character.append(photo)
    const text=make('div','na-confirm-copy'), heading=make('h2','na-confirm-title'), message=make('p','na-confirm-message')
    heading.id='na-confirm-title'; heading.textContent='确认操作'; message.id='na-confirm-message'
    const controls=make('div','na-confirm-controls'), no=make('button','ghost'), yes=make('button','act')
    no.type=yes.type='button'
    controls.append(no,yes); text.append(heading,message,controls); paper.append(character,text); modal.append(paper); doc.body.append(modal)
    let active=null
    function retire(item,choice) {
      if(active!==item) return
      active=null
      clearTimeout(item.timer)
      if(modal.open) modal.close()
      modal.removeAttribute('data-phase')
      message.textContent=''
      if(item.invoker?.isConnected && item.invoker.getClientRects().length) item.invoker.focus({preventScroll:true})
      item.resolve(choice)
    }
    function settle(choice,immediate=false) {
      const item=active
      if(!item || item.closing) return
      item.closing=true
      if(immediate || reduce()) {retire(item,choice);return}
      const panelStyle=root.getComputedStyle(paper), artStyle=root.getComputedStyle(photo)
      paper.style.setProperty('--confirm-opacity',panelStyle.opacity)
      paper.style.setProperty('--confirm-transform',panelStyle.transform)
      photo.style.setProperty('--confirm-art-opacity',artStyle.opacity)
      photo.style.setProperty('--confirm-art-transform',artStyle.transform)
      modal.dataset.phase='leave'
      item.timer=setTimeout(()=>retire(item,choice),225)
    }
    no.addEventListener('click',()=>settle(false))
    yes.addEventListener('click',()=>settle(true))
    modal.addEventListener('cancel',event=>{event.preventDefault();settle(null)})
    modal.addEventListener('close',()=>{if(active && !modal.open) retire(active,null)})
    const abandon=()=>{if(active)retire(active,null)}
    root.addEventListener('hashchange',abandon)
    root.addEventListener('popstate',abandon)
    function ask(value, labels={}) {
      if(active) return Promise.resolve(null)
      const body=String(value ?? '')
      message.textContent=body
      message.removeAttribute('tabindex')
      no.textContent=labels.cancel || '取消'
      yes.textContent=labels.accept || '确定'
      modal.dataset.phase='enter'
      return new Promise(resolve=>{
        active={invoker:doc.activeElement,resolve,closing:false,timer:null}
        try { modal.showModal() }
        catch { active=null; modal.removeAttribute('data-phase'); message.textContent=''; resolve(root.confirm(body)); return }
        if(message.scrollHeight>message.clientHeight) message.tabIndex=0
        no.focus({preventScroll:true})
      })
    }
    root.NapAtriConfirm=Object.freeze({ask})
  }
  mountConfirmation()
  function next() {
    if (current || !queue.length) return
    current=queue.shift()
    const tone=current.outcome==='success'?'success':current.outcome==='failure'||current.outcome==='unknown'||current.outcome==='partial'?'problem':'quiet'
    box.dataset.tone=tone
    art.hidden=tone==='quiet'
    if (tone!=='quiet') {
      const src=tone==='success'?'/assets/feedback-happy.webp':'/assets/feedback-ohno.webp'
      if (sprite.getAttribute('src')!==src) sprite.src=src
    }
    title.textContent=current.title; detail.textContent=current.detail; detail.hidden=!current.detail
    box.dataset.phase='show'
    const dwell=tone==='problem'?2900:tone==='success'?2220:1790
    releaseTimer=setTimeout(leave,dwell)
  }
  function leave() {
    box.dataset.phase='leave'
    coastTimer=setTimeout(() => {
      box.dataset.phase='idle'; title.textContent=''; detail.textContent=''; current=null
      // Let the compositor retire this toast before reusing its enter animation.
      if (queue.length) root.requestAnimationFrame(()=>root.requestAnimationFrame(next))
    }, reduce()?40:295)
  }
  function add(item) {
    if (!item || same(current,item) || queue.some(row=>same(row,item))) return
    // Keep a single small bubble on screen, and bound queued feedback during bursts.
    if (queue.length>=5) {
      const index=queue.findIndex(row=>['success','info','unchanged'].includes(row.outcome))
      if(index<0 && ['success','info','unchanged'].includes(item.outcome)) return
      queue.splice(Math.max(0,index),1)
    }
    queue.push(item); next()
  }
  function result(kind, reply, http) {
    const item=fromReply(kind,reply,http)
    if (!item) return
    lastReply={...item, at:performance.now()}
    add(item)
  }
  function report(kind,outcome,text) {
    const item=ticket(kind,outcome,text)
    lastReply={...item,at:performance.now()}; add(item)
  }
  function announce(text) {
    const item=fromText(text)
    if (!item) return
    // Some existing handlers also narrate a reply. Do not replay it as another bubble.
    if (lastReply && performance.now()-lastReply.at<550 && item.outcome!=='info' && item.outcome===lastReply.outcome) return
    add(item)
  }
  root.NapAtriFeedback=Object.freeze({ kindOf, result, report, announce })
})(globalThis)
