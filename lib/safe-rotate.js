import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { routeKeys } from './routing.js';
import { isOwnerChannelSession, isGroupChannelSession } from './memory-access.js';
import { hasUnconfirmedInput } from './unconfirmed-input.js';
import { CoreError } from './validation.js';
import { NewSessionMigration } from './new-session-migration.js';

const fail=(code,message)=>{throw new CoreError(code,message);};
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

/** Revalidate the durable Dream run at the final commit boundary. */
function verifiedHandoff(core,request){
 const dream=core.ctx.get('memoryDreaming');
 const memory=dream?.memory,config=dream?.configFile?.value;
 if(!memory||!config?.enabled||!config.autoPromote||config.ownerIdentityId!==request.ownerIdentityId)fail('rotation-memory-invalid','Dream 配置或主人身份已变化');
 const run=memory.db.prepare("SELECT state,result FROM runs WHERE id=? AND scope=? AND kind='dream'").get(request.memoryRunId,memory.scope(request.cwd));
 let result;try{result=JSON.parse(run?.result??'null');}catch{}
 if(run?.state!=='completed'||result?.state!=='completed'||result.empty||result.draftOnly)fail('rotation-memory-incomplete','Dream 交接运行没有通过持久化验证');
 if(request.artifactHash){
  const artifact=result.artifacts?.find(row=>row.path==='DREAMS.md'&&row.hash===request.artifactHash);
  if(!artifact||!(/^[a-f0-9]{64}$/i).test(artifact.hash))fail('rotation-memory-incomplete','Dream 交接产物校验值不匹配');
  const root=fs.realpathSync(request.cwd),file=path.join(root,'DREAMS.md'),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1048576||createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==artifact.hash)fail('rotation-memory-changed','Dream 交接文件被修改');
 }else if(!(result.staged===0&&result.promoted===0&&result.rejected===0))fail('rotation-memory-incomplete','Dream 交接运行没有可核验的归档产物');
}

/** Atomic, identity-checked rebind of all verified owner-DM aliases sharing one native session. */
export async function rotateTrustedDM(core,request){
 return rotateVerified(core,request,'dm');
}

/** LCM rotation for a verified owner DM or a verified group/thread binding. */
export async function rotateTrustedSession(core,request){
 return rotateVerified(core,request,'any');
}

