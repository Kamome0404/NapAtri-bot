import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createNativeRuntimeLink, MODEL_BOOT_PROTOCOL } from '../../bot/lib/portable-astrbot-runtime.mjs'
import { portableModelSettings } from '../../bot/lib/release-runtime.mjs'

const binding=Object.freeze({instance:'a'.repeat(32),token:'b'.repeat(64),port:46324})

class LocalSocket extends EventEmitter {
  readyState=1
  send(value,done){const frame=JSON.parse(value);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

test('a model request can finish across genuine platform-port activation on one IPC socket',{timeout:4500},async t=>{
  const socket=new LocalSocket(), hello=once(socket,'hello')
  const began=Promise.withResolvers(), respond=Promise.withResolvers(), sent=[]
  let platform=null,account='',owner='',connections=0
  const bridge=createNativeRuntimeLink({binding:()=>binding,modelBootProtocol:MODEL_BOOT_PROTOCOL,
    identity:()=>({nativeRuntime:{modelBootProtocol:MODEL_BOOT_PROTOCOL}}),
    describe:()=>({role:'fixture',account,owner,model:'configured'}),currentOneBot:()=>platform,
    socketFactory(){connections++;setImmediate(()=>socket.emit('open'));return socket},
    requestModel:async (body,signal)=>{assert.equal(signal.aborted,false);began.resolve({body,signal});return respond.promise}})
  t.after(()=>bridge.close())
  assert.deepEqual((await hello)[0],{kind:'hello',protocol:'napatri-runtime-v1',role:'fixture',model:'configured',account:'',owner:'',modelBootProtocol:MODEL_BOOT_PROTOCOL})
  const detach=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',
    commandReplyProtocol:'napatri-command-reply-v1',modelBootProtocol:MODEL_BOOT_PROTOCOL})
  assert.deepEqual((await detach)[0],{kind:'onebot_state',lease:null})
  assert.equal(bridge.ready(),true)
  assert.equal(bridge.nativeEvent(binding.instance,{}),null)
  socket.feed({kind:'model_request',id:'9'.repeat(32),body:{model:'configured',messages:[{role:'user',content:'fixture probe'}]}})
  const pending=await began.promise
  assert.equal(pending.body.model,'configured')
  account='12345';owner='12346';platform={}
  const state=once(socket,'onebot_state');bridge.setOneBot(platform)
  const [requested]=await state
  assert.deepEqual(requested.identity,{account,owner})
  assert.match(requested.lease,/^[a-f0-9]{32}$/u)
  socket.feed({kind:'onebot_ready',lease:requested.lease,ok:true})
  socket.on('model_chunk',row=>sent.push(Buffer.from(row.data,'base64').toString('utf8')))
  const end=once(socket,'model_end')
  respond.resolve(Response.json({id:'fixture completion'}))
  assert.equal((await end)[0].id,'9'.repeat(32))
  assert.equal(pending.signal.aborted,false)
  assert.equal(JSON.parse(sent.join('')).id,'fixture completion')
  assert.equal(connections,1)
})

test('boot model settings stay on the operator configuration and do not use an account',{timeout:500},()=>{
  const plan=portableModelSettings({baseUrl:'https://api.deepseek.com/chat/completions/',model:'deepseek-flash',temperature:0.7},
    {BOT_LLM_API_KEY:'  fixture-only  '})
  assert.deepEqual(plan,{baseUrl:'https://api.deepseek.com',model:'deepseek-flash',temperature:0.7,apiKey:'fixture-only',reasoningEffort:'low'})
  assert.equal(portableModelSettings({baseUrl:'http://127.0.0.1:12000/v1',model:'local-model'},{}).apiKey,'local')
})
