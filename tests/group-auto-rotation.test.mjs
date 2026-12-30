import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {CoreStore} from '../lib/store.js';
import {routeKeys} from '../lib/routing.js';
import {rotateTrustedSession,rotateTrustedDM} from '../lib/safe-rotate.js';

function harness({tasks=[],createFails=false,badArtifact=false,removeProvider=false,newHost=false,userEventDuringMigration=false,createFailsForTitle=null}={}){
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-group-rotation-'));
 const dreamText='confirmed group dream report';
 fs.writeFileSync(path.join(cwd,'DREAMS.md'),dreamText);
 const artifactHash=createHash('sha256').update(dreamText).digest('hex');
 const memoryRow={state:'completed',result:JSON.stringify({state:'completed',staged:0,promoted:0,rejected:0,artifacts:[{path:'DREAMS.md',hash:artifactHash}]})};
 const memoryDreaming={configFile:{value:{enabled:true,autoPromote:true,ownerIdentityId:'owner'}},memory:{scope(){return'scope-test';},db:{prepare(){return {get(){return memoryRow;}};}}}};
 const store=new CoreStore(':memory:');
 const previous='session-group-old-12345',next='session-group-new-12345';
 const scope={workspaceId:'default',presetId:'agent',identityId:'identity-group',memoryNamespace:'private',scheduleNamespace:'private'};
 const message={kind:'group',provider:'feishu',accountId:'bot-feishu',conversationId:'chat-group-one'};
 const key=routeKeys(message,scope,true);
 store.db.prepare('INSERT INTO scope_sessions VALUES(?,?)').run(key.routeKey,previous);
 store.putBinding(key.bindingKey,{...message,scope,sessionId:previous});
 if(removeProvider){
  const row=store.db.prepare('SELECT data FROM bindings WHERE binding_key=?').get(key.bindingKey);
  const data=JSON.parse(row.data);delete data.provider;
  store.db.prepare('UPDATE bindings SET data=? WHERE binding_key=?').run(JSON.stringify(data),key.bindingKey);
 }
  const live=[...tasks],createdTasks=[],deletedTasks=[],archived=[],notices=[];
  let observedSeq=28,userEventFired=false;
  const notifyIfNotActor=(sessionId,actorSessionId)=>{
   if(actorSessionId===sessionId)return;
   notices.push(sessionId);
   if(sessionId===previous)observedSeq+=1;
  };
  const schedule=newHost?{
   async catalog(){return live.map(row=>({...row}));},
   async create(request,actorSessionId){
    if(createFails||(createFailsForTitle&&request.title===createFailsForTitle))throw Object.assign(new Error('create-failed'),{code:'create-failed'});
    const row={id:'schedule-new-'+(createdTasks.length+1),sessionId:request.target.sessionId,status:'active',title:request.title,kind:request.timing.kind,expression:request.timing.cron?.expression,timeZone:request.timing.cron?.time_zone,scheduledAt:new Date(Date.now()+3600000).toISOString()};
    live.push(row);createdTasks.push(row);notifyIfNotActor(row.sessionId,actorSessionId);return row;
   },
   async edit(request,actorSessionId){
    if(request.action!=='delete')throw new Error('unexpected edit');
    const index=live.findIndex(row=>row.id===request.id);
    if(index<0)return {id:request.id,code:'schedule_not_found'};
    const [removed]=live.splice(index,1);deletedTasks.push({sessionId:removed.sessionId,id:removed.id});
    notifyIfNotActor(removed.sessionId,actorSessionId);
    if(userEventDuringMigration&&!userEventFired&&removed.sessionId===previous){userEventFired=true;observedSeq+=1;}
    return {id:request.id,deleted:true};
   },
  }:{
   async catalog(){return live.map(row=>({...row}));},
  async create(sessionId,input){
   if(createFails)throw Object.assign(new Error('create-failed'),{code:'create-failed'});
   const row={id:'schedule-new-'+(createdTasks.length+1),sessionId,status:'active',title:input.title,kind:'cron',expression:input.cron?.expression,timeZone:input.cron?.time_zone,scheduledAt:new Date(Date.now()+3600000).toISOString()};
   live.push(row);createdTasks.push(row);return row;
  },
  async delete({sessionId,id}){
   const index=live.findIndex(row=>row.id===id&&row.sessionId===sessionId);
   if(index>=0)live.splice(index,1);
   deletedTasks.push({sessionId,id});return {id,deleted:true};
  },
 };
  const query={async observeSession(id){return{header:{id,cwd,agentPreset:'agent'},projections:{values:{agentPreset:'agent'}},events:[{seq:observedSeq}],[Symbol.dispose](){}};}};
 const core={closed:false,store,configFile:{value:{sharedDM:true}},coordinator:{tails:new Map()},commandTasks:new Map(),
  ctx:{get(name){
   if(name==='agents')return{get(){return{status:'idle',inbox:{hasPending:false}};}};
   if(name==='sessionQuery')return query;
   if(name==='memoryDreaming')return memoryDreaming;
   if(name==='schedule')return schedule;
   if(name==='workspaceRegistry')return{async archiveSession(id){archived.push(id);}};
   return undefined;
  }},
 };
  return{cwd,store,core,scope,key,previous,next,artifactHash,memoryRunId:'memory-run-1234',live,createdTasks,deletedTasks,archived,notices,
  close(){store.close();fs.rmSync(cwd,{recursive:true,force:true});}};
}

