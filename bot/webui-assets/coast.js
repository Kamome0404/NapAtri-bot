// Local page index. Only published titles/navigation are searchable, never field values or logs.
(() => {
  const trigger = document.getElementById('coast-find');
  if (!trigger || !window.HTMLDialogElement) return;
  const aliases = {
    overview:'首页 主页 控制台', kit:'OneBot NapCat SnowLuma 扫码 登录 官方机器人',
    config:'api key 密钥 模型 服务商 聊天接口 配额', debug:'试聊 测试 对话 聊天',
    persona:'角色卡 编辑 人设表', roles:'导入 自定义角色 试写',
    permissions:'授权 主动 开关 记忆', groups:'群组 群聊 静音', friends:'私聊 好友',
    plugins:'插件 AstrBot', mediaSetup:'声音 语音 ASR TTS RVC', vision:'图片 识图 OCR',
    runtime:'进程 启动 停止 连接', workroom:'本地 作品 文件 手记', qzone:'说说 发帖'
  };
  const areaNames = new Map(Array.from(document.querySelectorAll('.nav-link[data-area-link]'),
    a => [a.dataset.areaLink, a.textContent.trim()]));
  const index = Array.from(document.querySelectorAll('main > .pane[data-label]:not([data-source-only])'), pane => {
    const key = pane.id.slice(4), label = pane.dataset.label, area = areaNames.get(pane.dataset.area);
    return {key, area, label, terms:`${label} ${area} ${aliases[key] || ''} ${key}`.toLowerCase()};
  });
  const dialog = document.createElement('dialog');
  dialog.id = 'coast-index';
  dialog.setAttribute('aria-labelledby','coast-title');
  dialog.innerHTML = `<div class="coast-row"><h2 id="coast-title">查找页面</h2><button type="button" class="ghost">关闭</button></div>
    <input type="search" aria-label="输入页面或功能名称" autofocus placeholder="试聊、API、群聊、日记…" autocomplete="off" maxlength="60">
    <p class="muted" role="status"></p><nav aria-label="匹配的页面"></nav>`;
  document.body.append(dialog);
  const input = dialog.querySelector('input'), results = dialog.querySelector('nav');
  const count = dialog.querySelector('[role=status]');
  function filter() {
    const query = input.value.trim().toLowerCase();
    const matches = index.filter(item => query.split(/\s+/).every(term => item.terms.includes(term)));
    if (query) matches.sort((a,b) => Number(b.label.toLowerCase().includes(query)) - Number(a.label.toLowerCase().includes(query)));
    const links = matches.map(({key,label,area}) => {
      const link = document.createElement('a'), tag = document.createElement('small');
      link.href = '#' + key;
      link.dataset.go = key; // Let the existing router handle history, focus and unsaved drafts.
      link.textContent = label;
      tag.textContent = area;
      link.append(tag);
      return link;
    });
    results.replaceChildren(...links);
    results.scrollTop = 0;
    count.textContent = matches.length ? `${matches.length} 个页面 · ↑ ↓ 选择，回车打开` : '没有找到页面，试试更短的关键词。';
  }
  function open() {
    if (document.querySelector('dialog[open],:root[data-nap-intro]')) return;
    input.value = '';
    filter();
    dialog.showModal();
    input.focus();
  }
  input.addEventListener('input', filter);
  dialog.querySelector('button').addEventListener('click', () => dialog.close());
  results.addEventListener('click', e => { if (e.target.closest('a')) dialog.close(); });
  dialog.addEventListener('keydown', e => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter' && e.target === input) {
      e.preventDefault();
      results.firstElementChild?.click();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const down = e.key === 'ArrowDown';
      const target = results.contains(e.target) ? (down ? e.target.nextElementSibling : e.target.previousElementSibling) :
        (down ? results.firstElementChild : results.lastElementChild);
      (target || input).focus();
    }
  });
  document.addEventListener('keydown', e => {
    if (!e.defaultPrevented && !e.isComposing && !e.altKey && !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' &&
        !document.querySelector('dialog[open],:root[data-nap-intro]')) {
      e.preventDefault();
      open();
    }
  });
  trigger.addEventListener('click', open);
  trigger.hidden = false;
})();


