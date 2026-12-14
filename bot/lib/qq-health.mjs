// Read-only guard. Only paths supplied by the signed-client lookup are used.
// Values come from a Tencent-signed 9.9.38.55173 x64 installer, not a live install.
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
const known={
  '9.9.38-55173': {
    'QQ.exe':'a4660ce4310c45016a3abfd170a6106cd9dbe0e1659a39f1c051152b305d0671',
    'package.json':'fe1c8d76d5f2ce323cc537a29a00218b403f482347ea92b85c3740a01363eb01',
    'application.json':'3fbb6f5ebdb63383349b57ebea41f1ff19b1a49bce7631e39f61aa6c92860e2d',
    'application.asar':'76caeae06d8a55d243351ac7a394a8d49648bf1ffc333dab7c73f587e6bdec05',
    'major.node':'f56f188ce2aca1768253381b59564114b2fb4893e6afb0ff0e76568f191e202d',
    'wrapper.node':'6f6e0dbde60ed2d1e11fe3bed9520e197b8ce074b8c8087d2fd3deb45f85e47a'
  }
}
function regular(file,limit){
  const st=lstatSync(file)
  if(!st.isFile()||st.isSymbolicLink()||st.size>limit||realpathSync.native(file).toLowerCase()!==resolve(file).toLowerCase())throw Error('file')
}
export async function inspectQQ({exe,version}){
  if(!/^\d+\.\d+\.\d+-\d+$/.test(version))throw Error('version')
  const dir=join(dirname(exe),'versions',version,'resources','app')
  const status=(state,summary,detail)=>({version,state,summary,detail})
  const damaged=status('changed','桌面 QQ 的文件与原版不一致','已暂停代开 QQ。请先退出接入工具，再用腾讯官方安装包修复。不会覆盖文件或关闭你的 QQ。')
  try{
    const manifest=join(dir,'package.json'); regular(manifest,65536)
    const original=readFileSync(manifest)
    const data=JSON.parse(original.toString('utf8').replace(/^\uFEFF/,''))
    if(data.version!==version || data.name!=='qq-chat' || data.main!=='./application.asar/app_launcher/index.js')return damaged
    if(!Object.hasOwn(known,version))return status('unknown','此版本尚未收录','已验证腾讯签名，但没有同版本文件摘要。请从桌面打开 QQ，仍可连接独立协议端。')
    for(const [file,digest] of Object.entries(known[version])){
      const path=file==='QQ.exe'?exe:join(dir,file)
      regular(path,512*1024*1024)
      const hash=createHash('sha256')
      for await(const bytes of createReadStream(path))hash.update(bytes)
      if(hash.digest('hex')!==digest)return damaged
    }
    if(!readFileSync(manifest).equals(original))return damaged
    return status('verified','桌面 QQ · 入口正常','腾讯签名有效，6 项文件与同版官方安装包一致。检查不会读取聊天记录或改动 QQ。')
  }catch{return status('unreadable','未能核对桌面 QQ 文件','文件缺失、更新中或暂时无法读取。请稍后复查，暂不代开 QQ。')}
}
let pending
export function desktopReport(lookup){
  if(!pending)pending=lookup().then(inspectQQ).catch(()=>({state:'unavailable',summary:'未确认桌面 QQ',detail:'没有找到签名有效的腾讯桌面 QQ。官方机器人和独立 OneBot 连接仍可使用。'})).finally(()=>{pending=null})
  return pending
}
