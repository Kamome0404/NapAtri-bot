// OneBot v11 group administration uses the command's existing platform lease.
// Its acknowledgements are not message receipts and never advance chat state.
export const COMMAND_MANAGEMENT_PROTOCOL='napatri-onebot-group-management-v1'
const ID=/^[1-9][0-9]{4,19}$/u
const MID=/^-?[1-9][0-9]{0,19}$/u
const id=(value,re=ID)=>(typeof value==='string'||Number.isSafeInteger(value))&&re.test(String(value))?String(value):''
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value)
const specs=Object.freeze({
  set_group_kick:{member:true,option:'reject_add_request',fallback:false,valid:x=>typeof x==='boolean'},
  set_group_ban:{member:true,option:'duration',fallback:1800,valid:x=>Number.isSafeInteger(x)&&x>=0},
  set_group_whole_ban:{member:false,option:'enable',fallback:true,valid:x=>typeof x==='boolean'},
})
export const commandManagementAction=action=>typeof action==='string'&&Object.hasOwn(specs,action)
const plans=new WeakSet()

export function planNativeGroupManagement(action,input,source,canCrossGroup){
  if(!commandManagementAction(action)||!object(input)||!object(source)||!['private','group'].includes(source.message_type)||
     !id(source.message_id,MID))return null
  const group=id(input.group_id),account=id(source.self_id),actor=id(source.user_id),spec=specs[action],target=spec.member?id(input.user_id):''
  if(!group||!account||!actor||actor===account||(spec.member&&(!target||target===account))||
     Object.keys(input).some(key=>key!=='group_id'&&key!==spec.option&&!(spec.member&&key==='user_id')))return null
  if(source.message_type==='group'?id(source.group_id)!==group:canCrossGroup?.(group)!==true)return null
  const value=Object.hasOwn(input,spec.option)?input[spec.option]:spec.fallback
  if(!spec.valid(value))return null
  const plan=Object.freeze({action,account,actor,group,target,
    params:Object.freeze({group_id:group,...(spec.member?{user_id:target}:{}),[spec.option]:value})})
  plans.add(plan)
  return plan
}

const roles=new Map([['member',1],['admin',2],['owner',3]])
function rank(reply,group,user){
  if(reply?.status!=='ok'||reply.retcode!==0||!object(reply.data)||id(reply.data.group_id)!==group||id(reply.data.user_id)!==user)return 0
  return roles.get(reply.data.role)||0
}

export function groupManagementReceipt(action,frame){
  if(!commandManagementAction(action)||!object(frame))return {state:'unconfirmed'}
  if(frame.status==='failed'&&Number.isSafeInteger(frame.retcode)&&frame.retcode!==0)return {state:'rejected',retcode:frame.retcode}
  if(frame.status!=='ok'||frame.retcode!==0||(frame.data!=null&&(!object(frame.data)||Object.keys(frame.data).length)))return {state:'unconfirmed'}
  return {state:'confirmed',data:{action,retcode:0,result:frame.data??null}}
}

export function acceptedGroupManagement(action,data){
  return commandManagementAction(action)&&object(data)&&Object.keys(data).length===3&&data.action===action&&data.retcode===0&&
    (data.result===null||object(data.result)&&Object.keys(data.result).length===0)
}

export async function executeGroupManagement(plan,{current,memberInfo,transmit,onAttempt}){
  const allowed=()=>plans.has(plan)&&current()===true
  if(!allowed())return {state:'denied'}
  let ranks
  try{
    const users=[...new Set([plan.actor,plan.account,plan.target].filter(Boolean))]
    const pairs=await Promise.all(users.map(async user=>[user,rank(await memberInfo(plan.group,user),plan.group,user)]))
    if(!allowed())return {state:'denied'}
    ranks=new Map(pairs)
  }catch{return {state:'denied'}}
  const actorRank=ranks.get(plan.actor),botRank=ranks.get(plan.account),targetRank=ranks.get(plan.target)
  if(actorRank<2||botRank<2||(plan.target&&(!targetRank||targetRank>=actorRank||targetRank>=botRank))||!allowed())return {state:'denied'}
  onAttempt()
  try{
    const frame=await transmit(plan.action,plan.params)
    return allowed()?groupManagementReceipt(plan.action,frame):{state:'unconfirmed'}
  }catch{return {state:'unconfirmed'}}
}