// Home workbench: dock the original controls, never copy their values or implement
// a second credential store. Settings pages get the same nodes back on navigation.
(() => {
  const home = $('#setup-home');
  if (!home || !PORTABLE_UI) return;
  const hint = $('#setup-home-state'), help = $('#nap-first-help');
  const editor = $('#qq-editor'), form = $('#llm-fields').form;
  const pick = $('#qq-saved').closest('.row'), run = $('#qq-run-result');
  const owner = $('#qq-onebot-settings'), qr = $('#napcat-qr-box');
  const pair = node => node.closest('.na-help-pair') || node;
  const roles = pair(home.querySelector('[data-go="roles"]'));
  // Refresh an older private CSS cache when an already running console serves v1.
  const style = document.querySelector('link[href^="/assets/coast.css"]');
  if (style && !getComputedStyle(home).getPropertyValue('--workbench')) style.href = '/assets/coast.css?v=2';
  const bar = document.createElement('div');
  bar.className = 'dock-bar';
  bar.innerHTML = `<div class="dock-title"><b>快速启动</b></div>
    <button type="button" class="dock-step" id="dock-model" aria-controls="dock-body" aria-expanded="false"><i>1</i><span>模型密钥<small></small></span></button>
    <button type="button" class="dock-step" id="dock-qq" aria-controls="dock-body" aria-expanded="false"><i>2</i><span>QQ 接入<small></small></span></button>
    <button type="button" class="act" id="dock-start" disabled>启动机器人</button>`;
  bar.firstChild.append(help);
  const content = document.createElement('div');
  content.id = 'dock-body'; content.hidden = true;
  const foot = document.createElement('div');foot.className = 'dock-foot';
  foot.append(hint,roles);
  home.replaceChildren(bar,content,foot);
  const model = $('#dock-model'), qq = $('#dock-qq'), start = $('#dock-start');
  const text = (node,value) => { if (node.textContent !== value) node.textContent = value; };
  const dirtyModel = () => Array.from(form.querySelectorAll('input')).some(i => i.dataset.initial != null && i.dataset.initial !== i.value);
  const changed = (id,original) => $('#'+id).value.trim() !== String(original || '');
  function dirtyQq(p) {
    if ((p?.launcher==='snowluma' && snowTicket) || !p || qqDraft || qqEditId !== p.id || $('#qq-saved').value !== p.id || changed('qq-label',p.label)) return true;
    if (p.kind === 'official') return changed('qq-app-id',p.appId) || changed('qq-secret');
    return changed('qq-direction',p.direction) || changed('qq-launcher',p.launcher) || changed('qq-launcher-path',p.launcherPath) ||
      changed('qq-expected-bot',p.expectedBot) || (p.direction === 'forward' ? changed('qq-ws-url',p.url) || changed('qq-token') : changed('qq-port',p.port));
  }
  let current = '', pending = false, failure = '', editBox, loginBox;
  const parked = [];
  const save = $('#llm-save'), saveLabel = save.textContent;
  function ownerDraft() {
    const i = installView?.installation;
    return i && (changed('kit-owner',i.ownerUid) || changed('kit-private',i.privateScope || 'friends') ||
      $('#kit-memory').checked !== !!i.ownerMemory || $('#kit-event-memory').checked !== (i.eventMemory ?? (!!i.ownerUid && !!i.ownerMemory)));
  }
  function dock(target,...items) {
    for (const node of items) {
      const marker = document.createComment('home-dock');
      node.before(marker); parked.push([marker,node]); target.append(node);
    }
  }
  function restore() {
    text(save,saveLabel);
    if (editBox) {
      editor.inert = false; $('#setup-fields').disabled = !installView;
      const launch = pair($('#qq-launch'));
      if (launch !== $('#qq-launch')) launch.hidden = false;
    }
    for (const [marker,node] of parked.splice(0)) marker.replaceWith(node);
    content.replaceChildren(); content.hidden = true;
    current = ''; editBox = loginBox = null;
    model.setAttribute('aria-expanded','false'); qq.setAttribute('aria-expanded','false');
  }
  function update() {
    const r = installView, p = qqCurrent(), running = STATE?.running === true;
    const online = !!p && STATE?.control && STATE?.connected && STATE.install?.connection?.id === p.id;
    const draft = dirtyModel(), editing = dirtyQq(p), scope = p?.kind === 'onebot' && ownerDraft();
    const custom = p?.kind === 'official' ? 'QQ 官方' : p?.launcher === 'napcat' ? 'NapCat' : p?.launcher === 'llonebot' ? 'LLOneBot' : p?.launcher === 'snowluma' ? 'SnowLuma' : 'OneBot';
    text(model.querySelector('small'),draft ? '未保存' : !r ? '待检查' : r.modelReady ? '已配置' : '待填写');
    text(qq.querySelector('small'),!p ? '待检查' : qqDraft ? (qqDraft.state === 'bound' ? '待保存' : '扫码中') : scope ? '权限待保存' : editing ? '待保存或切换' : custom + (online ? ' · 在线' : ' · 已选'));
    const blocked = !r?.installed || !p || !!r.issues.length || draft || editing || scope || !!failure || STATE?.running !== false;
    start.disabled = pending || qqRunBusy || qqSaveBusy || configBusy || (!running && (blocked || $('#qq-start').disabled));
    text(start,pending || qqRunBusy ? '请稍候…' : running ? '查看运行状态' : '启动机器人');
    if (r) {
      const detail = failure || (!p ? '请打开 QQ 接入，选择或添加一个接入。' : draft ? '模型有未保存的更改，请先保存。' : qqDraft ? '请完成并保存扫码绑定，或取消扫码。' : editing ? '请保存并设为当前，或重新选择已保存的接入。' :
        scope ? '请先保存管理者与私聊权限。' : r.issues.length ? '启动前还需：' + r.issues.join('；') : !STATE || STATE.running == null ? '暂时无法确认进程状态，请刷新运行状态。' :
        running ? $('#qq-connect-state').textContent : `将使用「${p.label}」启动。` + (p.kind === 'onebot' && p.direction === 'forward' ? (p.launcher === 'snowluma' ? '点「QQ 接入」可启动 SnowLuma 并识别账号。' : r?.qq?.launcher?.protectedMode ? '请先确认独立 NapCat 已连通。' : '请先在登录器中登录 QQ。') : '启动后核验连接。'));
      text(hint,detail);
    }
    if (loginBox) {
      // Do not show a login code from a previously selected installation.
      const source = p?.id + ':' + (p?.launcherPath || '');
      if (loginBox.dataset.source !== source) {
        loginBox.dataset.source = source; qr.hidden = true;
        $('#napcat-qr').removeAttribute('src'); $('#napcat-status').removeAttribute('data-read');
      }
      $('#dock-refresh').disabled = !r?.qq?.launcher?.available || qqRunBusy;
      $('#dock-refresh').hidden = p?.launcher !== 'napcat' || !r?.qq?.launcher?.available;
      const launch = pair($('#qq-launch'));
      if (launch !== $('#qq-launch')) launch.hidden = !r?.qq?.launcher?.available;
      $('#dock-path').hidden = !!r?.qq?.launcher?.available || !!r?.qq?.launcher?.protectedMode;
      $('#dock-reset').hidden = !editing || !!qqDraft;
      $('#setup-fields').disabled = !!draft || !r;
      $('#dock-choose').inert = !!qqDraft || !!scope;
      editor.inert = !!scope;
      if (scope) $('#dock-owner').open = true;
      loginBox.hidden = !!r?.qq?.launcher?.protectedMode || !p || p.kind !== 'onebot' || editing || online || ['snowluma','external'].includes(p.launcher);
      $('#dock-nap').hidden = p?.launcher !== 'napcat';
      text($('#dock-login-note'),r?.qq?.launcher?.available ? '已登录可直接启动，否则请先打开登录器。' : '若已在外部登录，可直接启动。需要代开登录器时，请先设置安装目录。');
      if (editing && !editBox.open) editBox.open = true;
      $('#dock-owner').hidden = p?.kind !== 'onebot' || editing;
    }
  }
  function show(which) {
    const close = current === which;
    restore();
    if (close) { update(); return; }
    current = which; content.hidden = false;
    const button = which === 'model' ? model : qq;
    button.setAttribute('aria-expanded','true');
    if (which === 'model') {
      content.innerHTML = `<div class="dock-line"><b>填写模型接口</b><a data-go="config" href="#config">完整设置 ↗</a></div>
        <p class="muted">先选服务商，再填密钥。同一地址留空保留原密钥；本地免密模型可留空。</p>`;
      dock(content,form,$('#llm-probe-state'),$('#llm-msg'));
      text(save,'保存并继续 →');
      loadCfg().then(update);
    } else {
      content.innerHTML = `<div class="dock-line"><b>选择 QQ 接入</b><a data-go="kit" href="#kit">完整设置 ↗</a></div>
        <p class="muted">个人 QQ 可选 NapCat、LLOneBot 或 SnowLuma。官方机器人可扫码或填写密钥。</p>
        <div id="dock-choose"></div><details id="dock-edit"><summary>编辑接入与绑定</summary><button type="button" class="ghost" id="dock-reset" hidden>放弃修改，使用当前接入</button></details>
        <div id="dock-login"><div class="row"><button type="button" class="ghost" id="dock-path">设置登录器目录</button><button type="button" class="ghost" id="dock-refresh">刷新登录码</button><span class="muted" id="dock-login-note"></span></div><div id="dock-nap"></div></div>
        <details id="dock-owner"><summary>管理者 QQ 与私聊权限</summary></details>`;
      editBox = $('#dock-edit'); loginBox = $('#dock-login');
      // This is also a first visit to the QQ form: later full-page navigation
      // must not force-fill the editor over an unsaved identity or QR enrollment.
      if (installView?.qq) initialized.add('kit');
      dock($('#dock-choose'),pick,$('#desktop-check'));
      void checkDesktop();
      dock(editBox,editor,$('#qq-edit-result'));
      editBox.open = dirtyQq(qqCurrent()) || qqCurrent()?.launcher==='snowluma';
      dock(loginBox.querySelector('.row'),pair($('#qq-launch')));
      loginBox.querySelector('.row').prepend(pair($('#qq-launch')));
      dock($('#dock-nap'),qr,$('#napcat-status'));
      dock($('#dock-owner'),owner);
      $('#dock-refresh').onclick = async () => {
        $('#napcat-status').setAttribute('data-read','');
        await refreshNapcat();
      };
      $('#dock-path').onclick = () => { editBox.open = true; $('#qq-launcher-path').focus(); };
      $('#dock-reset').onclick = () => {
        if (qqDraft || qqSaveBusy || !qqCurrent()) return;
        $('#qq-saved').value = qqCurrent().id; loadQqEditor(); editBox.open = false; update();
      };
      if (!installView || failure) readInstall(!installView).then(r => { if (r) failure = ''; update(); });
    }
    update();
    button.focus({preventScroll:true});
    home.scrollIntoView({block:'start',behavior:'instant'});
  }
  form.addEventListener('submit',async e => {
    if (current !== 'model') return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (configBusy || configPending || pending) return;
    pending = true;
    try {
      await llmSave();
      if (dirtyModel() || !CFG_VIEW || !$('#llm-model').value.trim() || !$('#llm-base').value.trim()) return;
      const fresh = await (installPending || readInstall());
      if (!fresh) { failure = '配置读取失败，点 QQ 接入重试。'; return; }
      failure = '';
      if (current !== 'model' || activePane !== 'overview') return;
      if (fresh.modelReady) show('qq');
      else text($('#llm-msg'),'还不能启动，请检查模型、密钥和高级选项。');
    } finally { pending = false; update(); }
  },true);
  model.onclick = () => show('model'); qq.onclick = () => show('qq');
  start.onclick = async () => {
    if (pending || start.disabled) return;
    if (STATE?.running) { $('.hub-card[data-go="runtime"]').click(); return; }
    const previous = installView?.version;
    pending = true; update();
    try {
      const [fresh] = await Promise.all([readInstall(),refresh()]);
      if (!fresh) { failure = '读取失败，请点 QQ 接入重试。';return; }
      if (previous !== fresh.version) { toast('配置已变化，请核对当前接入后再启动。');return; }
      if (activePane !== 'overview' || STATE?.running !== false || !qqCurrent() || fresh.issues.length || dirtyModel() || dirtyQq(qqCurrent()) || (qqCurrent().kind === 'onebot' && ownerDraft()) || $('#qq-start').disabled) return;
      restore(); dock(home,run); await runQqConnection('start');
    } finally { pending = false; update(); }
  };
  // Stay in sync with the original controller's confirmed state, not button clicks.
  const sync = new MutationObserver(() => {
    if ($('#tab-overview').hidden) { if (parked.length) restore(); return; }
    if ((pending || qqRunBusy) && run.textContent && run.parentNode !== home) dock(home,run);
    update();
  });
  sync.observe($('#qq-start'),{attributes:true,attributeFilter:['disabled']});
  sync.observe($('#tab-overview'),{attributes:true,attributeFilter:['hidden']});
  for (const id of ['kit-check','metric-control','qq-connect-state','qq-edit-result','qq-qr-state','llm-msg','qq-run-result','kit-message']) sync.observe($('#'+id),{childList:true});
  for (const event of ['input','change']) home.addEventListener(event,update);
  pick.addEventListener('click',e => { if (editBox && e.target.closest('button[onclick^="newQqProfile"]')) { editBox.open = true; (e.target.closest('#qq-new-snow') ? $('#snow-dir') : $('#qq-label')).focus(); } });
  home.addEventListener('keydown',e => { if (e.key === 'Escape' && current && !e.isComposing) { const b = current === 'model' ? model : qq;restore();b.focus(); } });
  update();
})();
