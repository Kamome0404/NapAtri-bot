import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter, once } from 'node:events'
import { createNativeRuntimeLink } from '../../bot/lib/portable-astrbot-runtime.mjs'
import { observedReadWitness, planScopedRead, projectScopedRead } from '../../bot/lib/portable-astrbot-reads.mjs'
import { COMMAND_FILE_PROTOCOL, GROUP_FILES_PROTOCOL, confirmedNativeFileUpload, planNativeFileUpload } from '../../bot/lib/portable-astrbot-send.mjs'
import * as port from '../../bot/lib/portable-astrbot-send.mjs'

const source={post_type:'message',message_type:'group',self_id:'13001',user_id:'13002',group_id:'13003',message_id:'32003'}
const folder='/case-like_opaque-id=a'
const input={group_id:source.group_id,file:'base64://'+Buffer.from('existing owned bytes').toString('base64'),name:'report.txt'}
const caller=observedReadWitness(source,true)
const allowed={groupAllowed:group=>group===source.group_id,peerAllowed:()=>false,recordAllowed:()=>false}

test('the original group file directory uses the normal read policy and only metadata',()=>{
  const root=planScopedRead('get_group_root_files',{group_id:source.group_id},caller,[])
  assert.ok(root);assert.deepEqual(root.params,{group_id:13003})
  const files=[{group_id:13003,file_id:'file_1',file_name:'report.txt',busid:102,file_size:500,url:'https://example.invalid/private',local_path:'Z:\\outside.txt'}]
  const folders=[{group_id:13003,folder_id:folder,folder_name:'项目',total_file_count:1,serverPath:'not metadata'}]
  assert.deepEqual(projectScopedRead(root,{files,folders},allowed),{
    files:[{group_id:13003,file_id:'file_1',file_name:'report.txt',busid:102,file_size:500}],
    folders:[{group_id:13003,folder_id:folder,folder_name:'项目',total_file_count:1}]})
  assert.equal(projectScopedRead(root,{files,folders:[{...folders[0],group_id:13004}]},allowed),null)
  assert.equal(projectScopedRead(root,{files,folders},{...allowed,groupAllowed:()=>false}),null)
  const inner=planScopedRead('get_group_files_by_folder',{group_id:13003,folder_id:folder},caller,[])
  assert.deepEqual(inner.params,{group_id:13003,folder_id:folder})
  assert.equal(projectScopedRead(inner,{folder_id:'/another',files,folders:[]},allowed),null)
  assert.deepEqual(projectScopedRead(inner,{folder_id:folder,files:[],folders:[]},allowed),{folder_id:folder,files:[],folders:[]})
  assert.deepEqual(planScopedRead('get_group_files_by_folder',{group_id:13003,folder_id:'/'},caller,[]).params,{group_id:13003,folder_id:'/'})
  for(const value of ['C:/etc','//server/share','/../path','https://example.invalid','']){
    assert.equal(planScopedRead('get_group_files_by_folder',{group_id:13003,folder_id:value},caller,[]),null)
  }
  const stats=planScopedRead('get_group_file_system_info',{group_id:13003},caller,[])
  assert.deepEqual(projectScopedRead(stats,{file_count:1,total_space:'1000000',used_space:500,unrelated:'ignore'},allowed),
    {file_count:1,total_space:'1000000',used_space:500})
})

test('a destination folder is carried only by the negotiated original group upload',()=>{
  assert.equal(planNativeFileUpload('upload_group_file',{...input,folder},source),null)
  const plan=planNativeFileUpload('upload_group_file',{...input,folder},source,{fileFolders:true})
  assert.deepEqual(plan,{...input,message_type:'group',upload_file:true,folder})
  assert.equal(planNativeFileUpload('upload_group_file',{...input,folder_id:folder},source,{fileFolders:true})?.folder_id,folder)
  assert.equal(planNativeFileUpload('upload_group_file',{...input,folder,folder_id:'new_opaque'},source,{fileFolders:true}),null)
  assert.equal(planNativeFileUpload('upload_group_file',{...input,group_id:13004,folder},source,{fileFolders:true}),null)
  const backup={...input,folder:'/',folder_id:''}
  assert.deepEqual(planNativeFileUpload('upload_group_file',backup,source,{fileFolders:true}),{...input,message_type:'group',upload_file:true})
  const old={status:'ok',retcode:0,data:{file_id:'actual_file_handle'}}
  assert.deepEqual(confirmedNativeFileUpload(old,plan),{file_id:'actual_file_handle'})
  assert.deepEqual(confirmedNativeFileUpload({...old,data:{...old.data,folder_id:folder,group_id:13003}},plan),{file_id:'actual_file_handle'})
  assert.equal(confirmedNativeFileUpload({...old,data:{...old.data,folder_id:'/'}},plan),null)
  assert.equal(confirmedNativeFileUpload({...old,data:{...old.data,group_id:13004}},plan),null)
  assert.equal(confirmedNativeFileUpload({...old,data:{message_id:'32004',folder_id:folder}},plan),null)
  for(const reference of ['C:/outside.txt','/local/file.txt','https://example.invalid/file']){
    assert.equal(planNativeFileUpload('upload_group_file',{...input,file:reference,folder},source,{fileFolders:true}),null)
  }
})