test('verified group rotation migrates active tasks then switches binding and archives old session',async()=>{
 const h=harness({tasks:[
  {id:'schedule-old-active',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'群日报',prompt:'p',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()},
  {id:'schedule-old-inactive',sessionId:'session-group-old-12345',status:'inactive',kind:'cron',title:'旧一次性通知',prompt:'old',scheduledAt:new Date(Date.now()-3600000).toISOString()},
 ]});
 try{
  const result=await rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash});
  assert.equal(result.rotated,true);assert.equal(result.migrated.length,1);assert.equal(result.skipped.length,1);assert.equal(result.archived.ok,true);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.next);
  assert.equal(h.store.db.prepare('SELECT session_id FROM scope_sessions WHERE scope_key=?').get(h.key.routeKey).session_id,h.next);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM archived_dm_sessions').get().n,0);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='auto-rotation'").get().n,1);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM route_history WHERE session_id=?').get(h.previous).n,1);
  assert.equal(h.createdTasks[0].sessionId,h.next);
  assert.equal(h.live.some(row=>row.sessionId===h.previous&&row.id==='schedule-old-active'),false);
  assert.deepEqual(h.archived,[h.previous]);
 }finally{h.close();}
});

test('group rotation is denied when durable group provenance is invalid',async()=>{
 const h=harness({removeProvider:true});
 try{
  await assert.rejects(rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash}),/群聊\/线程来源核验/);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
  assert.equal(h.createdTasks.length,0);assert.equal(h.archived.length,0);
 }finally{h.close();}
});

test('failed scheduled-task migration keeps the old group binding and does not archive',async()=>{
 const h=harness({createFails:true,tasks:[{id:'schedule-old-active',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'群日报',prompt:'p',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()}]});
 try{
  await assert.rejects(rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash}),/定时任务未能安全迁移/);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
  assert.equal(h.live.some(row=>row.sessionId===h.previous&&row.id==='schedule-old-active'),true);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='auto-rotation'").get().n,0);
  assert.equal(h.archived.length,0);
 }finally{h.close();}
});

test('invalid Dream handoff stops group rotation before task migration or rebind',async()=>{
 const h=harness({badArtifact:true,tasks:[{id:'schedule-old-active',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'群日报',prompt:'p',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()}]});
 try{
  await assert.rejects(rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:'0'.repeat(64)}),/校验值不匹配/);
  assert.equal(h.createdTasks.length,0);assert.equal(h.deletedTasks.length,0);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
 }finally{h.close();}
});

test('legacy rotateTrustedDM entry still rejects group bindings',async()=>{
 const h=harness();
 try{
  await assert.rejects(rotateTrustedDM(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash}),/渠道主人身份核验/);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
  }finally{h.close();}
});

test('group rotation suppresses scheduler change notices for migrated tasks so the source cursor stays valid',async()=>{
 const h=harness({newHost:true,tasks:[
  {id:'schedule-old-active',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'群日报',prompt:'p',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()},
 ]});
 try{
  const result=await rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash});
  assert.equal(result.rotated,true);assert.equal(result.migrated.length,1);
  assert.deepEqual(h.notices,[]);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.next);
  }finally{h.close();}
});

test('group rotation rolls migrated tasks back to the old session when the source changes during migration',async()=>{
 const h=harness({newHost:true,userEventDuringMigration:true,tasks:[
  {id:'schedule-old-active',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'群日报',prompt:'p',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()},
 ]});
 try{
  await assert.rejects(rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash}),/迁移定时任务后旧会话又有新事件/);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE kind='auto-rotation'").get().n,0);
  assert.equal(h.archived.length,0);
  assert.deepEqual(h.live.map(row=>[row.sessionId,row.title]),[[h.previous,'群日报']]);
  assert.equal(h.live[0].id,'schedule-new-2');
 }finally{h.close();}
});

test('partial task migration failure rolls already-migrated tasks back to the old session',async()=>{
 const h=harness({newHost:true,createFailsForTitle:'失败任务',tasks:[
  {id:'schedule-ok',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'成功任务',prompt:'p1',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()},
  {id:'schedule-bad',sessionId:'session-group-old-12345',status:'active',kind:'cron',title:'失败任务',prompt:'p2',expression:'0 9 * * 1-5',timeZone:'Asia/Shanghai',scheduledAt:new Date(Date.now()+3600000).toISOString()},
 ]});
 try{
  await assert.rejects(rotateTrustedSession(h.core,{previous:h.previous,next:h.next,ownerIdentityId:'owner',cwd:h.cwd,preset:'agent',expectedSeq:28,memoryRunId:h.memoryRunId,artifactHash:h.artifactHash}),/定时任务未能安全迁移/);
  assert.equal(h.store.db.prepare('SELECT session_id FROM bindings WHERE binding_key=?').get(h.key.bindingKey).session_id,h.previous);
  assert.deepEqual(h.live.map(row=>row.sessionId), [h.previous,h.previous]);
  assert.deepEqual(h.live.map(row=>row.title).sort(), ['失败任务','成功任务'].sort());
  assert.equal(h.live.some(row=>row.sessionId===h.next),false);
  assert.equal(h.archived.length,0);
 }finally{h.close();}
});
