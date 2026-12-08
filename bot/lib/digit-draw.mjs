import {spawn} from 'node:child_process'
import {readFile, mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'

/** 明确当前要画数字时才动作；没有目标或将来/教学语境不猜。 */
export function digitDrawIntent(text) {
  const t=String(text||'').replace(/\s+/g,' ')
  if(/以后|将来|下次|假如|如果|教我|怎么画|画过|画风|难不难|不要画|别画|不(?:用|要)画/.test(t)) return null
  const m=t.match(/(?:画|绘制|画出)\s*(?:数字|数(?:字)?\s*)?\s*([0-9]{1,12})(?![0-9])/i)
  return m ? m[1] : null
}

/** 固定脚本画数字；不执行任意模型代码；图片验证后才调用发送器。 */
export async function runDigitDraw({digits,root,python,script,sendImage,sendText}) {
  if(!/^[0-9]{1,12}$/.test(String(digits))) return {status:'invalid'}
  let path
  try {
    const dir=join(root,'创作');await mkdir(dir,{recursive:true});path=join(dir,`数字-${digits}-${randomUUID()}.png`)
    const proc=await new Promise(resolve=>{let done=false;const c=spawn(python,['-E','-s','-B','-X','utf8',script,digits,path],{windowsHide:true,stdio:['ignore','ignore','pipe']});let err='';c.stderr.setEncoding('utf8');c.stderr.on('data',d=>{if(err.length<2000)err+=d});const timer=setTimeout(()=>{c.kill();finish({ok:false})},15000);function finish(r){if(done)return;done=true;clearTimeout(timer);resolve(r)}c.on('error',()=>finish({ok:false}));c.on('close',code=>finish({ok:code===0}))})
    if(!proc.ok) {await sendText('这次画图程序没有运行成功，我还没画好。');return {status:'render_failed'}}
    const png=await readFile(path);if(png.length<100||!png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {await sendText('图片没有通过检查，我还不能说画好了。');return {status:'invalid_image'}}
    let sent=false;try{sent=await sendImage(path)}catch{}
    if(!sent){await sendText('图生成了，但发送结果没有确认，我先不重复发。');return {status:'send_unknown',path}}
    return {status:'accepted',path}
  } catch {try{await sendText('这次画图没有完成，我先不重复操作。')}catch{};return {status:'failed',path}}
}
