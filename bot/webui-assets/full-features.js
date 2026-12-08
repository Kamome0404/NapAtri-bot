/* Same-origin NapAtri portable workrooms; the control host enforces scope and receipts. */
(function () {
  'use strict'
  if (!PORTABLE_UI) return
  const apiFeature = (area, name, query = '') => '/api/features/' + area + '/' + name + query
  const stateLabels = { disabled:'未启用',unbound:'未绑定',offline:'服务未连接','not-loaded':'服务在，模型未加载',
    'model-missing':'没有已配置的模型','missing-dependency':'外部依赖缺项','invalid-reference':'参考音不合规',
    'incompatible-api':'服务协议不匹配','api-ready':'API 可识别，尚需试听','no-local-storage':'当前目录不可写',
    busy:'正在工作',ready:'已就绪（不表示已推理）',closed:'已停止',confirmed:'平台回执已确认',unknown:'发送结果未确认',
    'status-unavailable':'状态未确认','pre_send_rejected':'未提交','explicit_rejected':'平台明确拒绝','binding-checked':'绑定及固定文件检查无缺项',
    pending:'待执行',running:'进行中',cancelling:'正在取消',cancelled:'已取消',finished:'已结束',done:'产物已验证' }
  const spaceLabels = {pending:'排队中',running:'正在做',finished:'做完了',failed:'没做成',unknown:'结果不确定',expired:'已过期',cancelled:'已取消',paused:'已暂停'}
  const rights = {1:'公开',4:'好友',64:'仅自己'}
  const renders = new Map()
  const offlineDoctorPath = '/api/install/media/diagnostics'
  let mediaForm = null, mediaRuntime = false, mediaRevision = 0, doctorRevision = 0, rvcJob = '', spaceForm = null
  let qzoneView = null, qzoneDraft = null, qzoneRevision = 0, qzonePreviewRevision = 0, qzoneConfirmTimer = null
  const uiText = (id,s) => { const node=$(id); if(node)node.textContent=s }
  const err = r => r?.msg || r?.reason || stateLabels[r?.state] || r?.error || '未取得结果'
  const out = (id,r) => uiText(id,r?.ok ? (r.msg || r.note || '已确认') : '未完成：'+err(r))
  const button = (label, action) => { const b=el('button',label,'ghost');b.type='button';b.onclick=action;return b }
  function readOnce(group,load) {
    if (renders.has(group)) return renders.get(group)
    const p=load().finally(()=>renders.delete(group)); renders.set(group,p);return p
  }
  async function uiSend(path, body, note, complete, budget) {
    uiText(note,'正在提交…')
    try { const r=await send(path,body,budget);out(note,r);if(complete)await complete(r);return r }
    catch(e) {uiText(note,'结果未确认，先刷新状态：'+e.message);return null}
  }
  function setAudio(id,artifact,kind) {
    const a=$(id)
    if(!a || !/^(?:tts|rvc)-[a-f0-9]{32}$/u.test(artifact || '') || !String(artifact).startsWith(kind+'-'))return
    a.hidden=false; a.src=apiFeature('media','artifact','?kind='+kind+'&id='+encodeURIComponent(artifact));a.load()
  }
  const mediaFields = {
    tts:{title:'TTS · 本机语音合成',fields:{enabled:'启用语音合成',protocol:'语音服务协议',baseUrl:'环回地址（不填 /tts）',
      outputDir:'旧桥生成 WAV 的目录',melodyDir:'旧桥旋律目录（可选）',referenceDir:'原生 API 授权参考音目录',referenceAudio:'原生 API 参考 WAV 的绝对路径',
      textLang:'输出语言',promptLang:'参考语言',promptText:'参考音文字（不回显）',maxChars:'每次字数上限',timeoutMs:'超时毫秒'}},
    asr:{title:'ASR · 听写',fields:{enabled:'启用听写',protocol:'听写服务协议',baseUrl:'ASR 环回根地址（不填 /v1）',model:'原生 FunASR 模型',
      recordDir:'授权 WAV 目录（可选）',timeoutMs:'超时毫秒'}},
    ollama:{title:'Ollama · 旧链视觉',fields:{enabled:'启用外部 Ollama',baseUrl:'环回根地址 · 留空继承旧链'}},
    rvc:{title:'RVC · 可选整曲翻唱',fields:{enabled:'启用兼容整曲流程',root:'兼容引擎根目录',py:'该引擎的 Python 可执行文件',weights:'权重目录',index:'索引文件',
      inputDir:'授权音源目录',ffmpeg:'FFmpeg 可执行文件',vadModel:'VAD 文件',separatorExe:'分离器程序',separatorModelsDir:'分离模型目录',
      separatorModel:'分离模型文件名',deechoModel:'去混响模型文件名（可选）',demucsPy:'本机 Demucs Python（后备）',demucsRepo:'本机 Demucs 目录（后备）'}},
    drawing:{title:'可选绘图 · 自画像与描线',fields:{provider:'生图后端',enabled:'启用所选生图后端',sketchEnabled:'另行启用本机描线',qqReply:'允许向核验管理者的原私聊回传图片',
      python:'本机 Diffusers／描线用的可信 Python',modelDir:'本机 SD 1.x Diffusers 目录',lora:'本机合法 .safetensors LoRA',device:'本机 Diffusers 使用的设备',
      characterPrompt:'本机 Diffusers 角色触发词（可选）',inputDir:'控制台描线授予的图片目录（可选）',
      comfyBaseUrl:'ComfyUI 本机 HTTP 根地址',comfyWorkflowPath:'已授权的 API 工作流 JSON 本机路径',comfyInputs:'输入节点映射 JSON',comfyOutputNode:'唯一输出节点 ID',novelModel:'NovelAI 官方模型'}},
  }
  function field(label, input){const n=el('label',null,'field');n.append(el('span',label),input);return n}
  function renderMediaForm(r) {
    mediaForm=r
    const root=$('#full-media-bindings');root.replaceChildren()
    if(!r.ok)return
    for(const [kind,desc] of Object.entries(mediaFields)){
      const b=el('fieldset',null,'field-set'), head=el('legend',desc.title), row=el('div',null,'fields')
      b.append(head)
      let asrProtocol, asrModel, drawProvider
      const drawFields=[]
      for(const [name,label] of Object.entries(desc.fields)){
        const value=r.media?.[kind]?.[name] ?? '', drawingSelect=kind==='drawing' && ['provider','device','novelModel'].includes(name)
        const inp=el(name==='protocol'||kind==='asr'&&name==='model'||drawingSelect?'select':kind==='drawing'&&name==='comfyInputs'?'textarea':'input')
        inp.dataset.mediaKind=kind;inp.dataset.mediaKey=name
        if(kind==='asr' && name==='protocol'){
          inp.append(new Option('请选择支持的听写协议',''),new Option('FunASR 原生（OpenAI 兼容接口）','funasr-openai'),new Option('已安装的旧 JSON 听写桥','bridge'))
          inp.value=['funasr-openai','bridge'].includes(value)?value:'';asrProtocol=inp
        } else if(kind==='asr' && name==='model'){
          inp.append(new Option('请选择原生模型',''),new Option('SenseVoiceSmall（sensevoice）','sensevoice'))
          inp.value=value==='sensevoice'?value:'';asrModel=inp
        } else if(name==='protocol'){
          inp.append(new Option('GPT-SoVITS 原生 V2 API','gpt-sovits-v2'),new Option('已安装的旧语音桥','bridge'));inp.value=value || 'bridge'
        } else if(kind==='drawing' && name==='provider'){
          inp.append(...[['未选择','none'],['本机 ComfyUI','comfyui'],['本机 Diffusers（可选）','local-diffusers'],['官方 NovelAI（云端）','novelai']].map(([x,y])=>new Option(x,y)))
          inp.value=value || 'none';drawProvider=inp
        } else if(kind==='drawing' && name==='device'){
          inp.append(new Option('CUDA','cuda'),new Option('CPU','cpu'));inp.value=value || 'cuda'
        } else if(kind==='drawing' && name==='novelModel'){
          inp.append(new Option('请选择官方模型',''),new Option('NovelAI Diffusion Anime V3','nai-diffusion-3'));inp.value=value
        } else if(kind==='drawing' && name==='comfyInputs'){
          inp.value=value ? JSON.stringify(value,null,2):'';inp.maxLength=2048;inp.placeholder='例如 {"prompt":{"nodeId":"6","input":"text"}}'
        } else if(['enabled','sketchEnabled','qqReply'].includes(name)){inp.type='checkbox';inp.checked=value===true}
        else if(name==='promptText'){inp.type='password';inp.autocomplete='new-password';inp.maxLength=500;inp.placeholder=r.hasPromptText?'已配置 · 留空保留':'可选；不是试听正文'}
        else if(['timeoutMs','maxChars'].includes(name)){inp.type='number';inp.step='1';inp.value=value}
        else {inp.type='text';inp.maxLength=1024;inp.value=value}
        const control=field(label,inp);row.append(control)
        if(kind==='drawing')drawFields.push({name,inp,control})
      }
      if(drawProvider){
        const sync=()=>{
          for(const {name,inp,control} of drawFields){
            const needed=name.startsWith('comfy')?drawProvider.value==='comfyui':name==='novelModel'?drawProvider.value==='novelai':
              ['modelDir','lora','device','characterPrompt'].includes(name)?drawProvider.value==='local-diffusers':true
            control.hidden=!needed;inp.disabled=!needed
          }
        }
        drawProvider.addEventListener('change',sync);sync()
        b.append(el('p','ComfyUI 用自己的本机工作流；官方 NovelAI 凭据由本机进程环境读取，表单不保存 Token。不可自动切换后端。','note'))
      }
      if(asrProtocol && asrModel){
        const sync=()=>{asrModel.disabled=asrProtocol.value!=='funasr-openai'}
        asrProtocol.addEventListener('change',sync);sync()
        b.append(el('p','新机可用独立的 FunASR 原生服务；旧桥只对接原 JSON 协议。选原生时须选择 sensevoice，安装见包内「听写安装」。','note'))
      }
      if(kind==='ollama') for (const [key,label] of [['model','旧链主模型 ID'],['fastModel','旧链轻量模型 ID']]) {
        const inp=el('input');inp.id='full-media-vision-'+key;inp.value=r.vision?.[key] || '';row.append(field(label,inp))
      }
      const remove=button('停用并解除此绑定',()=>saveMediaBindings(kind))
      remove.disabled=r.connection!=='onebot'
      b.append(row,remove);root.append(b)
    }
    $('#full-media-save').disabled=r.connection!=='onebot'
    uiText('#full-media-save-note',r.connection==='onebot'?'停止本实例后才能保存；外置引擎可保持运行。':'当前是 QQ 官方文字通道；先选 OneBot，才可设置本机媒体。')
  }
  async function loadMediaSetup(){
    try { const r=await get('/api/install/media',6000);renderMediaForm(r); if(!r.ok)out('#full-media-save-note',r) }
    catch(e){ uiText('#full-media-save-note',e.message) }
    await updateLocalMediaStatus()
  }
  async function saveMediaBindings(resetSection) {
    if(!mediaForm?.ok)return
    if(resetSection && !await confirmAction('停用并清除该绑定？不停止外置引擎，不删除音色、模型或已生成的产物。'))return
    const payload={version:mediaForm.version}
    if(resetSection)payload.resetSection=resetSection
    else {
      payload.media={};payload.vision={};payload.clearPromptText=$('#full-media-clear-prompt').checked
      for(const input of nodes('#full-media-bindings [data-media-key]')){
        const {mediaKind,mediaKey}=input.dataset
        if((mediaKind==='asr' && mediaKey==='model' || mediaKind==='drawing') && input.disabled)continue
        if(mediaKind==='drawing' && mediaKey==='comfyInputs'){
          if(!input.value.trim())continue
          try {(payload.media.drawing ??= {}).comfyInputs=JSON.parse(input.value)}catch{return reportUi('save','failure','ComfyUI 输入映射不是有效 JSON。')}
          continue
        }
        if(input.type==='number' && !input.value.trim())continue
        ;(payload.media[mediaKind] ??= {})[mediaKey]=input.type==='checkbox'?input.checked:input.type==='number'?Number(input.value):input.value
      }
      for(const k of ['model','fastModel']){
        const value=$('#full-media-vision-'+k)?.value.trim();if(value)payload.vision[k]=value
      }
    }
    const r=await uiSend('/api/install/media',payload,'#full-media-save-note',null,10000)
    if(r?.ok){
      renderMediaForm(r);$('#full-media-clear-prompt').checked=false;uiText('#full-media-save-note','已保存。下一次启动加载；本次没有启动引擎。')
      await updateLocalMediaStatus()
    }
  }
  async function inspectSavedMedia(only = '') {
    const revision=++doctorRevision
    uiText('#full-media-doctor','正在检查本机已保存的绑定…')
    try {
      const r=await get(offlineDoctorPath,6000)
      if(revision!==doctorRevision)return null
      if(!r?.ok){out('#full-media-doctor',r);return null}
      const summary=Object.entries(mediaFields).map(([kind,desc])=>{
        const item=r[kind] || {}, missing=Array.isArray(item.missing)?item.missing:[]
        const label=item.state==='disabled' ? '未启用（'+(stateLabels[item.binding] || '绑定未核验')+'）' : stateLabels[item.state] || '绑定未核验'
        return desc.title+'：'+label+(missing.length?'；待补 '+missing.join('、'):'')
      })
      uiText('#full-media-doctor',['只检查已保存的绑定和指定文件。服务、模型加载与推理均未验证。',...summary].join('\n'))
      if(only==='tts')uiText('#full-media-activity',summary[0]+'。未访问服务、未打开参考音或生成 WAV；试听需已核验的 OneBot。')
      return r
    } catch { if(revision===doctorRevision)uiText('#full-media-doctor','无法检查本安装已保存的媒体绑定。');return null }
  }
  let rvcChoice
  function renderRvcChoices(rvc, previous = {}) {
    const model=$('#full-rvc-model'), method=$('#full-rvc-method'), trigger=$('#full-rvc-start')
    const models=Array.isArray(rvc?.models)?[...new Set(rvc.models.filter(x=>typeof x==='string' && x.length>0 && x.length<=130))].slice(0,200):[]
    const methods=Array.isArray(rvc?.methods)?[...new Set(rvc.methods.filter(x=>x==='rmvpe'||x==='pm'))]:[]
    rvcChoice={models,methods,ready:mediaRuntime && rvc?.state==='ready' && !!models.length && !!methods.length}
    model.replaceChildren(new Option(!rvc?'等待运行状态':models.length?'选择本机权重':'没有可选权重',''),...models.map(x=>new Option(x,x)))
    method.replaceChildren(new Option(!rvc?'等待实例状态':methods.length?'选择 F0 方法':'没有已核对的 F0 方法',''),...methods.map(x=>new Option(x,x)))
    model.value=models.includes(previous.model)?previous.model:''
    method.value=methods.includes(previous.method)?previous.method:''
    model.disabled=!mediaRuntime || !models.length;method.disabled=!mediaRuntime || !methods.length
    const toggle=()=>{trigger.disabled=!rvcChoice.ready || !rvcChoice.models.includes(model.value) || !rvcChoice.methods.includes(method.value) || !$('#full-rvc-song').value.trim()}
    model.onchange=method.onchange=$('#full-rvc-song').oninput=toggle
    toggle()
    uiText('#full-rvc-method-note',!rvc?'未核验 RVC 运行状态，不预选方法或权重。':[
      models.length?'请选择已列出的权重。':'没有可选权重；请检查已绑定的 .pth 权重目录。',
      methods.length?'此实例报告的 F0：'+methods.join('、')+'；请明确选择。':'没有已报告的可用 F0 方法。',
      rvc.state==='ready'?'已核对文件，不代表已成功转换。':(rvc.reason || '当前准备状态尚未确认。'),
    ].join(' '))
  }
  let drawingView=null,drawingBusy=false
  function renderDrawingActions(view, clearConsent=false){
    drawingView=view
    const live=mediaRuntime && !!view
    $('#full-draw-cloud-label').hidden=!live || view.provider!=='novelai'
    if(clearConsent || !live)$('#full-draw-cloud').checked=false
    const cloud=live && view.provider==='novelai'
    $('#full-draw-portrait').disabled=!live || drawingBusy || view.busy || !view.canPortrait || cloud && !$('#full-draw-cloud').checked
    $('#full-draw-sketch').disabled=!live || drawingBusy || view.busy || !view.canSketch || !view.inputDirBound
    $('#full-draw-cancel').disabled=!live || (!drawingBusy && !view.busy)
    uiText('#full-draw-status',live ? '当前后端：'+({none:'未选择','local-diffusers':'本机 Diffusers',comfyui:'本机 ComfyUI',novelai:'官方 NovelAI 云端'}[view.provider] || '未确认')+
      '；'+(view.missing?.length?'绑定缺项：'+view.missing.join('、'):'依据本实例查看绑定；尚未测试引擎与真实生成。') : '等待已核验的本 OneBot 实例；安装检查无需登录。')
  }
  async function actDrawing(kind){
    const view=drawingView, revision=mediaRevision
    if(!view || !mediaRuntime)return
    if(kind==='cancel'){
      if(!drawingBusy && !view.busy)return
      if(!await confirmAction('请求停止本次本机作业或等待？外部后端可能已处理或计费，不保证能撤回。'))return
      const r=await uiSend(apiFeature('media','drawing-cancel'),{confirm:true},'#full-draw-activity')
      if(r?.ok)uiText('#full-draw-activity','停止请求已接受；外部任务或费用先到其服务核对，不重复提交。')
      return
    }
    if(drawingBusy || view.busy || (kind==='portrait'?!view.canPortrait:kind!=='sketch'||!view.canSketch||!view.inputDirBound))return
    const b={kind,provider:view.provider,confirm:true}, cloud=kind==='portrait' && view.provider==='novelai'
    if(kind==='sketch'){
      b.name=$('#full-draw-name').value.trim()
      if(!b.name || /[\\/:]/u.test(b.name))return toast('请输入已授权目录中的图片文件名，不是路径。')
    }else{
      b.text=$('#full-draw-text').value.trim()
      const local=view.provider==='local-diffusers'
      if(!local && !b.text)return toast('请填写这一次实际用于生图的提示词。')
      if(!local){
        const negative=$('#full-draw-negative').value.trim(); if(negative)b.negativePrompt=negative
        for(const field of ['width','height','seed']){
          const input=$('#full-draw-'+field)
          if(input.value.trim())b[field]=Number(input.value)
        }
      }
      if(cloud){
        if(!$('#full-draw-cloud').checked)return toast('先勾选本次向 NovelAI 上传并可能消耗 Anlas。')
        b.cloudConsent=true
      }
    }
    const question=cloud ? '仅这一次发送以下文字到官方 NovelAI，可能消耗 Anlas。确定提交？\n\n提示词：'+b.text+'\n负面提示：'+(b.negativePrompt || '（无）') :
      kind==='sketch'?'从授权目录读取这一张图片并在本机留作线稿？不会回传 QQ。':'用页面所选本机后端生成这次作品？不会回传 QQ。'
    if(!await confirmAction(question) || view!==drawingView || revision!==mediaRevision)return
    drawingBusy=true;renderDrawingActions(view,true)
    const pic=$('#full-draw-image');pic.hidden=true;pic.removeAttribute('src')
    uiText('#full-draw-activity','已提交本次请求，等待图片回读…')
    try{
      const r=await send(apiFeature('media','drawing-run'),b,195000)
      if(revision!==mediaRevision || !mediaRuntime)return
      if(!r.ok){uiText('#full-draw-activity',r.err || '没有确认新作品：'+err(r));return}
      if(r.state!=='confirmed_local' || !/^创作\/(?:自画像|线稿)-[a-f0-9]{32}\.png$/u.test(r.key || '')){uiText('#full-draw-activity','没有确认可读取的作品。');return}
      uiText('#full-draw-activity','已回读并留在她的本机空间：'+r.key+'。没有发 QQ。')
      const item=await get(apiFeature('space','work','?key='+encodeURIComponent(r.key)),10000).catch(()=>null)
      if(revision===mediaRevision && mediaRuntime && item?.ok===true && item.work?.key===r.key && item.media?.mime==='image/png' && item.media.base64){
        pic.src='data:image/png;base64,'+item.media.base64;pic.hidden=false
      }
    }catch{if(revision===mediaRevision)uiText('#full-draw-activity','没有取得这次生成的结果；如果已发往外部后端，先核对任务或费用，不重复提交。')}
    finally{drawingBusy=false;renderDrawingActions(drawingView,true)}
  }
  function setMediaRuntime(verified) {
    mediaRuntime=verified===true
    for(const control of nodes('[data-media-runtime]'))control.disabled=!mediaRuntime
    if(mediaRuntime)return
    renderRvcChoices(null)
    renderDrawingActions(null,true)
    const pic=$('#full-draw-image');pic.hidden=true;pic.removeAttribute('src')
    $('#full-media-artifacts').replaceChildren()
    const player=$('#full-media-audio')
    player.hidden=true
    if(player.hasAttribute('src')){player.removeAttribute('src');player.load()}
  }
  async function updateLocalMediaStatus(){
    const revision=++mediaRevision
    const rvcSelected={model:$('#full-rvc-model').value,method:$('#full-rvc-method').value}
    setMediaRuntime(false)
    uiText('#full-media-runtime','运行状态待核验；安装检查不需要 QQ。')
    await inspectSavedMedia()
    if(revision!==mediaRevision)return
    try {
      const r=await get(apiFeature('media','status'),12500)
      if(revision!==mediaRevision)return
      if(!r?.ok){uiText('#full-media-runtime','尚未核验本 OneBot 的媒体运行状态：'+err(r)+'。上方仍可检查已保存的绑定。');return}
      uiText('#full-media-runtime',['下面是本实例当前运行状态，不代表已成功推理。',...Object.entries(mediaFields).map(([k,v])=>{
        const item=r[k]
        return v.title+'：'+((k==='asr' && item?.reason) || stateLabels[item?.state] || item?.reason || '未知')+
          (item?.missing?.length?'；缺 '+item.missing.join('、'):'')
      })].join('\n'))
      setMediaRuntime(true)
      renderRvcChoices(r.rvc || null,rvcSelected)
      renderDrawingActions(r.drawing || null,true)
      await showSavedAudio(revision)
    } catch {if(revision===mediaRevision){setMediaRuntime(false);uiText('#full-media-runtime','媒体运行状态未确认；安装检查不受影响。')}}
  }
  async function showSavedAudio(revision){
    const r=await get(apiFeature('media','rvc-list'),6500)
    if(revision!==mediaRevision || !mediaRuntime)return
    const list=$('#full-media-artifacts');list.replaceChildren()
    if(!r?.ok){setMediaRuntime(false);uiText('#full-media-runtime','本实例的产物范围未核验；请刷新运行状态。安装检查不受影响。');return}
    for(const [kind,rows] of Object.entries({tts:r.tts || [],rvc:r.rvc || []})) for(const item of rows.slice(0,12)) {
      list.append(button((kind==='tts'?'语音':'翻唱')+' · '+niceDate(item.mtime),()=>setAudio('#full-media-audio',item.artifactId,kind)))
    }
  }
  async function showRvcJob(){
    if(!rvcJob || !mediaRuntime)return
    const revision=mediaRevision
    try{
      const r=await get(apiFeature('media','rvc-job','?id='+encodeURIComponent(rvcJob)),7000)
      if(revision!==mediaRevision || !mediaRuntime)return
      if(!r.ok || !r.job){uiText('#full-media-activity',r.ok?'这次任务未查到。':err(r));return}
      uiText('#full-media-activity',(stateLabels[r.job.status] || r.job.status)+' '+(r.job.err || r.job.log || ''))
      if(r.job.artifactId)setAudio('#full-media-audio',r.job.artifactId,'rvc')
    }catch(e){if(revision===mediaRevision)uiText('#full-media-activity',e.message)}
  }
  async function actMedia(name){
    if(name==='tts-check'){
      if(!await inspectSavedMedia('tts'))uiText('#full-media-activity','未读取到本机 TTS 绑定；没有生成任何语音。')
      return
    }
    if(!mediaRuntime){uiText('#full-media-activity','当前 OneBot 实例未核验。可以检查绑定，不能启动媒体任务或生成试听。');return}
    if(!['tts-preview','ollama-warm','rvc-start','rvc-cancel'].includes(name))return
    const revision=mediaRevision
    const b={}; const budget=name==='tts-preview'?195000:name==='ollama-warm'?136000:10000
    if(name==='tts-preview')b.text=$('#full-tts-text').value.trim()
    if(name==='rvc-start'){
      Object.assign(b,{song:$('#full-rvc-song').value.trim(),model:$('#full-rvc-model').value,pitch:Number($('#full-rvc-pitch').value),method:$('#full-rvc-method').value})
      if(!b.song || !rvcChoice?.models.includes(b.model))return toast('先选择授权目录内的音源和已核验权重。')
      if(!rvcChoice.ready || !rvcChoice.methods.includes(b.method))return toast('当前 RVC 尚未就绪或未选择已核对的 F0 方法。')
      if(!await confirmAction('启动本安装的本机翻唱任务？只转换与试听，不发送 QQ。'))return
      b.confirm=true
    }
    if(name==='rvc-cancel') { if(!rvcJob)return;b.id=rvcJob }
    await uiSend(apiFeature('media',name),b,'#full-media-activity',async r=>{
      if(revision!==mediaRevision || !mediaRuntime)return
      if(name==='tts-preview' && r.ok)setAudio('#full-media-audio',r.artifactId,'tts')
      if(name==='rvc-start'&&r.id){rvcJob=r.id;await showRvcJob()}
      if(name==='rvc-cancel'&&r.ok)uiText('#full-media-activity','取消请求已接受。请刷新作业，直到确认退出。')
    },budget)
  }
  const qzoneScopeKeys=['installation','role','account','owner','connection']
  const qzoneControls=['#full-qzone-enabled','#full-qzone-visibility','#full-qzone-runtime-tool','#full-qzone-preview-action','#full-qzone-confirm','#full-qzone-repair','#full-qzone-refresh']
  const qzoneScopeValid = r => r?.ok===true && r.online===true && typeof r.profileId==='string' && !!r.profileId &&
    typeof r.epoch==='string' && !!r.epoch && typeof r.revision==='string' &&
    qzoneScopeKeys.every(k=>typeof r.scope?.[k]==='string' && !!r.scope[k]) && Array.isArray(r.visibility)
  const sameQzoneLease = (a,b) => qzoneScopeValid(a) && qzoneScopeValid(b) && a.epoch===b.epoch && a.revision===b.revision && a.profileId===b.profileId &&
    qzoneScopeKeys.every(k=>a.scope[k]===b.scope[k])
  const canGrantQzone = r => qzoneScopeValid(r) && r.support==='verified_napcat' && !r.problem
  const canPreviewQzone = r => canGrantQzone(r) && r.manual===true && r.paused===false && !r.busy && !r.journalError && r.archiveAvailable===true
  const canRepairQzone = r => qzoneScopeValid(r) && !r.problem && r.lastAttempt?.status==='confirmed' && !!r.lastAttempt.tid
  function clearQzoneDraft(){
    qzonePreviewRevision++
    if(qzoneConfirmTimer!==null)clearTimeout(qzoneConfirmTimer)
    qzoneConfirmTimer=null;qzoneDraft=null
    $('#full-qzone-confirm').disabled=true;uiText('#full-qzone-preview','还没有预览。')
  }
  function clearQzoneState(message){
    qzoneRevision++;qzoneView=null;clearQzoneDraft()
    for(const key of qzoneControls) { const node=$(key); if(node) node.disabled=true }
    const enabled=$('#full-qzone-enabled'); if(enabled) enabled.checked=false
    const visibility=$('#full-qzone-visibility'); if(visibility) visibility.value='64'
    $('#full-qzone-archive').replaceChildren()
    uiText('#full-qzone-note',message)
  }
  function qzoneNote(r){
    const scope=r.scope || {}, a=r.lastAttempt
    if(!r.online) return '还没连上 QQ，先到「连接器」把 NapCat 连好。'
    if(r.support!=='verified_napcat') return '当前接入不支持发 QQ 空间，需要 NapCat 4.18.41。'
    const last = a ? ({ confirmed:'上次发成功', unknown:'上次结果不明', pre_send_rejected:'上次没发出', explicit_rejected:'上次被拒绝' }[a.status] || '上次状态不明') : ''
    return '账号 '+(scope.account || '')+' · 已连上'+(r.runtimeTool===true?' · Runtime 自主':' · 旧链定时')+(r.paused?' · 对外主动已暂停':'')+(last?' · '+last:'')
  }
  async function loadQzone(){
    clearQzoneState('正在读取 QQ 空间状态…')
    const revision=qzoneRevision
    try {
      const r=await get(apiFeature('qzone','status'),8500)
      if(revision!==qzoneRevision)return
      if(!r?.ok){clearQzoneState('没读到 QQ 空间状态：'+err(r));return}
      if(!qzoneScopeValid(r)){clearQzoneState(qzoneNote(r));return}
      const posts=await get(apiFeature('qzone','archive'),7000)
      if(revision!==qzoneRevision)return
      if(!posts?.ok || !Array.isArray(posts.rows)){clearQzoneState('发过的说说没读到，请点刷新重试。');return}
      qzoneView=r
      uiText('#full-qzone-note',qzoneNote(r))
      uiText('#full-qzone-runtime-note',r.runtimeTool===true?'Runtime 自主模式：她想发时调用 qzone_post；旧链定时器不掷骰子。':'旧链定时模式：按概率和时段发；Runtime 不提供 qzone_post。')
      const enabled=r.manual===true || r.auto===true
      const rt=$('#full-qzone-runtime-tool'); if(rt){ rt.checked=r.runtimeTool===true; rt.disabled=false }
      const cb=$('#full-qzone-enabled'); cb.checked=enabled; cb.disabled=!canGrantQzone(r) && !enabled
      const vs=$('#full-qzone-visibility')
      if(vs){ vs.disabled=!canGrantQzone(r); const v=String(r.autoVisibility || r.visibility[0] || 64); if([...vs.options].some(o=>o.value===v)) vs.value=v }
      $('#full-qzone-preview-action').disabled=!canPreviewQzone(r)
      $('#full-qzone-repair').disabled=!canRepairQzone(r)
      $('#full-qzone-refresh').disabled=false
      const list=$('#full-qzone-archive')
      list.replaceChildren()
      for(const row of [...posts.rows].reverse()){
        const at=new Date(row.t), stamp=Number.isFinite(at.getTime())
          ? (at.getMonth()+1)+'月'+at.getDate()+'日 '+String(at.getHours()).padStart(2,'0')+':'+String(at.getMinutes()).padStart(2,'0')
          : ''
        list.append(el('p',(stamp?stamp+' · ':'')+(rights[row.visibility] || '')+' · '+row.text,'muted'))
      }
    } catch {if(revision===qzoneRevision)clearQzoneState('读取失败，请点刷新重试。')}
  }
  async function qzoneGrant(manual,auto,visibility,autoVisibility){
    const view=qzoneView
    if(!qzoneScopeValid(view))return
    clearQzoneState('正在保存授权…')
    await uiSend(apiFeature('qzone','grant'),{action:(manual||auto)?'set':'revoke',scope:view.scope,epoch:view.epoch,revision:view.revision,
      confirm:true,manual,auto,visibility,autoVisibility},'#full-qzone-activity',null,12000)
    await loadQzone()
  }
  async function qzoneSwitch(on){
    const view=qzoneView
    if(!qzoneScopeValid(view)){const cb=$('#full-qzone-enabled');if(cb)cb.checked=!on;return toast('先刷新并核验当前账号。')}
    const cb=$('#full-qzone-enabled')
    if(on){
      if(!canGrantQzone(view)){cb.checked=false;return toast('当前接入还不能发说说。')}
      const visibility=Number($('#full-qzone-visibility').value||64)
      const label=rights[visibility]||'仅自己'
      if(!await confirmAction('打开后她可以自主发 QQ 空间（每天最多 1 条），也可以手动发。\n谁可以看：'+label+'\n\n确定打开？')){cb.checked=false;return}
      if(!sameQzoneLease(view,qzoneView)){await loadQzone();return}
      await qzoneGrant(true,true,[visibility],visibility)
    } else {
      if(!await confirmAction('关闭后她不能再发新的说说，已经发出去的不删。确定关闭？')){cb.checked=true;return}
      if(!sameQzoneLease(view,qzoneView)){await loadQzone();return}
      await qzoneGrant(false,false,[],0)
    }
  }
  async function qzoneRuntimeTool(on){
    const cb=$('#full-qzone-runtime-tool')
    if(!await confirmAction(on?'打开 Runtime 自主发说说？\\n她会自己决定什么时候发，不再由旧链定时器掷骰子；保存后需要重启机器人。':'关闭 Runtime 自主发说说，恢复旧链按概率定时发？\\n保存后需要重启机器人。')){if(cb)cb.checked=!on;return}
    const r=await send('/api/qzone/runtime-tool',{enabled:on},10000)
    if(!r?.ok){if(cb)cb.checked=!on;return toast('未保存：'+(r?.msg||r?.error||'未知原因'))}
    uiText('#full-qzone-runtime-note',on?'Runtime 模式已保存；重启机器人后生效。旧链定时器将不再自动发。':'旧链定时模式已保存；重启机器人后生效。')
  }
  async function qzoneVisibility(value){
    const view=qzoneView
    if(!view || (view.manual!==true && view.auto!==true))return
    const visibility=Number(value||64)
    if(!rights[visibility])return
    if(!await confirmAction('以后发说说默认给「'+rights[visibility]+'」看？') || !sameQzoneLease(view,qzoneView)){await loadQzone();return}
    await qzoneGrant(true,true,[visibility],visibility)
  }
  const composeQzone = () => ({visibility:Number($('#full-qzone-right').value || 0),content:$('#full-qzone-content').value.replace(/\r\n?/gu,'\n').trim()})
  async function previewQzone(){
    const view=qzoneView
    if(!canPreviewQzone(view))return
    const {visibility,content}=composeQzone()
    if(!rights[visibility] || !content || !view.visibility.includes(visibility))return toast('填写文字并明确选择已获准的可见范围。')
    clearQzoneDraft()
    const revision=qzonePreviewRevision
    const result=await uiSend(apiFeature('qzone','preview'),{content,visibility},'#full-qzone-activity',r=>{
      if(!r?.ok || qzoneView!==view || revision!==qzonePreviewRevision || !canPreviewQzone(view))return
      if(typeof r.token!=='string' || !r.token || r.visibility!==visibility || r.content!==content || !Number.isSafeInteger(r.expiresAt) || r.expiresAt<=Date.now())return
      qzoneDraft={view,token:r.token,expiresAt:r.expiresAt,content:r.content,visibility:r.visibility}
      uiText('#full-qzone-preview','发布账号 '+view.scope.account+' · '+rights[r.visibility]+'\n'+r.content)
      $('#full-qzone-confirm').disabled=false
      qzoneConfirmTimer=setTimeout(()=>{if(revision===qzonePreviewRevision)clearQzoneDraft()},Math.min(120000,r.expiresAt-Date.now()))
    },8000)
    if(revision===qzonePreviewRevision && qzoneView===view && (!result?.ok || !qzoneDraft))clearQzoneState('这次预览或许可未核验。请刷新当前连接与回执。')
  }
  async function confirmQzone(){
    const draft=qzoneDraft, view=qzoneView
    const matches = r => draft && canPreviewQzone(r) && sameQzoneLease(draft.view,r) && draft.expiresAt>Date.now() &&
      draft.visibility===composeQzone().visibility && draft.content===composeQzone().content && r.visibility.includes(draft.visibility)
    if(!matches(view)){clearQzoneDraft();return}
    if(!await confirmAction('确定现在按「'+rights[draft.visibility]+'」发表这条 QQ 说说？\n\n'+draft.content))return
    if(qzoneDraft!==draft || !matches(qzoneView)){clearQzoneDraft();return}
    clearQzoneState('提交前重新核验连接、许可与本次草稿。')
    const revision=qzoneRevision
    try {
      const fresh=await get(apiFeature('qzone','status'),8500)
      if(revision!==qzoneRevision)return
      if(!matches(fresh)){clearQzoneState('当前连接、许可或草稿已变更。本次未提交，请重新刷新并预览。');return}
    }catch{if(revision===qzoneRevision)clearQzoneState('当前状态未核验，本次未提交。请刷新并重新预览。');return}
    await uiSend(apiFeature('qzone','confirm'),{token:draft.token},'#full-qzone-activity',r=>{
      if(r.status==='unknown')uiText('#full-qzone-activity','发表结果未确认。先到 QQ 客户端核对，不重新发送。')
      if(r.ok)uiText('#full-qzone-activity',r.recordPersisted?'已取得发帖回执，并留档。':'已取得发帖回执，但本地未自动留档，请不要重发。')
    },35000)
    await loadQzone()
  }
  async function repairQzone(){
    const view=qzoneView
    if(!canRepairQzone(view) || !await confirmAction('只用已有回执修本地归档，不会发说说。继续？') || qzoneView!==view)return
    clearQzoneState('留档变更待重新核验。')
    await uiSend(apiFeature('qzone','repair'),{tid:view.lastAttempt.tid},'#full-qzone-activity',null,9000)
    await loadQzone()
  }
  let stickerView = null, stickerPicked = new Set(), stickerBusy = false
  const stickerMsg = text => uiText('#sticker-msg', text)
  async function loadStickers(group) {
    const grid = $('#sticker-grid')
    if (!grid) return
    try {
      const r = await get('/api/stickers' + (group ? '?group=' + encodeURIComponent(group) : ''), 12000)
      if (!r.ok) { stickerMsg('读取失败：' + err(r)); return }
      stickerView = r
      stickerPicked.clear()
      const sel = $('#sticker-group')
      if (sel) {
        sel.replaceChildren(...(r.groups || ['默认']).map(g => {
          const o = el('option', g); o.value = g; if (g === r.group) o.selected = true; return o
        }))
      }
      const tm = $('#sticker-tagmatch'); if (tm) tm.checked = r.tagMatch !== false
      grid.replaceChildren()
      for (const item of r.items || []) {
        const card = el('div', null, 'row')
        card.style.cssText = 'display:flex;flex-direction:column;gap:6px;border:1px solid var(--line,#ddd);border-radius:10px;padding:8px;min-width:0;overflow:hidden;height:100%'
        const top = el('div', null, 'row')
        top.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;width:100%'
        const cb = el('input'); cb.type = 'checkbox'; cb.title = '选择这张'
        cb.onchange = () => { if (cb.checked) stickerPicked.add(item.name); else stickerPicked.delete(item.name) }
        const nm = el('span', item.name, 'muted'); nm.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
        top.append(cb, nm)
        const img = el('img'); img.src = item.url; img.alt = item.name; img.loading = 'lazy'
        img.style.cssText = 'width:100%;height:120px;object-fit:contain;background:#0001;border-radius:8px'
        const tags = el('div', (item.tags || []).join(' · ') || '无标签', 'muted')
        tags.style.cssText = 'min-height:1.4em;font-size:12px'
        card.append(top, img, tags, button('改标签', () => editStickerTags(item)))
        grid.append(card)
      }
      stickerMsg((r.group || '默认') + ' · ' + (r.items || []).length + ' 张 · ' +
        (r.tagMatch === false ? '随机抽取' : '按标签匹配') + ' · ' +
        (r.source === 'package' ? '包内置（写入时会复制到角色目录）' : '角色表情目录'))
    } catch (e) { stickerMsg('读取失败：' + e.message) }
  }
  async function stickerSelectGroup(value) {
    if (!value) return
    const r = await send('/api/stickers/groups', { action: 'select', name: value }, 12000)
    if (!r?.ok) { stickerMsg('切换失败：' + err(r)); await loadStickers(); return }
    await loadStickers(r.active)
  }
  async function stickerNewGroup() {
    const raw = prompt('新建分组名（1–20 个字，只能用中文、字母、数字、空格、_ 或 -）', '')
    if (raw === null) return
    const name = raw.trim()
    if (!name) { stickerMsg('分组名不能为空。'); reportUi('add','failure','分组名不能为空。'); return }
    const r = await send('/api/stickers/groups', { action: 'create', name }, 12000)
    if (!r?.ok) { stickerMsg('新建失败：' + err(r)); return }
    stickerMsg('已新建分组：' + r.active)
    await loadStickers(r.active)
  }
  async function stickerTagMatch(on) {
    const r = await send('/api/stickers/settings', { tagMatch: !!on }, 12000)
    stickerMsg(r?.ok ? ('已改为' + (r.tagMatch ? '按标签匹配' : '随机抽取') + '，立即生效。') : ('没有保存：' + err(r)))
    await loadStickers()
  }
  async function editStickerTags(item) {
    const raw = prompt('标签（1–6 个中文词，用逗号分隔）', (item.tags || []).join('，'))
    if (raw === null) return
    const tags = raw.split(/[，,、;；\s]+/).map(x => x.trim()).filter(Boolean)
    const r = await send('/api/stickers/tags', { group: stickerView?.group, name: item.name, tags }, 12000)
    if (!r?.ok) { stickerMsg('没有保存：' + err(r)); return }
    stickerMsg('已改名为 ' + r.name)
    await loadStickers(stickerView?.group)
  }
  function stickerDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader()
      fr.onload = () => resolve(String(fr.result))
      fr.onerror = () => reject(fr.error || Error('读取失败'))
      fr.readAsDataURL(file)
    })
  }
  async function uploadStickers(files) {
    const list = [...(files || [])]
    const input = $('#sticker-upload'); if (input) input.value = ''
    if (!list.length) return
    if (stickerBusy) { stickerMsg('上一批还在传，等它完成'); return }
    stickerBusy = true
    let added = 0, errors = []
    try {
      let batch = [], bytes = 0
      const flush = async () => {
        if (!batch.length) return
        const r = await send('/api/stickers/upload', { files: batch, group: stickerView?.group }, 120000)
        if (r?.ok) added += r.added?.length || 0
        if (r?.errors?.length) errors.push(...r.errors)
        else if (!r?.ok) errors.push(err(r))
        batch = []; bytes = 0
      }
      for (const f of list) {
        if (!/\.(png|jpe?g|gif|webp)$/i.test(f.name)) { errors.push(f.name + '：只支持 png/jpg/gif/webp'); continue }
        if (f.size > 8 * 1024 * 1024) { errors.push(f.name + '：超过 8 MB'); continue }
        const data = await stickerDataUrl(f)
        batch.push({ name: f.name, data }); bytes += data.length
        if (batch.length >= 5 || bytes > 36 * 1024 * 1024) await flush()
      }
      await flush()
      stickerMsg(added + ' 张已上传到「' + (stickerView?.group || '默认') + '」' + (errors.length ? '；' + errors.slice(0, 3).join('；') : ''))
      reportUi('add',added ? (errors.length ? 'partial' : 'success') : 'failure',added ? '已添加 '+added+' 张表情。' + (errors.length ? ' 部分未添加，详情见页面。' : '') : '没有添加到表情，详情见页面。')
      await loadStickers(stickerView?.group)
    } catch (e) {
      stickerMsg('上传失败：' + e.message)
      reportUi('add','unknown','上传结果未确认，请查看当前分组。')
    }
    finally { stickerBusy = false }
  }
  async function removeStickers() {
    const names = [...stickerPicked], group = stickerView?.group
    if (!names.length) { stickerMsg('先勾选要移除的表情'); return }
    if (!await confirmAction('从「' + (group || '默认') + '」移除选中的 ' + names.length + ' 张？会移动到 old-stickers，不直接删除。')) return
    const r = await send('/api/stickers/remove', { names, group }, 20000)
    stickerMsg(r?.ok ? ('已移除 ' + (r.removed?.length || 0) + ' 张') : ('没有移除：' + err(r)))
    await loadStickers(stickerView?.group)
  }

  async function loadSpace(){
    try{
      spaceForm=await get('/api/install/space',7000)
      if(spaceForm.ok){for(const [suffix,key] of [['enabled','enabled'],['bg','background'],['reminders','reminderEnabled']])$('#full-space-'+suffix).checked=spaceForm.space[key] === true;$('#full-space-save').disabled=spaceForm.connection!=='onebot'}
      const r=await get(apiFeature('space','status'),9500)
      if(!r.ok){out('#full-space-note',r);return}
      uiText('#full-space-note','当前角色 '+r.role+' · QQ '+r.account+(r.locallyPaused?' · 本机已暂停':'')+(r.globallyPaused?' · 全局已暂停':'')+
        ' · '+(r.modelReady?'模型配置齐备（未在此调用）':'模型未配置')+'\n'+(r.relativeRoot || '作品在当前安装 bot/data/profiles 下的角色账号目录。'))
      const [works,tasks,book]=await Promise.all(['works','tasks','handbook'].map(x=>get(apiFeature('space',x),9000)))
      const w=$('#full-space-works');w.replaceChildren()
      if(works.ok)for(const row of works.rows)w.append(button(row.key,()=>showWork(row.key)))
      const q=$('#full-space-queue');q.replaceChildren()
      if(tasks.ok)for(const row of tasks.tasks){
        const item=el('div',null,'row')
        item.append(el('span',(spaceLabels[row.status] || stateLabels[row.status] || row.status)+' · '+row.text))
        if(row.lastNote && row.status!=='finished')item.append(el('small',row.lastNote,'muted'))
        if(row.status==='pending')item.append(button('取消该任务',()=>spaceAction('cancel',{id:row.id,confirm:true},'只取消此本机任务，不删除文件。')))
        q.append(item)
      }
      const h=$('#full-space-handbook');h.replaceChildren()
      if(book.ok)for(const row of book.rows || []){
        const item=el('div',null,'row');item.append(el('span',row.text || row.note || row.id))
        if(row.id)item.append(button('续作',()=>spaceAction('resolve',{id:row.id,action:'resume',confirm:true},'继续写这项本机任务，不发 QQ。')))
        h.append(item)
      }
    }catch(e){uiText('#full-space-note',e.message)}
  }
  let workRevision = 0
  async function showWork(key){
    const revision=++workRevision, img=$('#full-space-work-image')
    img.hidden=true;img.removeAttribute('src')
    try{
      const r=await get(apiFeature('space','work','?key='+encodeURIComponent(key)),12000)
      if(revision!==workRevision)return
      if(!r.ok)return out('#full-space-work',r)
      if(r.media){
        const {mime,base64}=r.media
        if(!['image/png','image/jpeg','image/webp','image/gif','image/bmp'].includes(mime) || typeof base64!=='string' || !base64){
          uiText('#full-space-work','这件作品的图片格式无法在此安全预览。');return
        }
        img.src='data:'+mime+';base64,'+base64;img.hidden=false
      }
      uiText('#full-space-work',r.text ?? r.work?.key ?? '')
    }catch(e){if(revision===workRevision)uiText('#full-space-work',e.message)}
  }
  async function saveSpace(){
    if(!spaceForm?.ok)return
    const space={enabled:$('#full-space-enabled').checked,background:$('#full-space-bg').checked,reminderEnabled:$('#full-space-reminders').checked}
    const r=await uiSend('/api/install/space',{version:spaceForm.version,space},'#full-space-activity',null,10000)
    if(r?.ok){spaceForm=r;uiText('#full-space-activity','已保存。下次启动载入；未触发创作或提醒。')}
  }
  async function spaceAction(action,value,question){
    if(question&&!await confirmAction(question))return
    if(action==='submit'){
      const draft=$('#full-space-task'),text=draft.value.trim()
      if(!text)return toast('先写一个本机创作任务。')
      // The original local ticket can be retained after an ambiguous request.
      if(draft.dataset.source!==text){draft.dataset.source=text;draft.dataset.ticket=crypto.randomUUID()}
      value={text,requestId:draft.dataset.ticket}
    }
    await uiSend(apiFeature('space',action),value,'#full-space-activity',async r=>{
      if(action==='submit'&&r.ok){const d=$('#full-space-task');d.value='';delete d.dataset.source;delete d.dataset.ticket;uiText('#full-space-activity','任务已存入本机队列，尚未执行。')}
      if(action==='run'&&r.ok)uiText('#full-space-activity','本机执行结果：'+(r.outcome || r.status || '请查看任务和作品')+'；未发送 QQ。')
      await loadSpace()
    },action==='run'?244000:12000)
  }
  function observeRuntime(st){
    const i=st?.install, onebot=st?.control===true && st.connected===true && i?.connection?.kind==='onebot'
    if(qzoneView && (!onebot || i.key!==qzoneView.scope.installation || i.profile!==qzoneView.scope.role || i.botUid!==qzoneView.scope.account ||
        i.ownerUid!==qzoneView.scope.owner || i.connection.id!==qzoneView.profileId))clearQzoneState('当前实例或账号范围未核验，请刷新 QQ 空间。')
    if(mediaRuntime && !onebot){mediaRevision++;setMediaRuntime(false);uiText('#full-media-runtime','本 OneBot 已不在核验状态。安装检查仍可使用。')}
  }
  $('#full-qzone-content').addEventListener('input',clearQzoneDraft)
  $('#full-qzone-right').addEventListener('change',clearQzoneDraft)
  $('#full-draw-cloud').addEventListener('change',()=>renderDrawingActions(drawingView))
  for(const k of ['text','negative','width','height','seed'])$('#full-draw-'+k).addEventListener('input',()=>renderDrawingActions(drawingView,true))
  const enter={workroom:()=>readOnce('space',loadSpace),stickers:loadStickers,qzone:()=>readOnce('qzone',loadQzone),mediaSetup:()=>readOnce('media',loadMediaSetup)}
  window.NapAtriFull=Object.freeze({enter,observeRuntime,media:actMedia,refreshMedia:updateLocalMediaStatus,saveMedia:saveMediaBindings,rvcJob:showRvcJob,drawing:actDrawing,
    qzoneSwitch,qzoneVisibility,qzoneRuntimeTool,previewQzone,confirmQzone,repairQzone,space:spaceAction,saveSpace,stickers:loadStickers,stickersUpload:uploadStickers,stickersRemove:removeStickers,
    stickerSelectGroup,stickerNewGroup,stickerTagMatch})
  if(enter[activePane])void enter[activePane]()
})()