test('a group folder creation has its own receipt and the exact original parent',()=>{
  const request={group_id:source.group_id,name:'小结',parent_id:folder}
  const plan=port.planGroupFolderCreation?.(request,source)??null
  assert.ok(plan)
  assert.deepEqual(plan,{...request,message_type:'group'})
  for(const params of [{...request,group_id:'13004'},{...request,name:'../../outside'},
    {...request,parent_id:'/../path'},{...request,parent_id:'https://example.invalid/folder'},
    {...request,recursive:true},{...request,name:'  '}])assert.equal(port.planGroupFolderCreation(params,source),null)
  assert.equal(port.planGroupFolderCreation(request,{...source,message_type:'private'}),null)
  const confirmation={status:'ok',retcode:0,data:{folder_id:'/fresh_child_01',name:'小结',parent_id:folder,group_id:13003}}
  assert.deepEqual(port.groupFolderCreationReceipt(confirmation,plan),{state:'confirmed',data:{folder_id:'/fresh_child_01'}})
  for(const data of [{file_id:'/fresh_child_01'},{message_id:'32003'},{id:'32003'},{folder_id:folder},
    {...confirmation.data,parent_id:'/'},{...confirmation.data,group_id:13004},{...confirmation.data,folderId:'/different'},
    {...confirmation.data,name:'另一个目录'}])assert.deepEqual(port.groupFolderCreationReceipt({...confirmation,data},plan),{state:'unconfirmed'})
  assert.deepEqual(port.groupFolderCreationReceipt({status:'async',retcode:1,data:confirmation.data},plan),{state:'unconfirmed'})
  assert.deepEqual(port.groupFolderCreationReceipt({status:'failed',retcode:100,data:null},plan),{state:'rejected',retcode:100})
})

class Socket extends EventEmitter {
  readyState=1
  send(raw,done){const frame=JSON.parse(raw);done();this.emit(frame.kind,frame)}
  close(){this.readyState=3;this.emit('close')}
  terminate(){this.close()}
  feed(frame){this.emit('message',JSON.stringify(frame),false)}
}

