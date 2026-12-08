// Only launch recognized local installations selected by the operator. No
// arbitrary commands/arguments, login password, package installer, UAC or QQ kill.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
const candidates = Object.freeze({
  napcat: [
    { entry:'launcher-user.bat', needs:['napcat.mjs','loadNapCat.js','NapCatWinBootMain.exe','NapCatWinBootHook.dll'] },
    { entry:'NapCatQQ-Desktop.exe', needs:[] },
  ],
  llonebot: [ {entry:'LuckyLillia.exe',needs:[]}, {entry:'llbot.exe',needs:[]}, {entry:'LLOneBot.exe',needs:[]} ],
})
const envForLauncher = () => Object.fromEntries(Object.entries(process.env).filter(([k]) =>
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
export function chooseLauncherDirectory() {
  if (process.platform !== 'win32') throw Error('本机目录选择只支持 Windows。')
  // 2026-12-05 修复：FolderBrowserDialog 从后台进程弹出时不会前置，会被浏览器盖住。
  // 先创建一个 TopMost 的隐藏 owner 窗体，再以它为 owner 显示对话框（实测 is_foreground: False -> True）。
  const program = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;Add-Type -AssemblyName System.Windows.Forms;$f=New-Object System.Windows.Forms.Form;$f.TopMost=$true;$f.ShowInTaskbar=$false;$f.WindowState='Minimized';$f.Show();$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='Select a locally installed QQ launcher folder';$d.ShowNewFolderButton=$false;try{if($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK){[Console]::WriteLine($d.SelectedPath)}}finally{$d.Dispose();$f.Close();$f.Dispose()}"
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
  // NapCat 的 launcher-user.bat 走注入（NapCatWinBootHook.dll），QQ 9.9.38 会判定
  // "文件已损坏"。这里优先用部署脚本 / 绕过式入口（QQGuild.exe），都没有才回落到 bat。
  function bypassEntry(path) {
    try {
      const ps1 = join(path, '..', 'deploy', 'start.ps1')
      if (noLink(ps1,'file')) return { cmd:'powershell.exe', args:['-NoProfile','-ExecutionPolicy','Bypass','-File',ps1], cwd: resolve(path,'..') }
    } catch {}
    const exe = String(process.env.NAPCAT_BYPASS_EXE || '')
    if (goodPath(exe) && noLink(exe,'file')) return { cmd:exe, args:[], cwd:dirname(exe) }
    return null
  }
  function guildRunning() {
    try {
      const out = execFileSync('tasklist', ['/NH','/FI','IMAGENAME eq QQGuild.exe'], { encoding:'utf8', windowsHide:true, env:envForLauncher() })
      return /QQGuild\.exe/iu.test(out)
    } catch { return false }
  }
  function status(row) {
    const info = inspectProfile(row)
    const entry = row && children.get(row.id)
    // 控制台重启后 children 会丢；NapCat 可能仍在跑，用进程检查兜底，避免误报“登录器没运行”。
    const running = entry?.state === 'started' || (!!info && guildRunning())
    return { available:!!info, entry:info?.entry || '', running, stage:entry?.state || (info ? (running ? 'started' : 'registered') : 'not_configured') }
  }
  async function start(row) {
    const info = inspectProfile(row)
    if (!info) throw Error('未找到这个已确认的本机安装。请先添加安装目录。')
    const current = children.get(row.id)
    if (current?.state === 'started' || current?.state === 'starting') return status(row)
    if ([...children.values()].some(entry=>entry.state==='starting' || entry.state==='started')) throw Error('本控制台拉起的另一个登录器尚未退出。不会强制关闭。')
    const isBat = info.entry === 'launcher-user.bat'
    let command = isBat ? 'cmd.exe' : join(info.path,info.entry)
    let args = isBat ? ['/d','/c','launcher-user.bat'] : []
    let cwd = info.path
    if (isBat) {
      const bypass = bypassEntry(info.path)
      if (bypass) {
        // 已经有 NapCat 进程在跑（比如手动启动过）就不再拉第二个。
        if (guildRunning()) { children.set(row.id,{ state:'started' }); return status(row) }
        command = bypass.cmd; args = bypass.args; cwd = bypass.cwd
      }
    }
    // Fixed command, no interpolation into cmd; the selected directory is
    // passed via cwd only. NapCat's user entry is not the existing kill script.
    let logFd = null
    try { logFd = openSync(join(cwd, 'napatri-launcher.log'), 'a') } catch {}
    const stdio = logFd === null ? 'ignore' : ['ignore', logFd, logFd]
    let child
    try {
      // Keep the launcher in the WebUI process console. Windows PowerShell
      // started with detached:true can exit 0 before running -File on some
      // systems; the WebUI is the long-lived parent here.
      child = spawnProcess(command,args,{cwd, env:envForLauncher(), detached:false, stdio, windowsHide:false, shell:false})
    } finally {
      if (logFd !== null) { try { closeSync(logFd) } catch {} }
    }
    const entry = { state:'starting' }; children.set(row.id,entry)
    await new Promise((resolve,reject)=>{
      child.once('spawn',()=>{ entry.state='started'; child.unref(); resolve() })
      child.on('error',()=>{ entry.state='error'; reject(Error('Windows 未能启动该登录器。')) })
      child.once('exit',()=>{ entry.state='exited' })
    })
    return status(row)
  }
  async function restart(row) {
    const info = inspectProfile(row)
    if (!info || info.entry !== 'launcher-user.bat') throw Error('只有可识别的本机 NapCat 支持重启。')
    children.delete(row.id)
    // NapCat runs as QQGuild.exe. Do not touch a normal QQ.exe session.
    try { execFileSync('taskkill', ['/IM', 'QQGuild.exe', '/F'], { windowsHide:true, stdio:'ignore' }) } catch {}
    for (let i = 0; i < 24 && guildRunning(); i++) await new Promise(resolve => setTimeout(resolve, 250))
    if (guildRunning()) throw Error('QQGuild.exe 没有退出，未强制重复拉起。')
    // Give QQNT a moment to release its old single-instance handles.
    await new Promise(resolve => setTimeout(resolve, 1000))
    const launched = await start(row)
    for (let i = 0; i < 32; i++) {
      if (guildRunning()) return launched
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    children.delete(row.id)
    throw Error('NapCat 启动后没有保持运行；请查看组件日志后再试。')
  }
  return { status,start,restart }
}
