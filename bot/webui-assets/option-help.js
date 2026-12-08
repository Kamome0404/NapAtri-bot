/* Read-only companion help: no form submits, editor values, fetch or app method calls. */
(function (root) {
  'use strict'
  const selector = 'input:not([type="hidden"]),select,textarea,button,a[data-go],.experience-record'
  const dynamicLabels = Object.freeze({
    '刷新已授权名单':'roster-sync','授权同步群列表':'roster-sync','授权同步好友列表':'roster-sync','停止同步':'roster-stop',
    '授权本次名单回复':'roster-all','撤销全部回复许可':'roster-revoke-all','授权回复':'roster-grant','撤销回复':'roster-revoke',
    '静音':'mute','解除静音':'unmute','允许回复':'official-grant','撤销回复许可':'official-revoke',
    '这段要不要留下':'timeline-forget','后来呢':'timeline-later','再往前翻':'timeline-more',
    '接着做':'handbook-resume','先放着':'handbook-park','这次算了':'handbook-drop','取消':'task-cancel','取消此 job':'reminder-cancel',
    '批准':'review-yes','拒绝':'review-no','记一次纠正':'memory-correct','恢复检索':'memory-restore','撤回整条':'memory-retract','撤回回复':'memory-retract-reply',
    '停用并解除此绑定':'media-reset','取消该任务':'space-cancel','续作':'space-resume',
  })
  const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined
  function commandKey(raw, actions) {
    // Classify a fixed inline HTML handler; do not parse or execute page/user code.
    const call = /^\s*([a-zA-Z][\w.]*)\((.*)\)\s*$/su.exec(raw || '')
    if (!call) return ''
    const [, name, args] = call
    const p = /^\s*(?:'([^']*)'|"([^"]*)"|(true|false)\b)/u.exec(args)
    let variant = p ? p[1] ?? p[2] ?? p[3] : ''
    if (name === 'NapAtriFull.space' && variant === 'pause') variant = /\bpaused\s*:\s*true\b/u.test(args) ? 'pause-start' : 'pause-end'
    if (name === 'NapAtriFull.space' && variant === 'run') variant = /\bmode\s*:\s*'free'/u.test(args) ? 'run-free' : 'run-next'
    return own(actions, name+':'+variant) ? name+':'+variant : own(actions,name) ? name : ''
  }
  function resolve(copy, d) {
    if (d.explicit) return own(copy.dynamic,d.explicit)
    if (d.mediaKind && d.mediaKey) return own(copy.media,d.mediaKind+'.'+d.mediaKey)
    if (d.quickKey) return own(copy.quick,d.quickKey)
    if (d.nav) return own(copy.nav,d.nav)
    if (d.right) return own(copy.field,'qright:'+d.right)
    if (d.region === 'broadcast-targets') return copy.field['broadcast-target']
    if (d.type === 'field') return own(copy.field,d.id)
    if (d.region === 'experience-records') return copy.dynamic['experience-pick']
    const act = own(copy.act,'id:'+d.id) || own(copy.act,commandKey(d.command,copy.act))
    if (act) return act
    if (d.region === 'qq-found') return copy.dynamic['launcher-draft']
    if (d.region === 'rvc-list') return copy.dynamic['rvc-listen']
    if (d.region === 'persona-list') return copy.dynamic['persona-open']
    if (d.region === 'full-media-artifacts') return copy.dynamic['media-listen']
    if (d.region === 'full-space-works') return copy.dynamic['space-open']
    if (d.region === 'learn-list' && d.label === '删除') return copy.dynamic['learn-remove']
    return own(copy.dynamic,own(dynamicLabels,d.label))
  }
  if (typeof module === 'object' && module?.exports) {
    module.exports = {resolve,commandKey,dynamicLabels,selector}
    return
  }
  const doc = root.document, copy = root.NapAtriOptionCopy
  if (!copy || !doc || doc.body?.dataset.edition !== 'portable') return
  const app = doc.querySelector('.app')
  if (!app) return
  const dom = (tag, text, cls) => {
    const node = doc.createElement(tag)
    if (text) node.textContent = text
    if (cls) node.className = cls
    return node
  }
  // Decorative homepage-only easter egg, separate from the help and app controls.
  function mountPostcardStamp() {
    const hero = doc.querySelector('#tab-overview > .hero')
    if (!hero?.querySelector(':scope > .hero-art')) return
    const stamp = dom('button', '', 'na-postcard-stamp')
    stamp.type = 'button'
    stamp.setAttribute('aria-label', '明信片邮戳，连按三次看惊喜')
    stamp.setAttribute('aria-pressed', 'false')
    hero.append(stamp)
    let count = 0, last = -Infinity, waiting = false, timeout, picture, image
    function closeEgg() {
      clearTimeout(timeout)
      if (hero.hasAttribute('data-atri-return')) return
      const restore = () => {
        hero.removeAttribute('data-atri-egg')
        hero.removeAttribute('data-atri-return')
        stamp.setAttribute('aria-pressed', 'false')
      }
      if (hero.closest('[hidden]') || root.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) { restore(); return }
      const start = root.getComputedStyle(picture)
      picture.style.setProperty('--atri-fold-opacity', start.opacity)
      picture.style.setProperty('--atri-fold-transform', start.transform)
      hero.setAttribute('data-atri-return', '')
      setTimeout(restore, 195)
    }
    stamp.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.repeat) event.preventDefault()
    })
    stamp.addEventListener('click', async () => {
      if (waiting) return
      if (hero.hasAttribute('data-atri-egg')) { closeEgg(); return }
      const at = performance.now()
      count = at - last <= 1100 ? count + 1 : 1
      last = at
      if (root.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches !== true) {
        stamp.animate?.([{ boxShadow: '0 0 0 1px #a85b7a80' },
          { boxShadow: '0 0 0 ' + (count === 3 ? '11px' : '6px') + ' #a85b7a00' }],
          { duration: 280, easing: 'ease-out' })
      }
      if (count < 3) return
      count = 0
      waiting = true
      try {
        if (!picture) {
          picture = dom('picture', '', 'hero-art na-postcard-egg')
          picture.setAttribute('aria-hidden', 'true')
          const still = dom('source')
          still.media = '(prefers-reduced-motion: reduce)'
          still.srcset = '/assets/atri-rest-poster.webp'
          image = dom('img')
          image.alt = ''
          image.decoding = 'async'
          picture.append(still, image)
          hero.insertBefore(picture, stamp)
          image.src = '/assets/atri-rest.webp'
        }
        await image.decode()
        if (hero.closest('[hidden]')) return
        hero.setAttribute('data-atri-egg', '')
        stamp.setAttribute('aria-pressed', 'true')
        timeout = setTimeout(closeEgg, 6400)
      } catch {
        // Keep the original picture visible if the optional art fails to load.
        picture?.remove()
        picture = image = null
      } finally { waiting = false }
    })
  }
  mountPostcardStamp()
  const dialog = dom('dialog', '', 'na-help-dialog')
  dialog.id = 'na-option-detail'
  if (typeof dialog.showModal !== 'function') return
  const title = dom('h2'); title.id = 'na-help-title'
  const meaning = dom('p'); meaning.id = 'na-help-body'
  const close = dom('button','明白了，关闭','act'); close.type = 'button'
  close.addEventListener('click', () => dialog.close())
  dialog.setAttribute('aria-labelledby',title.id)
  dialog.setAttribute('aria-describedby',meaning.id)
  dialog.append(dom('div','选项详情 · 只读说明','na-help-kicker'),title,meaning,dom('p','看完关掉就好。查看说明不会改选项、提交配置或发送消息。','na-help-note'),close)
  doc.body.append(dialog)
  let trigger
  dialog.addEventListener('close', () => {
    const focus = trigger
    trigger = null
    if (focus?.isConnected && focus.getClientRects().length) focus.focus({preventScroll:true})
    else (doc.querySelector('#page-head:not([hidden]) #page-title') || doc.querySelector('#main'))?.focus({preventScroll:true})
  })
  const open = (row, anchor) => {
    if (dialog.open) return
    trigger = anchor
    title.textContent = row[0]
    meaning.textContent = row[1]
    dialog.showModal()
    close.focus({preventScroll:true})
  }
  const regions = '#broadcast-targets,#qq-found,#full-media-artifacts,#full-space-works,#learn-list,#rvc-list,#persona-list,#experience-records'
  const done = new WeakSet()
  function describe(node) {
    const field = node.matches('input,select,textarea')
    return {type:field?'field':'action',id:node.id,
      nav:node.dataset.go,mediaKind:node.dataset.mediaKind,mediaKey:node.dataset.mediaKey,
      quickKey:node.dataset.key,right:node.hasAttribute('data-qright') ? node.getAttribute('value') : '',
      explicit:node.dataset.naHelp,region:node.closest(regions)?.id,
      command:node.getAttribute('onclick'),label:field || node.dataset.go ? '' : node.textContent.trim()}
  }
  function attach(node) {
    if (!node.isConnected || done.has(node) || node.closest('[data-source-only],.na-help-dialog,.nav-link,.brand,#subnav') || node.classList.contains('na-help-link')) return
    const row = resolve(copy, describe(node))
    if (!row) return // Verify published controls in the release coverage tests; never guess a risky action.
    const label = node.matches('input,select,textarea') ? node.closest('label') : null
    const anchor = label || node
    const first = node.id === 'nap-first-help'
    const link = first ? node : dom('a', '?', 'na-help-link')
    if (!first) {
      // A sibling, not nested in a label or submit button. A link with button
      // semantics is still accessible when its neighboring fieldset is disabled.
      link.href = '#'+dialog.id
      link.setAttribute('role','button')
      link.setAttribute('aria-label','查看选项说明：'+row[0])
      link.setAttribute('title','查看说明')
      link.addEventListener('keydown', e => { if (e.key === ' ') {e.preventDefault();open(row,link)} })
      let pair = anchor.parentElement
      if (!pair.classList.contains('na-help-pair')) {
        pair = dom('div','','na-help-pair')
        if (anchor.matches('.field,.check-row,.hub-card,.nav-link,.experience-record,.item')) pair.classList.add('na-help-stretch')
        if (anchor.matches('.field-wide')) pair.classList.add('field-wide')
        if (anchor.matches('input:not([type="checkbox"]),select,textarea,.field')) pair.classList.add('na-help-control')
        anchor.before(pair)
        pair.append(anchor)
      }
      pair.append(link)
    }
    link.setAttribute('aria-haspopup','dialog')
    link.setAttribute('aria-controls',dialog.id)
    link.addEventListener('click',e=>{e.preventDefault(); e.stopPropagation();open(row,link)})
    done.add(node)
    node.dataset.naHelpReady = '1'
  }
  function scan(node) {
    if (node.nodeType !== 1 || node.closest('.na-help-link,.na-help-dialog')) return
    if (node.matches(selector)) attach(node)
    for (const control of node.querySelectorAll(selector)) attach(control)
  }
  scan(app)
  // The app replaces some forms/lists on refresh. Observe only newly inserted
  // nodes, not values, keystrokes, or a wholesale document scrape.
  new MutationObserver(changes => {
    for (const change of changes) for (const node of change.addedNodes) scan(node)
  }).observe(app,{childList:true,subtree:true})
})(globalThis)