for(const tier of [0,1,2])test('optional group file and directory negotiation: '+tier,{timeout:4000},async t=>{
  const peerSupports=tier>0, peerCreates=tier>1
  const socket=new Socket(), qq={}, greeting=once(socket,'hello'), delivered=[], queries=[]
  const binding={instance:'a'.repeat(32),token:'b'.repeat(64),port:42503}
  const link=createNativeRuntimeLink({binding:()=>binding,identity:()=>({nativeRuntime:{protocol:'napatri-runtime-v1'}}),
    describe:()=>({role:'fixture',account:source.self_id,model:'configured'}),currentOneBot:()=>qq,
    commandFileProtocol:COMMAND_FILE_PROTOCOL,groupFilesProtocol:GROUP_FILES_PROTOCOL,groupFolderCreateProtocol:port.GROUP_FOLDER_CREATE_PROTOCOL,
    requestModel:()=>assert.fail('no model'),
    async readOneBot(action,transport,{plan,caller,current}){
      assert.equal(transport,qq);assert.equal(current(),true);assert.equal(caller.actor,source.user_id)
      queries.push(plan.params);return projectScopedRead(plan,{folder_id:folder,files:[],folders:[]},allowed)
    },socketFactory(){setImmediate(()=>socket.emit('open'));return socket}})
  t.after(()=>link.close());link.setOneBot(qq)
  const [hello]=await greeting;assert.equal(hello.groupFilesProtocol,GROUP_FILES_PROTOCOL)
  assert.equal(hello.groupFolderCreateProtocol,port.GROUP_FOLDER_CREATE_PROTOCOL)
  const announced=once(socket,'onebot_state')
  socket.feed({kind:'ready',protocol:'napatri-runtime-v1',oneBotProtocol:'napatri-onebot-v1',ingressProtocol:'napatri-native-ingress-v1',
    scopedReadProtocol:'napatri-onebot-reads-v1',commandReplyProtocol:'napatri-command-reply-v1',commandFileProtocol:COMMAND_FILE_PROTOCOL,
    ...(peerSupports?{groupFilesProtocol:GROUP_FILES_PROTOCOL}:{}),
    ...(peerCreates?{groupFolderCreateProtocol:port.GROUP_FOLDER_CREATE_PROTOCOL}:{})})
  const [{lease}]=await announced;socket.feed({kind:'onebot_ready',lease,ok:true})
  const packet={...source,sender:{user_id:source.user_id},message:[{type:'text',data:{text:'/fixture'}}]}
  const observed=once(socket,'onebot_ingress');assert.equal(link.offerIngress(packet,qq),true)
  const [item]=await observed;socket.feed({kind:'onebot_ingress_ack',id:item.id,lease,accepted:true})
  const result=once(socket,'onebot_result')
  socket.feed({kind:'onebot_read',id:'7'.repeat(32),lease,action:'get_group_files_by_folder',scope:item.readScope,
    params:{group_id:source.group_id,folder_id:folder}})
  const [reply]=await result
  assert.equal(reply.result.ok,peerSupports)
  assert.equal(queries.length,peerSupports?1:0)
  const permit=link.openCommandReply({instance:binding.instance,packet,deliver:async(payload,current,action)=>{
    assert.equal(current(),true);assert.equal(action,'upload_group_file');delivered.push(payload)
    return peerSupports&&payload.folder?{state:'unconfirmed'}:{state:'confirmed',data:{file_id:'actual_file_01'}}
  },current:()=>true})
  assert.ok(permit)
  function submit(id,sequence,params){
    const done=once(socket,'onebot_command_result')
    socket.feed({kind:'onebot_command_send',id:id.repeat(32),lease,action:'upload_group_file',ticket:permit.ticket,sequence,params})
    return done.then(([frame])=>frame.result.state)
  }
  assert.equal(await submit('8',1,{...input,folder}),peerSupports?'unconfirmed':'denied')
  assert.equal(await submit('9',2,input),peerSupports?'denied':'confirmed')
  assert.equal(delivered.length,1)
  assert.equal(delivered[0].folder,peerSupports?folder:undefined)
  permit.close()
  const newPacket={...packet,message_id:'32004'}, creates=[]
  const directory=link.openCommandReply({instance:binding.instance,packet:newPacket,current:()=>true,deliver:async(payload,current,action)=>{
    assert.equal(current(),true);assert.equal(action,'create_group_file_folder');creates.push(payload)
    return creates.length===1?{state:'rejected',retcode:105}: {state:'confirmed',data:{folder_id:'/actual_directory'}}
  }})
  assert.ok(directory)
  function create(sequence,params){
    const done=once(socket,'onebot_command_result')
    socket.feed({kind:'onebot_command_send',id:String(sequence).repeat(32),lease,action:'create_group_file_folder',ticket:directory.ticket,sequence,params})
    return done.then(([frame])=>frame.result)
  }
  const target={group_id:source.group_id,parent_id:folder,name:'手帐'}
  assert.deepEqual(await create(1,{...target,group_id:'13004'}),{state:'denied'})
  assert.equal(directory.attempted(),false)
  assert.deepEqual(await create(2,target),peerCreates?{state:'rejected',retcode:105}:{state:'denied'})
  assert.deepEqual(await create(3,target),peerCreates?{state:'confirmed',data:{folder_id:'/actual_directory'}}:{state:'denied'})
  assert.deepEqual(await create(4,{...target,name:'另一个目录'}),peerCreates?{state:'unconfirmed'}:{state:'denied'})
  assert.deepEqual(await create(5,target),{state:'denied'})
  assert.equal(creates.length,peerCreates?3:0)
  directory.close()
})
