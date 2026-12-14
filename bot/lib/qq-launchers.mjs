// Only launch recognized local installations selected by the operator. No
// arbitrary commands/arguments, login password, package installer, UAC or QQ kill.
import { execFile, spawn } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
const candidates = Object.freeze({
  napcat: [
    { entry:'launcher-user.bat', needs:['napcat.mjs','loadNapCat.js','NapCatWinBootMain.exe','NapCatWinBootHook.dll'] },
    { entry:'NapCatQQ-Desktop.exe', needs:[] },
  ],
  llonebot: [ {entry:'LuckyLillia.exe',needs:[]}, {entry:'llbot.exe',needs:[]}, {entry:'LLOneBot.exe',needs:[]} ],
})
export const envForLauncher = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(?:SystemRoot|SystemDrive|windir|ProgramFiles(?:\(x86\))?|ProgramW6432|CommonProgramFiles(?:\(x86\))?|CommonProgramW6432|ProgramData|AllUsersProfile|ComSpec|USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|USERDOMAIN|USERDOMAIN_ROAMINGPROFILE|USERDNSDOMAIN|COMPUTERNAME|SESSIONNAME|LOGONSERVER|APPDATA|LOCALAPPDATA|TEMP|TMP|PATH|PATHEXT|PSModulePath|OS|PROCESSOR_ARCHITECTURE|PROCESSOR_IDENTIFIER|PROCESSOR_LEVEL|PROCESSOR_REVISION|PUBLIC|NUMBER_OF_PROCESSORS)$/iu.test(k)))
const goodPath = p => typeof p === 'string' && /^[A-Za-z]:[\\/]/u.test(p) && !/[\p{Cc}\p{Cf}"<>|*?]/u.test(p) && p.length <= 520
function noLink(path,type) {
  try { const s = lstatSync(path); return !s.isSymbolicLink() && (type === 'dir' ? s.isDirectory() : s.isFile()) }
  catch { return false }
}
export function inspectLauncher(kind,path) {
  if (process.platform !== 'win32' || !Object.hasOwn(candidates,kind) || !goodPath(path) || !noLink(path,'dir')) return null
  const clean = resolve(path), cwd = realpathSync(clean)
  if (!goodPath(cwd) || cwd.toLowerCase() !== clean.toLowerCase()) return null
  const found = candidates[kind].find(({entry,needs}) => [entry,...needs].every(name=>noLink(join(cwd,name),'file')))
  return found ? { kind,path:cwd,entry:found.entry } : null
}
export function detectLaunchers(here) {
  const result = []
  for (const [kind, names] of [['napcat',['napcat','NapCatQQ','NapCatQQ-Desktop']],['llonebot',['LLOneBot','LLBot','LuckyLillia']]]) {
    for (const dir of names) for (const root of [resolve(here,'..'),process.env.ProgramFiles,process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Programs')].filter(Boolean)) {
      const path = join(root,dir)
      try {
        const info = existsSync(path) && inspectLauncher(kind,path)
        if (info && !result.some(row=>row.path.toLowerCase() === info.path.toLowerCase())) result.push(info)
      } catch {}
    }
  }
  return result
}
export function chooseLauncherDirectory(snow=false) {
  if (process.platform !== 'win32') throw Error('本机目录选择只支持 Windows。')
  // 2026-12-05 修复：FolderBrowserDialog 从后台进程弹出时不会前置，会被浏览器盖住。
  // 先创建一个 TopMost 的隐藏 owner 窗体，再以它为 owner 显示对话框（实测 is_foreground: False -> True）。
  const description=snow?'选择已解压的 SnowLuma 安装目录（包含 launcher.bat）':'Select a locally installed QQ launcher folder'
  const program = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;Add-Type -AssemblyName System.Windows.Forms;$f=New-Object System.Windows.Forms.Form;$f.TopMost=$true;$f.ShowInTaskbar=$false;$f.WindowState='Minimized';$f.Show();$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='"+description+"';$d.ShowNewFolderButton=$false;try{if($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK){[Console]::WriteLine($d.SelectedPath)}}finally{$d.Dispose();$f.Close();$f.Dispose()}"
  return new Promise((resolve,reject)=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command',program],
    {encoding:'utf8',timeout:90000,windowsHide:true,env:envForLauncher()},(error,stdout)=>{
      if (error) return reject(Error('目录选择失败或已超时。' + (error.message ? '（' + error.message + '）' : '')))
      const path = stdout.trim()
      if (path && !goodPath(path)) return reject(Error('请选择本机盘符下的安装目录。'))
      resolve(path)
    }))
}
export function localLauncherManager({ spawnProcess = spawn, inspect = inspectLauncher } = {}) {
  const children = new Map()
  const inspectProfile = row => row?.kind === 'onebot' && inspect(row.launcher,row.launcherPath)
  function status(row) {
    const info = inspectProfile(row)
    const protectedMode = info?.entry === 'launcher-user.bat'
    const stage = protectedMode ? 'connect_only' : children.get(row?.id)?.state || (info ? 'registered' : 'not_configured')
    return { available:!!info && !protectedMode, entry:info?.entry || '', running:stage==='started', stage, protectedMode }
  }
  async function start(row) {
    const info=inspectProfile(row)
    if(!info)throw Error('未找到已确认的本机登录器。')
    if(info.entry==='launcher-user.bat')throw Error('此安装仅连接独立的 NapCat 服务，不运行旧脚本，也不改写桌面 QQ。')
    if(!['NapCatQQ-Desktop.exe','LuckyLillia.exe','llbot.exe','LLOneBot.exe'].includes(info.entry))throw Error('未识别的登录器。')
    if(children.get(row.id)?.state==='started')return status(row)
    if([...children.values()].some(e=>['starting','started'].includes(e.state)))throw Error('另一个登录器尚未退出，不会强制关闭。')
    const child=spawnProcess(join(info.path,info.entry),[],{cwd:info.path,env:envForLauncher(),stdio:'ignore',shell:false,windowsHide:false})
    const entry={state:'starting'};children.set(row.id,entry)
    await new Promise((resolve,reject)=>{
      child.once('spawn',()=>{entry.state='started';child.unref();resolve()})
      child.on('error',()=>{entry.state='error';reject(Error('Windows 未能启动该登录器。'))})
      child.once('exit',()=>{entry.state='exited'})
    })
    return status(row)
  }
  return {status,start,occupied:()=>[...children.values()].some(e=>['starting','started'].includes(e.state))}
}