async function rotateVerified(core,{previous,next,ownerIdentityId,cwd,preset,expectedSeq,memoryRunId,artifactHash,signal},requestedKind){
 signal?.throwIfAborted();
 const proof={ownerIdentityId,cwd,memoryRunId,artifactHash};
 if(core.closed||!core.configFile.value.sharedDM)fail('rotation-unavailable','共享私聊渠道未启用');
 if(typeof ownerIdentityId!=='string'||!ownerIdentityId.trim())fail('rotation-owner-missing','未配置记忆主人身份');
 if(!/^session-[a-zA-Z0-9-]{6,120}$/.test(previous)||!/^session-[a-zA-Z0-9-]{6,120}$/.test(next)||previous===next)fail('rotation-invalid-session','轮转会话 ID 无效');
 const store=core.store;
 if(core.coordinator.tails.has(previous)||[...core.commandTasks.values()].length)fail('rotation-busy','渠道仍有待处理输入或命令');
 const agent=core.ctx.get?.('agents')?.get?.(previous);
 if(agent&&agent.status!=='idle')fail('rotation-busy','旧会话尚未空闲');
 // Native inbox.hasPending is a boolean; older adapters may expose a method.
 const inboxPending=agent?.inbox?.hasPending;
 if(typeof inboxPending==='function'?inboxPending.call(agent.inbox):inboxPending)fail('rotation-busy','旧会话有等待处理的输入');
 const snapshot=store.db.prepare('SELECT binding_key,revision,data FROM bindings WHERE session_id=? ORDER BY binding_key').all(previous);
 const kinds=snapshot.map(row=>{try{return JSON.parse(row.data).kind;}catch{return null;}});
 const allDm=kinds.length>0&&kinds.every(kind=>kind==='dm');
 const allGroup=kinds.length>0&&kinds.every(kind=>kind==='group'||kind==='thread');
 const mode=allDm?'dm':allGroup?'group':null;
 if(requestedKind==='dm'&&mode!=='dm'){
  if(!isOwnerChannelSession(store,previous,ownerIdentityId))fail('rotation-untrusted','旧会话未通过渠道主人身份核验');
  fail('rotation-binding-invalid','目标不是完整的私聊绑定');
 }
 if(!mode)fail('rotation-binding-invalid',requestedKind==='dm'?'目标不是完整的私聊绑定':'旧会话不是完整的私聊或已验证群聊/线程绑定');
 if(mode==='dm'){
  if(!isOwnerChannelSession(store,previous,ownerIdentityId))fail('rotation-untrusted','旧会话未通过渠道主人身份核验');
 }else if(!isGroupChannelSession(store,previous)){
  fail('rotation-untrusted','旧会话未通过群聊/线程来源核验，不能自动轮转');
 }
 verifiedHandoff(core,proof);
 const query=core.ctx.get('sessionQuery');
 if(!query)fail('rotation-unavailable','原生会话查询服务不可用');
 const validate=async(sessionId)=>{
  const observation=await query.observeSession(sessionId);
  try {
   const header=observation.header;
   const actualPreset=observation.projections?.values?.agentPreset??header.agentPreset??'';
   if(header.id!==sessionId||!header.cwd||header.parentSession||!same(fs.realpathSync(header.cwd),fs.realpathSync(cwd))||actualPreset!==(preset??''))fail('rotation-scope-mismatch','新旧会话工作区或预设不匹配');
   return observation.events.at(-1)?.seq??-1;
  } finally {observation[Symbol.dispose]?.();}
 };
 await validate(next);
 const observedSeq=await validate(previous);
 if(!Number.isSafeInteger(expectedSeq)||expectedSeq!==observedSeq)fail('rotation-source-changed','Dream 整理后的原生事件游标不匹配');
 const guard=()=>{
  const records=store.db.prepare('SELECT binding_key,revision,data FROM bindings WHERE session_id=? ORDER BY binding_key').all(previous);
  if(!records.length||records.some(row=>{try{const data=JSON.parse(row.data);return mode==='dm'?data.kind!=='dm':data.kind!=='group'&&data.kind!=='thread';}catch{return true;}}))
   fail('rotation-binding-invalid',mode==='dm'?'目标不是完整的私聊绑定':'目标不是完整的群聊/线程绑定');
  const parsed=records.map(row=>({...row,data:JSON.parse(row.data)}));
  if(new Set(parsed.map(row=>JSON.stringify(row.data.scope))).size!==1)fail('rotation-binding-invalid','绑定来自不同的共享会话范围');
  const routes=new Set(parsed.map(row=>routeKeys(row.data,row.data.scope,true).routeKey));
  if(routes.size!==1)fail('rotation-binding-invalid','绑定来自不同的共享会话范围');
  const scopeKey=[...routes][0],row=store.db.prepare('SELECT session_id FROM scope_sessions WHERE scope_key=?').get(scopeKey);
  if(row?.session_id!==previous)fail('rotation-binding-changed','共享会话的路由已改变');
  if(hasUnconfirmedInput(store,previous))fail('rotation-pending-input','存在未确认的渠道输入');

  if(mode==='dm'){
   if(!isOwnerChannelSession(store,previous,ownerIdentityId))fail('rotation-untrusted','轮转时主人身份已变化');
  }else if(!isGroupChannelSession(store,previous)){
   fail('rotation-untrusted','轮转时群聊/线程来源核验已变化');
  }
  return {records,scopeKey,scope:parsed[0].data.scope};
 };
 guard(); // Validate before the final native observation; commit rechecks transactionally.
 const latestSeq=await validate(previous);
 if(latestSeq!==expectedSeq)fail('rotation-source-changed','旧会话在整理后发生了新事件');
 const latestAgent=core.ctx.get?.('agents')?.get?.(previous);
 const latestPending=latestAgent?.inbox?.hasPending;
 if(core.coordinator.tails.has(previous)||(latestAgent&&latestAgent.status!=='idle')||(typeof latestPending==='function'?latestPending.call(latestAgent.inbox):latestPending))fail('rotation-busy','旧会话又开始处理新输入');
 signal?.throwIfAborted();
 let migration=null,taskOutcome=null,migrationTasks=[];
 let committed=false;
 try{
  if(mode==='group'||mode==='dm'){
   const beforeMigration=guard();
   migration=new NewSessionMigration(core);
   let tasks=null;
   try{tasks=await migration.tasks(previous);}
   catch{if(mode==='group')fail('rotation-schedule-unavailable','无法核对旧会话的定时任务，未切换会话');}
   if(tasks!==null){
    migrationTasks=tasks;
    const admission=migration.admission(previous,tasks);
    if(!admission.ok)fail(admission.code??'rotation-busy',admission.message??'旧会话尚不满足自动轮转条件');
    try{taskOutcome=await migration.migrateTasks(previous,next,beforeMigration.scope,tasks,'rotation:'+previous);}
    catch(error){
     if(error?.rollbackErrors?.length)core.ctx.get?.('pluginDiagnostics')?.record('dsh-channel-core','warn','rotation.rollback-failed',{state:'failed',count:error.rollbackErrors.length});
     fail(error?.code??'rotation-migration-failed',error?.message??'定时任务迁移失败，已保留原渠道绑定');
    }
    if(taskOutcome?.failed?.length)fail('rotation-migration-incomplete','有 '+taskOutcome.failed.length+' 个定时任务未能安全迁移，已保留原渠道绑定');
    const afterSeq=await validate(previous);
    if(afterSeq!==expectedSeq)fail('rotation-source-changed','迁移定时任务后旧会话又有新事件');
    const afterAgent=core.ctx.get?.('agents')?.get?.(previous);
    const afterPending=afterAgent?.inbox?.hasPending;
    if(core.coordinator.tails.has(previous)||(afterAgent&&afterAgent.status!=='idle')||(typeof afterPending==='function'?afterPending.call(afterAgent.inbox):afterPending))fail('rotation-busy','迁移定时任务后旧会话又开始处理新输入');
    guard();
   }
  }
  const rotated=store.tx(()=>{
   signal?.throwIfAborted();
   const {records,scopeKey}=guard();
   verifiedHandoff(core,proof);
   if(mode==='dm'){
    // Persist verified, immutable DM origin before removing the active binding.
    store.db.prepare('INSERT INTO archived_dm_sessions(session_id,record,created_at) VALUES(?,?,?)')
     .run(previous,JSON.stringify({ownerIdentityId,members:records.map(row=>JSON.parse(row.data))}),Date.now());
   }
   for(const row of records){
    const data=JSON.parse(row.data);
    // Keep the old Session able to reach the same route for secondary delivery.
    store.db.prepare('INSERT INTO route_history(session_id,binding_key,scope_json,retired_at) VALUES(?,?,?,?) ON CONFLICT(session_id,binding_key) DO UPDATE SET scope_json=excluded.scope_json,retired_at=excluded.retired_at')
     .run(previous,row.binding_key,JSON.stringify(data.scope),Date.now());
    const out=store.db.prepare('UPDATE bindings SET session_id=?,revision=revision+1 WHERE binding_key=? AND session_id=? AND revision=?').run(next,row.binding_key,previous,row.revision);
    if(out.changes!==1)fail('rotation-binding-changed','绑定在提交时发生变化');
   }
   const out=store.db.prepare('UPDATE scope_sessions SET session_id=? WHERE scope_key=? AND session_id=?').run(next,scopeKey,previous);
   if(out.changes!==1)fail('rotation-binding-changed','共享会话路由在提交时已改变');
   store.db.prepare('INSERT INTO audit(kind,detail,at) VALUES(?,?,?)').run('auto-rotation',JSON.stringify({previous,next,bindings:records.length,kind:mode,...(taskOutcome?{migrated:taskOutcome.migrated?.length??0}:{})}),Date.now());
   return {rotated:true,previous,next,bindings:records.length};
  });
  committed=true;
  if(mode==='group'){
   let archived;
   try{archived=await migration.archive(previous);}catch{archived={ok:false,code:'archive-failed'};}
   return {...rotated,migrated:taskOutcome?.migrated??[],skipped:taskOutcome?.skipped??[],archived};
  }
  return rotated;
 }catch(error){
  if(!committed&&migration&&taskOutcome&&((taskOutcome.migrated?.length??0)+(taskOutcome.absent?.length??0))>0){
   let rollbackErrors=[];
   try{rollbackErrors=await migration.rollbackTasks(previous,next,migrationTasks,taskOutcome);}
   catch(e){rollbackErrors=[{stage:'rollback',code:e?.code??'rollback-failed'}];}
   if(rollbackErrors.length)core.ctx.get?.('pluginDiagnostics')?.record('dsh-channel-core','warn','rotation.rollback-failed',{state:'failed',count:rollbackErrors.length});
   else core.ctx.get?.('pluginDiagnostics')?.record('dsh-channel-core','info','rotation.rolled-back',{state:'completed',count:(taskOutcome.migrated?.length??0)+(taskOutcome.absent?.length??0)});
  }
  throw error;
 }
}
