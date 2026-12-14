// SnowLuma remains a separately installed application. No installer, update,
// QQ session access or generic command/proxy route is exposed here.
import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { envForLauncher } from './qq-launchers.mjs'
import { inspectQQ,desktopReport } from './qq-health.mjs'
import { probeSnowLuma } from './snowluma.mjs'

const run=promisify(execFile)
const build='c4b643682c60f857123cf703faffa9f7cbeb266bc4032528dce16dd9e410cb2b'
const unavailable='请选择 SnowLuma 2.4.2 Windows x64 完整版解压目录（含 launcher.bat），其他版本可用手动接入。'
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&resolve(a).toLowerCase()===resolve(b).toLowerCase()
function regular(path,dir=false){
  const st=lstatSync(path)
  if(st.isSymbolicLink() || !(dir?st.isDirectory():st.isFile()) || !same(path,realpathSync.native(path))) throw Error(unavailable)
  return st
}
function read(path){
  if(regular(path).size>1048576) throw Error(unavailable)
  return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
}
export function inspectSnow(path,verify=false){
  if(process.platform!=='win32'|| typeof path!=='string'||path.length>520|| !/^[a-z]:[\\/]/i.test(path)|| /[\p{Cc}\p{Cf}"<>|*?:]/u.test(path.slice(2))) throw Error(unavailable)
  try{
    const root=resolve(path)
    regular(root,true);regular(join(root,'launcher.bat'))
    const meta=read(join(root,'release.json'))
    if(meta.version!=='2.4.2'||meta.target!=='win32-x64'||read(join(root,'package.json')).name!=='@snowluma/runtime')throw Error()
    if(existsSync(join(root,'config')))regular(join(root,'config'),true)
    if(verify){
      // Pin the supplied build, including the native dependencies and WebUI.
      const names=['node.exe','index.mjs','release.json','package.json','PRIVACY.md','EULA.md']
      function walk(dir){
        const abs=join(root,dir);regular(abs,true)
        if(dir.split('/').length>8)throw Error()
        for(const entry of readdirSync(abs,{withFileTypes:true})){
          const name=dir+'/'+entry.name
          if(entry.isDirectory())walk(name);else names.push(name)
          if(names.length>70)throw Error()
        }
      }
      walk('client');walk('native')
      const hash=createHash('sha256');let bytes=0
      for(const name of names.sort()){
        const file=join(root,name);bytes+=regular(file).size
        if(bytes>220*1024*1024)throw Error()
        hash.update(name+'\0').update(createHash('sha256').update(readFileSync(file)).digest())
      }
      if(hash.digest('hex')!==build)throw Error()
    }
    return root
  }catch{throw Error(unavailable)}
}
function server(root,uin){
  const config=join(root,'config');regular(config,true)
  const row=read(join(config,'onebot_'+uin+'.json'))
  const servers=row?.networks?.wsServers
  if(!Array.isArray(servers))return
  const active=servers.filter(x=>x && x.enabled!==false && (x.role??'Universal')==='Universal')
  if(active.length!==1)return
  const {port,host,path='/',accessToken:token,messageFormat='array'}=active[0]
  if(!['127.0.0.1','localhost','0.0.0.0','::','::1','[::1]'].includes(host)||messageFormat!=='array'||!Number.isInteger(port)||port<1||port>65535||typeof token!=='string'||!/^[\x21-\x7e]{1,300}$/.test(token))return
  if(typeof path!=='string'||path.length>512||!/^\/(?!\/)[^?#\\\s\p{Cc}]*$/u.test(path))return
  const local=host.includes(':')?'[::1]':'127.0.0.1',url=new URL('ws://'+local+':'+port+path)
  if(url.hostname!==local||url.pathname!==path)return
  return {wsUrl:url.href,expectedBot:uin,token}
}
// Only the registered, signed Tencent desktop client can be opened. No QQ
// password, QR data, third-party command, user argument or process ID accepted.
async function registered(){
  const script=String.raw`$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;foreach($k in 'HKLM:\SOFTWARE\WOW6432Node\Tencent\QQNT','HKLM:\SOFTWARE\Tencent\QQNT'){$base=(Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue).Install;if(!$base){continue};$exe=Join-Path $base 'QQ.exe';if($exe -notmatch '^[A-Za-z]:\\' -or !(Test-Path -LiteralPath $exe -PathType Leaf)){continue};$s=Get-AuthenticodeSignature -LiteralPath $exe;if($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -match '(^|, )O= Tencent Technology \(Shenzhen\) Company Limited(,|$)|(^|, )O=Tencent Technology \(Shenzhen\) Company Limited(,|$)'){[Console]::WriteLine($exe);[Console]::WriteLine((Get-Item -LiteralPath $exe).VersionInfo.FileVersion);exit 0}};exit 1`
  try{
    const {stdout}=await run(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{env:envForLauncher(),timeout:12000,windowsHide:true,encoding:'utf8'})
    const [exe,build]=stdout.trim().split(/\r?\n/);regular(exe)
    if(!/^\d+\.\d+\.\d+\.\d+$/.test(build))throw Error()
    if(!/^[a-z]:\\[^\r\n]+\\QQ\.exe$/i.test(exe))throw Error()
    return {exe,version:build.replace(/\.(\d+)$/,'-$1')}
  }catch{throw Error('未确认本机腾讯签名的桌面 QQ，请直接从系统打开 QQ。')}
}
export function qqHealth(){return desktopReport(registered)}
export async function desktopQQ(){
  const target=await registered(),report=await inspectQQ(target)
  if(report.state!=='verified')throw Error(report.summary+'。'+report.detail)
  return target.exe
}
async function openQQ(){
  const exe=await desktopQQ()
  await new Promise((ok,fail)=>{
    const child=spawn(exe,[],{cwd:resolve(exe,'..'),shell:false,env:envForLauncher(),stdio:'ignore',windowsHide:false})
    child.once('error',()=>fail(Error('桌面 QQ 未能打开，请从系统启动。')))
    child.once('spawn',()=>{child.unref();ok()})
  })
}
function settings(root){
  const cfg=join(root,'config'), runtime=join(cfg,'runtime.json'), auth=join(cfg,'webui.json')
  let port=5099,tls=false
  try{
    if(existsSync(runtime)){
      const r=read(runtime)
      if(Number.isInteger(r.webuiPort)&&r.webuiPort>0&&r.webuiPort<65536)port=r.webuiPort
      tls=r.webuiTls?.enabled===true
    }
    if(existsSync(auth))regular(auth)
    return {port,tls,fresh:!existsSync(auth),needsRotation:existsSync(auth)&&read(auth)?.mustChangePassword===true}
  }catch{throw Error('管理页配置无法读取，请先检查所选安装。')}
}
async function freePort(port){
  const { createServer }=await import('node:net')
  return new Promise(resolve=>{
    const s=createServer();s.once('error',()=>resolve(false));s.listen(port,'127.0.0.1',()=>s.close(()=>resolve(true)))
  })
}
export function createSnowDesk(){
  let owned=null,busy=false,scanning=false,approved='',lastFailure=''
  const tickets=new Map()
  function state(root){
    const mine=owned&&same(owned.root,root), cfg=settings(root)
    return {path:root,defaultPanel:cfg.fresh?'':(cfg.tls?'https':'http')+'://127.0.0.1:'+cfg.port+'/',fresh:cfg.fresh,managed:!!mine,panel:mine?owned.panel:'',other:!!owned&&!mine,failed:!owned&&same(approved,root)?lastFailure:''}
  }
  async function start(root,body){
    if(owned){if(!same(root,owned.root))throw Error('请先停止本控制台已启动的另一份 SnowLuma。');return}
    const cfg=settings(root)
    if(!(await freePort(cfg.port)))throw Error('管理端口已被使用。若已自行启动，请点「识别账号」，不会重复启动。')
    if(cfg.needsRotation)throw Error('原安装尚未更改临时管理密码。请先从原版启动器完成首次改密，再回到这里启动。')
    if(cfg.fresh && (typeof body.password!=='string'|| !/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{10,128}$/u.test(body.password)||/[\p{Cc}]/u.test(body.password)))throw Error('首次启动请设置 10–128 位管理密码，含大小写字母和数字。')
    const env={...envForLauncher(),SNOWLUMA_UPDATE_ROOT:root,SNOWLUMA_WEBUI_HOST:'127.0.0.1',SNOWLUMA_WEBUI_PORT:String(cfg.port)}
    if(cfg.fresh)env.SNOWLUMA_WEBUI_BOOTSTRAP_PASSWORD=body.password
    const child=spawn(join(root,'node.exe'),[join(root,'index.mjs')],{cwd:root,env,windowsHide:true,shell:false,detached:false,stdio:['ignore','ignore','ignore','ipc']})
    const entry={child,root,panel:'',stopping:false};owned=entry;lastFailure=''
    const ended=()=>{if(owned===entry){owned=null;tickets.clear();if(!entry.stopping)lastFailure='SnowLuma 已退出，请检查安装和端口。'}}
    child.once('error',ended);child.once('exit',ended)
    child.on('message',async msg=>{
      if(msg!=='ready'||entry!==owned||entry.stopping)return
      const origin=(cfg.tls?'https':'http')+'://127.0.0.1:'+cfg.port
      // IPC readiness alone doesn't prove the web listener succeeded.
      try{
        const res=await fetch(origin+'/api/ui/public',{signal:AbortSignal.timeout(2800),redirect:'error'})
        const data=await res.json()
        if(res.ok&&data?.appearance && owned===entry)entry.panel=origin+'/'
      }catch{}
    })
    for(let i=0;i<65 && owned===entry && !entry.panel;i++)await delay(150)
    if(owned!==entry)throw Error(lastFailure||'启动已取消。')
  }
  async function stop(root){
    const item=owned
    if(!item||!same(item.root,root))throw Error('只可停止当前控制台启动的 SnowLuma。')
    item.stopping=true
    if(item.child.connected)item.child.send('shutdown',()=>{})
    for(let i=0;i<80&&item===owned;i++)await delay(125)
    if(item===owned)throw Error('仍在退出中，未强制终止。')
    approved='';tickets.clear();lastFailure=''
  }
  async function scan(root,expected,prior){
    if(scanning)throw Error('正在检查账号，请稍候。')
    const dir=join(root,'config'),found=[]
    if(!existsSync(dir))return {found}
    regular(dir,true)
    const ids=readdirSync(dir).map(n=>/^onebot_([1-9]\d{4,19})\.json$/i.exec(n)?.[1]).filter(x=>x&&(!expected||x===expected))
    if(ids.length>8)throw Error('本机有多个账号，请先填写固定机器人 QQ。')
    scanning=true
    try{
      let wrong=false
      await Promise.all(ids.map(async uid=>{
        try{
          const row=server(root,uid);if(!row)return
          await probeSnowLuma(row)
          if(!same(approved,root))return
          const id=randomUUID();tickets.set(id,{...row,root,expires:Date.now()+300000})
          const saved=prior?.launcher==='snowluma'&&same(prior.launcherPath,root)&&prior.wsUrl===row.wsUrl&&prior.expectedBot===uid&&prior.token===row.token
          found.push({id,account:uid,url:row.wsUrl,saved})
        }catch(e){if(e.code==='snowluma_wrong_service')wrong=true}
      }))
      while(tickets.size>32)tickets.delete(tickets.keys().next().value)
      return {found:found.sort((a,b)=>a.account.localeCompare(b.account)),hint:found.length?'':wrong?'端口属于其他协议端，请检查 SnowLuma 的 WS 端口。':ids.length?'已找到账号配置，正在等候 SnowLuma 和 QQ 上线。':'等待 QQ 登录并在 SnowLuma 中接入。'}
    }finally{scanning=false}
  }
  function connection(body){
    const p=body.profile
    if(!body.snowTicket)return p
    const t=tickets.get(body.snowTicket)
    if(!t || t.expires<Date.now() || p?.launcher!=='snowluma' || p.kind!=='onebot' || p.direction!=='forward'||p.token||p.expectedBot!==t.expectedBot || p.wsUrl!==t.wsUrl || !same(t.root,p.launcherPath))throw Error('已识别账号发生变化或超时，请重新识别。')
    const current=server(inspectSnow(t.root),t.expectedBot)
    if(current?.token!==t.token||current.wsUrl!==t.wsUrl)throw Error('SnowLuma 配置已变化，请重新识别。')
    return {...p,token:t.token}
  }
  async function handle(action,body,prior){
    if(action==='stop' && body.confirmed===true && owned && typeof body.path==='string' && same(body.path,owned.root)){await stop(owned.root);return {stopped:true}}
    if(action==='info' && !body.path)return owned?state(owned.root):{}
    const root=inspectSnow(body.path)
    if(action==='info')return state(root)
    if(action==='poll'){
      if(!same(approved,root))throw Error('请重新点击识别账号。')
      return {...state(root),...await scan(root,body.expected,prior)}
    }
    if(body.confirmed!==true || busy)throw Error('请先确认操作或等待当前操作结束。')
    busy=true
    try{
      if(action==='qq'){await openQQ();return state(root)}
      if(!['start','watch'].includes(action))throw Error('未知操作。')
      inspectSnow(root,true)
      if(action==='start')await start(root,body)
      approved=root
      return state(root)
    }finally{busy=false}
  }
  return {handle,connection,managed:()=>!!owned,consumed:id=>tickets.delete(id)}
}
