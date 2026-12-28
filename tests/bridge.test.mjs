import test from 'node:test';
import assert from 'node:assert/strict';
import { CoreStore } from '../lib/store.js';
import { ChannelBridge } from '../lib/bridge.js';
import { DeliveryStore } from '../lib/delivery-store.js';
import { ChannelRuntime,allowed,channelScope } from '../lib/channel-runtime.js';

function fixture(){
  const store=new CoreStore(':memory:'),events=new Map();
  const ctx={on(name,fn){events.set(name,fn);return ()=>events.delete(name);}};
  const bridge=new ChannelBridge(ctx,{store}),session={id:'test-session'},agent={session};
  const origin={provider:'feishu',accountId:'test',conversationId:'chat-a',userId:'user-a',kind:'dm',messageId:'input-a'};
  store.setOwner('feishu','test','user-a');
  store.claim({key:'input-a',requestId:'input-a',sessionId:session.id,origin,payload:'a'});
  bridge.claimed(session,'input-a',1);
  const sent=[],questions=[],progress=[];
  const unregister=bridge.register('feishu','test',{throttleMs:1,progress:async(from,body)=>progress.push({from,body}),send:async(from,body)=>{sent.push({from,body});return {messageId:'output-a'};},question:async(from,body,actions)=>{questions.push({from,body,actions});return {messageId:'question-a'};}});
  return {store,bridge,ctx,events,session,agent,origin,sent,questions,progress,unregister,async close(){await bridge.close();store.close();}};
}
const flushProgress=async f=>{await new Promise(done=>setTimeout(done,12));await f.bridge.idle();};

test('native tool events publish running and settled snapshots without tool arguments',async()=>{
 const f=fixture();try{
  let finish;const execution=f.events.get('tools/execute')({agent:f.agent,callId:'read-1',name:'read_file',arguments:{secret:'PRIVATE-ARGUMENT'}},()=>new Promise(resolve=>finish=resolve));
  await flushProgress(f);const running=f.progress.at(-1).body;
  assert.equal(running.status,'tool-running');assert.deepEqual(running.activity.tools,[{name:'read_file',status:'running',detail:''}]);
  finish({isError:false,content:[]});await execution;await flushProgress(f);
  assert.equal(f.progress.at(-1).body.activity.tools[0].status,'completed');assert.equal(running.activity.tools[0].status,'running');
  assert(!JSON.stringify(f.progress).includes('PRIVATE-ARGUMENT'));
 }finally{await f.close();}
});

test('progress history is bounded, reports failures and ignores completion after native Stop',async()=>{
 const f=fixture();try{
  const execute=f.events.get('tools/execute');
  for(let i=0;i<25;i++)await execute({agent:f.agent,callId:String(i),name:'tool-'+i},async()=>({isError:i===24,content:[]}));
  await flushProgress(f);const history=f.progress.at(-1).body.activity.tools;
  assert.equal(history.length,20);assert.equal(history[0].name,'tool-5');assert.equal(history.at(-1).status,'failed');
  await assert.rejects(execute({agent:f.agent,callId:'throws',name:'exec'},async()=>{throw new Error('PRIVATE-FAILURE');}));
  await flushProgress(f);assert.equal(f.progress.at(-1).body.activity.tools.at(-1).status,'failed');assert(!JSON.stringify(f.progress).includes('PRIVATE-FAILURE'));
  let finish;const pending=execute({agent:f.agent,callId:'late',name:'exec'},()=>new Promise(resolve=>finish=resolve));
  await flushProgress(f);const count=f.progress.length;
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'aborted'}}});await f.bridge.idle();
  finish({isError:false,content:[]});await pending;await flushProgress(f);
  assert.equal(f.progress.length,count);assert.equal(f.sent.length,1);assert.equal(f.sent[0].body.status,'cancelled');
 }finally{await f.close();}
});

test('progress commentary stays public while reasoning is kept as a separate narration tail',async()=>{
 const f=fixture();try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'PRIVATE-REASONING'},{type:'text',text:'我来检查文件。'},{type:'tool-call',name:'read_file'}]}}});
  await flushProgress(f);assert.equal(f.progress.at(-1).body.activity.commentary,'我来检查文件。');
  assert.equal(f.progress.at(-1).body.activity.narration,'PRIVATE-REASONING');
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'draft',revision:1});
  for(const [index,chunk] of [{type:'block-start',index:0,blockType:'reasoning'},{type:'reasoning-delta',index:0,text:'PRIVATE-STREAM'},{type:'block-start',index:1,blockType:'text'},{type:'text-delta',index:1,text:'尚未提交的正文'}].entries())f.bridge.stream(f.session,{type:'chunk',attemptId:'draft',revision:1,index,chunk});
  await flushProgress(f);assert.equal(f.progress.at(-1).body.activity.commentary,'我来检查文件。');
  assert.equal(f.progress.at(-1).body.activity.narration,'PRIVATE-REASONINGPRIVATE-STREAM');
  // Reasoning never joins the public text or the commentary field.
  assert(!JSON.stringify(f.progress.map(item=>[item.body.text,item.body.activity.commentary])).includes('PRIVATE-'));
 }finally{await f.close();}
});
test('tool detail summarizes the target and masks credential-looking arguments',async()=>{
 const f=fixture();try{
  const execute=f.events.get('tools/execute');
  await execute({agent:f.agent,callId:'read-9',name:'read_file',arguments:{path:'D:\\fixture\\deepseek-harness\\default-workspace\\DESIGN.md'}},async()=>({isError:false,content:[]}));
  await execute({agent:f.agent,callId:'exec-9',name:'pwsh',arguments:{command:'npm pack --token=SUPERSECRETVALUE'}},async()=>({isError:false,content:[]}));
  await flushProgress(f);const tools=f.progress.at(-1).body.activity.tools;
  assert.equal(tools.at(-2).detail,'DESIGN.md');
  assert.equal(tools.at(-1).detail,'npm pack --token=***');
  assert(!JSON.stringify(f.progress).includes('SUPERSECRETVALUE'));
  assert(!JSON.stringify(f.progress).includes('deepseek-harness'));
 }finally{await f.close();}
});
test('native frames keep abandoned drafts out of the final text and freeze one delivery',async()=>{
  const f=fixture();
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'first',revision:0});
  for(const [index,chunk] of [{type:'block-start',index:0,blockType:'reasoning'},{type:'reasoning-delta',index:0,text:'PRIVATE'},{type:'block-start',index:1,blockType:'text'},{type:'text-delta',index:1,text:'draft'}].entries())f.bridge.stream(f.session,{type:'chunk',attemptId:'first',revision:0,index,chunk});
  f.bridge.stream(f.session,{type:'end',attemptId:'first',revision:0,outcome:{kind:'abandoned'}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'PRIVATE'},{type:'text',text:'完成答复'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();assert.equal(f.sent.length,1);assert.equal(f.sent[0].body.text,'完成答复');assert(!JSON.stringify(f.sent[0].body).includes('PRIVATE'));
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();assert.equal(f.sent.length,1);await f.close();
});
test('reconnection drains every pending batch, including more than 256 offline replies',async()=>{
 const f=fixture();await f.unregister();for(let i=0;i<300;i++)f.bridge.store.enqueue('offline-'+i,f.origin,{text:'reply '+i});
 const close=f.bridge.register('feishu','test',{send:async(origin,body)=>{f.sent.push({origin,body});return {messageId:'remote-'+f.sent.length};}});await f.bridge.idle();assert.equal(f.sent.length,300);assert.equal(f.bridge.store.pending('feishu','test').length,0);await close();await f.close();
});
test('stream gaps never leak incomplete drafts; cancellation uses native terminal vocabulary',async()=>{
  const f=fixture();f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'a',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'a',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'lost'}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'aborted'}}});await f.bridge.idle();
  assert.equal(f.sent[0].body.status,'cancelled');assert.equal(f.sent[0].body.text,'本轮已停止。');await f.close();
});
test('unrelated native step events cannot recreate a closed turn or capture a later input',async()=>{
  const f=fixture();f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});await f.bridge.idle();
  f.bridge.event(f.session,{type:'step/end',data:{turn:1}});f.bridge.event(f.session,{type:'user/message',data:{source:{rpcId:'next-input'}}});assert.equal(f.bridge.turns.size,0);await f.close();
});
test('delivery state survives restart without blindly resending ambiguous requests',async()=>{
  const f=fixture(),row=f.bridge.store.enqueue('ambiguous',f.origin,{text:'once'});
  assert(f.bridge.store.claim(row.id));new DeliveryStore(f.store.db);
  assert.equal(f.bridge.store.get(row.id).state,'uncertain');assert.equal(f.bridge.store.pending('feishu','test').length,0);await f.close();
});
test('question tokens bind actor and channel, support native multi-select without UUID rotation',async()=>{
 const f=fixture();try{
  const promise=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'选哪些？',multiSelect:true,options:[{label:'甲'},{label:'乙'}]}]},()=>assert.fail('unexpected fallback'));
  await f.bridge.idle();
  const ui=f.questions.at(-1).body.ui;
  assert.equal(f.questions.at(-1).actions.length,0);
  await assert.rejects(f.bridge.answer({...f.origin,userId:'attacker',token:ui.submitToken,selectedValues:['0']}),/actor-mismatch/);
  const first=await f.bridge.answer({...f.origin,token:ui.selectToken,values:['0','1']});
  assert.equal(first.selectedCount,2);
  await f.bridge.answer({...f.origin,token:ui.selectToken,values:['0']});
  assert.equal(f.questions.length,1,'selection does not rotate UUIDs or redraw the question');
  const completed=await f.bridge.answer({...f.origin,token:ui.submitToken,selectedValues:['0']});
  assert.deepEqual(completed.answered,[{question:'选哪些？',selected:['甲']}]);
  assert.deepEqual(await promise,{answers:[{id:'q',selected:['甲']}]});
  await assert.rejects(f.bridge.answer({...f.origin,token:ui.selectToken,values:['1']}),/stale/);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM interactions').get().n,0);
 }finally{await f.close();}
});
test('abort invalidates approval capabilities; only original actor can grant once',async()=>{
  const f=fixture(),abort=new AbortController();let promise=f.bridge.interactions.request({agent:f.agent,toolName:'exec',reason:'运行测试',signal:abort.signal},()=>assert.fail(),'approval');
  await f.bridge.idle();const token=f.questions.at(-1).actions[0].token;abort.abort();assert.equal(await promise,'cancelled');
  await assert.rejects(f.bridge.answer({...f.origin,token}),/stale/);
  promise=f.bridge.interactions.request({agent:f.agent,toolName:'exec',reason:'运行测试'},()=>assert.fail(),'approval');await f.bridge.idle();
  await f.bridge.answer({...f.origin,token:f.questions.at(-1).actions[0].token});assert.equal(await promise,'allowed-once');await f.close();
});
test('custom answers require explicit token syntax and cover multiple questions',async()=>{
  const f=fixture();const promise=f.bridge.interactions.request({agent:f.agent,questions:[{id:'a',question:'填文字'},{id:'b',question:'再填文字'}]},()=>assert.fail());
  await f.bridge.idle();let token=f.questions.at(-1).body.text.match(/\/answer ([\w-]+)/)[1];
  await f.bridge.answerText(f.origin,token+' 第一答');await f.bridge.idle();token=f.questions.at(-1).body.text.match(/\/answer ([\w-]+)/)[1];
  await f.bridge.answerText(f.origin,token+' 第二答');assert.deepEqual((await promise).answers.map(answer=>answer.custom),['第一答','第二答']);await f.close();
});

test('questions preserve committed prelude through one atomic multi-select submission',async()=>{
 const f=fixture();try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'think',text:'PRIVATE-REASONING'},
   {type:'text',text:'已经找到了两个可行方案。'},
   {type:'tool-call',name:'user_questions',arguments:{private:'PRIVATE-ARGUMENT'}}
  ]}}});
  const promise=f.bridge.interactions.request({agent:f.agent,questions:[
   {id:'a',question:'选哪些？',multiSelect:true,options:[{label:'甲'},{label:'乙'}]},
   {id:'b',question:'是否继续？',options:[{label:'继续'}]}
  ]},()=>assert.fail());
  await f.bridge.idle();
  let current=f.questions.at(-1);
  assert.equal(current.body.context,'已经找到了两个可行方案。');
  assert(!JSON.stringify(current.body).includes('PRIVATE'));
  await f.bridge.answer({...f.origin,token:current.body.ui.submitToken,selectedValues:['0','1']});
  await f.bridge.idle();current=f.questions.at(-1);
  assert.equal(current.body.context,'已经找到了两个可行方案。');
  assert(current.body.text.includes('是否继续？'));
  const completed=await f.bridge.answer({...f.origin,token:current.actions.find(a=>a.label==='继续').token});
  assert.deepEqual(completed.answered,[{question:'选哪些？',selected:['甲','乙']},{question:'是否继续？',selected:['继续']}]);
  assert.deepEqual((await promise).answers.map(a=>a.selected),[['甲','乙'],['继续']]);
 }finally{await f.close();}
});
test('Feishu form permits options, freeform only, and rejects empty/forged input without burning the token',async()=>{
 const f=fixture();try{
  const request=()=>f.bridge.interactions.request({agent:f.agent,questions:[
   {id:'x',question:'选什么？',multiSelect:true,options:[{label:'甲'},{label:'乙'}]}
  ]},()=>assert.fail());
  const first=request();await f.bridge.idle();
  let ui=f.questions.at(-1).body.ui;
  await assert.rejects(f.bridge.answer({...f.origin,token:ui.submitToken,selectedValues:[]}),/answer-required/);
  await assert.rejects(f.bridge.answer({...f.origin,token:ui.submitToken,selectedValues:['900']}),/invalid-answer/);
  await assert.rejects(f.bridge.answer({...f.origin,userId:'wrong-owner',token:ui.submitToken,selectedValues:['0']}),/actor-mismatch/);
  await f.bridge.answer({...f.origin,token:ui.submitToken,selectedValues:['0'],customText:'也要一份补充说明'});
  assert.deepEqual((await first).answers,[{id:'x',selected:['甲'],custom:'也要一份补充说明'}]);
  const second=request();await f.bridge.idle();
  ui=f.questions.at(-1).body.ui;
  await f.bridge.answer({...f.origin,token:ui.submitToken,selectedValues:[],customText:'选项都不合适，我要另一种'});
  assert.deepEqual((await second).answers,[{id:'x',selected:[],custom:'选项都不合适，我要另一种'}]);
  const third=request();await f.bridge.idle();
  ui=f.questions.at(-1).body.ui;
  await f.bridge.answer({...f.origin,token:ui.customToken,customText:'Discord 的自定义回答'});
  assert.deepEqual((await third).answers,[{id:'x',selected:[],custom:'Discord 的自定义回答'}]);
 }finally{await f.close();}
});

test('feishu callbacks without thread field need the exact delivered card identity',async()=>{
  const f=fixture();f.store.db.prepare('UPDATE channel_turn_origins SET origin=?').run(JSON.stringify({...f.origin,threadId:'thread-a'}));
  const promise=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'确认',options:[{label:'是'}]}]},()=>assert.fail());await f.bridge.idle();
  const token=f.questions.at(-1).actions[0].token;
  await assert.rejects(f.bridge.answer({...f.origin,token,messageId:'wrong-card'}),/actor-mismatch/);
  await f.bridge.answer({...f.origin,token,messageId:'question-a'});assert.equal((await promise).answers[0].selected[0],'是');await f.close();
});
test('unrelated web questions fall through; disconnected channel requests release native waits',async()=>{
  const f=fixture();assert.equal(f.bridge.interactions.request({agent:{session:{id:'web'}},questions:[]},()=>42),42);
  const promise=f.bridge.interactions.request({agent:f.agent,toolName:'read'},()=>assert.fail(),'approval');await f.bridge.idle();await f.unregister();assert.equal(await promise,'unavailable');await f.close();
});
test('removed identity links stop future cross-channel sharing',()=>{
  const store=new CoreStore(':memory:'),alias={provider:'feishu',accountId:'test',userId:'a'};
  store.syncAliases('feishu','test',[{userId:'a',identityId:'shared'}]);assert.equal(store.identity(alias),'shared');
  store.syncAliases('feishu','test',[]);assert.notEqual(store.identity(alias),'shared');store.close();
});
test('channel gates and namespaces isolate groups, actors, presets and workspaces',()=>{
  const config={allowedUsers:['a'],allowGroups:true,allowedGroups:['g'],requireMention:true,workspacePath:'D:/fixture/default-workspace',agentPreset:'agent',memoryNamespace:'private'};
  assert(allowed({userId:'a',kind:'dm'},config));assert(!allowed({userId:'a',kind:'group',conversationId:'g'},config));assert(!allowed({userId:'b',kind:'dm'},config));
  assert(allowed({userId:'a',kind:'thread',conversationId:'g',mentionedBot:true},config));
  assert.notEqual(channelScope(config).workspaceId,channelScope({...config,workspacePath:'D:/fixture/another'}).workspaceId);
});
test('runtime saves reconnect once, clears old listeners and contains credential errors',async()=>{
  const callbacks=new Set(),events=new Map(),transports=[],registrations=[];
  const config={enabled:true,allowedUsers:['a'],accountId:'test',identityLinks:[],appId:'cli-fixture'};
  const settings={configFile:{value:config,subscribe(fn){callbacks.add(fn);return ()=>callbacks.delete(fn);}}};
  const ctx={credentials:{async resolve(){return {value:'fixture'};}},channelCore:{resolveWorkspace:async()=> 'D:/fixture/fixture-workspace',store:{syncAliases(){}},bridge:{register(){registrations.push(1);return ()=>{registrations.pop();};}}},on(name,fn){events.set(name,fn);return ()=>events.delete(name);}};
  const runtime=new ChannelRuntime(ctx,settings,{provider:'feishu',credentialRefs:()=>['FEISHU_APP_SECRET'],createTransport:async({signal})=>{const item={signal,started:0,closed:0,start(){item.started++;},close(){item.closed++;return Promise.resolve();}};transports.push(item);return item;}});
  await runtime.reconfigure();assert(runtime.details().connected);await runtime.reconfigure();assert.equal(registrations.length,1);assert(transports[0].signal.aborted);
  await runtime.close();assert.equal(registrations.length,0);assert.equal(callbacks.size,0);assert.equal(events.size,0);
  const broken=new ChannelRuntime({...ctx,credentials:{resolve(){throw new Error('private secret must never appear');}}},settings,{provider:'feishu',credentialRefs:()=>['FEISHU_APP_SECRET'],createTransport:()=>assert.fail()});await broken.reconfigure();assert(!broken.details().message.includes('private secret'));await broken.close();
});

test('Steer in the same native Turn updates one Discord progress and sends one final reply',async()=>{
 const f=fixture(),discord={provider:'discord',accountId:'live',conversationId:'dm-1',messageId:'discord-input-a',userId:'owner'};
 const progress=[],sent=[];
 const off=f.bridge.register('discord','live',{throttleMs:1,
  progress:async(from,body)=>progress.push({from,body}),
  send:async(from,body)=>{sent.push({from,body});return {messageId:'reply-'+sent.length};}});
 try{
  // Native steering claims a second request inside the existing Turn.
  f.store.claim({key:'discord-a',requestId:'discord-a',sessionId:f.session.id,origin:discord,payload:'first'});
  f.bridge.claimed(f.session,'discord-a',1);
  f.store.claim({key:'discord-b',requestId:'discord-b',sessionId:f.session.id,origin:{...discord,messageId:'discord-input-b'},payload:'steering'});
  f.bridge.claimed(f.session,'discord-b',1);
  assert.equal(f.bridge.store.origins(f.session.id,1).filter(o=>o.provider==='discord').length,2,'retain both native input receipts');
  assert.deepEqual(f.bridge.outputOrigins(f.session.id,1).filter(o=>o.provider==='discord').map(o=>o.messageId),['discord-input-a']);
  await flushProgress(f);
  const count=progress.length;
  const execute=f.events.get('tools/execute');
  await execute({agent:f.agent,callId:'tool-steer',name:'desktop_click'},async()=>({isError:false}));
  await flushProgress(f);
  assert(progress.length>=count+1&&progress.length<=count+2,'throttled progress emits at most running and settled updates once for the Turn');
  assert(progress.every(p=>p.from.messageId==='discord-input-a'));
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'同一轮完成'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.equal(sent.length,1);
  assert.equal(sent[0].from.messageId,'discord-input-b','final replies to the latest Steer input');
  assert.equal(sent[0].body.progressOriginMessageId,'discord-input-a','retire the earlier progress draft');
  assert.equal(sent[0].body.text,'同一轮完成');
  assert.equal(f.bridge.store.origins(f.session.id,1).filter(o=>o.provider==='discord').length,2);
 }finally{await off();await f.close();}
});

test('different Discord Turns and distinct channels keep separate visible responses',async()=>{
 const f=fixture(),sent=[];
 const off=f.bridge.register('discord','live',{throttleMs:1,progress:async()=>{},send:async(from,body)=>{sent.push({from,body});return{messageId:'out-'+sent.length};}});
 try{
  const a={provider:'discord',accountId:'live',conversationId:'dm-a',messageId:'first',userId:'owner'};
  const b={...a,messageId:'second'};
  const c={...a,conversationId:'dm-b',messageId:'third'};
  for(const [key,origin,turn] of [['in-1',a,1],['in-2',b,1],['in-3',c,1],['in-4',b,2]]){
   f.store.claim({key,requestId:key,sessionId:f.session.id,origin,payload:key});
   f.bridge.claimed(f.session,key,turn);
  }
  assert.equal(f.bridge.outputOrigins(f.session.id,1).filter(o=>o.provider==='discord').length,2);
  assert.equal(f.bridge.outputOrigins(f.session.id,2).filter(o=>o.provider==='discord').length,1);
  for(const turn of [1,2])f.bridge.event(f.session,{type:'turn/end',data:{turn,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.deepEqual(sent.map(x=>x.from.messageId).sort(),['second','second','third']);
  assert.equal(sent.find(x=>x.body.turn===1&&x.from.conversationId==='dm-a').body.progressOriginMessageId,'first');
  assert.equal(sent.filter(x=>x.body.turn===1).length,2,'one final for each distinct conversation in Turn 1');
  assert.equal(sent.filter(x=>x.body.turn===2).length,1,'new Turn receives its own final');
 }finally{await off();await f.close();}
});

test('reasoning and tools interleave in progress and final retains only draft segments for owner DM',async()=>{
 const f=fixture();try{
  f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.showNarration=true;
  const pushReason=(attempt,text)=>{
    f.bridge.stream(f.session,{type:'start',turn:1,attemptId:attempt,revision:1});
    f.bridge.stream(f.session,{type:'chunk',attemptId:attempt,revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'reasoning'}});
    f.bridge.stream(f.session,{type:'chunk',attemptId:attempt,revision:1,index:1,chunk:{type:'reasoning-delta',index:0,text}});
  };
  pushReason('first','草稿一');
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'草稿一'},{type:'tool-call',name:'read_file'}]}}});
  await f.events.get('tools/execute')({agent:f.agent,callId:'read',name:'read_file'},async()=>({isError:false}));
  pushReason('second','草稿二');
  await flushProgress(f);
  const recent=f.progress.at(-1).body.activity;
  assert.deepEqual(recent.timeline.map(row=>row.type),['draft','tool']);
  assert.equal(recent.activeDraft,'草稿二');
  assert.equal(recent.timeline[0].text,'草稿一');
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'草稿二'},{type:'text',text:'最终正文'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.deepEqual(f.sent.at(-1).body.drafts,['草稿一','草稿二']);
  assert.equal(f.sent.at(-1).body.text,'最终正文');
  assert(!JSON.stringify(f.sent.at(-1).body).includes('read_file'),'tool events are not kept in the final draft');
 }finally{await f.close();}
});

test('group recipients and non-owner DMs never receive finished draft content',async()=>{
 const f=fixture();try{
  f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.showNarration=true;
  f.bridge.state(f.session.id,1).narration='私有草稿';
  f.bridge.state(f.session.id,1).narrationCursor=0;
  f.store.setOwner('feishu','test','other-user');
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert(!Object.hasOwn(f.sent.at(-1).body,'drafts'));
 }finally{await f.close();}
});

test('owner DM sees tentative streamed draft and public interim drafts while non-owners never see tentative text',async()=>{
 const f=fixture();try{
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'draft-1',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'draft-1',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'text'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'draft-1',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'实时草稿一'}});
  await flushProgress(f);
  assert.equal(f.progress.at(-1).body.activity.activeTextDraft,'实时草稿一');
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'阶段性说明一'},{type:'tool-call',name:'read_file'}]}}});
  await f.events.get('tools/execute')({agent:f.agent,callId:'tool-1',name:'read_file'},async()=>({isError:false}));
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'draft-2',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'draft-2',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'text'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'draft-2',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'实时草稿二'}});
  await flushProgress(f);
  const activity=f.progress.at(-1).body.activity;
  assert(activity.timeline.some(item=>item.type==='public-draft'&&item.text==='阶段性说明一'));
  assert(activity.timeline.some(item=>item.type==='tool'&&item.activity.name==='read_file'));
  assert.equal(activity.activeTextDraft,'实时草稿二');
  f.store.setOwner('feishu','test','someone-else');
  f.bridge.progress(f.origin,f.bridge.state(f.session.id,1));
  await flushProgress(f);
  const other=f.progress.at(-1).body.activity;
  assert.equal(other.activeTextDraft,'');
  assert.equal(other.activeDraft,'');
 }finally{await f.close()}
});

test('reasoning block-end without a reasoning delta still reaches the progress timeline',async()=>{
 const f=fixture();try{
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'reasoning',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'reasoning',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'reasoning'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'reasoning',revision:1,index:1,chunk:{type:'block-end',index:0,block:{type:'reasoning',text:'实际思考段'}}});
  await flushProgress(f);
  assert.equal(f.progress.at(-1).body.activity.activeDraft,'实际思考段');
 }finally{await f.close()}
});

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function awaitCondition(check,description){
 for(let i=0;i<75;i++){if(check())return;await delay(4);}
 assert.fail('timed out waiting for '+description);
}
function discordProgressFixture(f,adapter){
 const origin={provider:'discord',accountId:'live',conversationId:'dm-discord',messageId:'user-msg',kind:'dm',userId:'owner'};
 f.store.setOwner('discord','live','owner');
 const off=f.bridge.register('discord','live',{throttleMs:1,coalesceProgress:true,...adapter});
 f.bridge.store.origin('discord-input',f.session.id,1,origin);
 const state=f.bridge.state(f.session.id,1);
 state.originCache=undefined; // the fixture inserts the origin directly instead of through claimed()
 return {origin,state,off,registration:f.bridge.adapters.get(JSON.stringify(['discord','live']))};
}

test('Discord coalesces updates to only the latest snapshot while the first edit is rate-limit delayed',async()=>{
 const f=fixture(),started=[],sent=[];
 let unblock;
 const wait=new Promise(resolve=>unblock=resolve);
 const g=discordProgressFixture(f,{
   progress:async(_origin,body)=>{started.push(body.text);if(started.length===1)await wait;},
   send:async(_origin,body)=>{sent.push(body);return {messageId:'final'}}
 });
 try{
   g.state.text='snapshot-0';f.bridge.progress(g.origin,g.state);
   await awaitCondition(()=>started.length===1,'initial blocked progress');
   for(let i=1;i<=9;i++){
     g.state.text='snapshot-'+i;
     f.bridge.progress(g.origin,g.state);
     await delay(3);
   }
   assert.deepEqual(started,['snapshot-0'],'no extra edit is enqueued during an in-flight REST wait');
   assert.equal(g.registration.progressQueued.size,1);
   assert.equal(g.registration.progress.size,1,'one latest unsent snapshot');
   unblock();await delay(15);await f.bridge.idle();
   assert.deepEqual(started,['snapshot-0','snapshot-9'],'all intermediate snapshots were replaced');
   assert.equal(g.registration.progressQueued.size,0);
   assert.equal(g.registration.progress.size,0);
 }finally{unblock();await g.off();await f.close();}
});


test('Discord progress after Ask User resumes with only new text, not already quoted history',async()=>{
 const f=fixture(),snapshots=[],questions=[];
 const g=discordProgressFixture(f,{
  progress:async(_origin,body)=>snapshots.push(body),
  question:async(_origin,body,actions)=>{questions.push({body,actions});return {messageId:'question-card'};},
  send:async()=>({messageId:'reply'})
 });
 try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'text',text:'已经公开的第一段'}, {type:'tool-call',name:'ask_user_question'}
  ]}}});
  await flushProgress(f);
  assert(snapshots.at(-1).activity.timeline.some(item=>item.text==='已经公开的第一段'));
  const waiting=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'继续吗？',options:[{label:'继续'}]}]},()=>assert.fail());
  await f.bridge.idle();
  assert.equal(questions.at(-1).body.context,'已经公开的第一段');
  const token=questions.at(-1).actions[0].token;
  const accepted=await f.bridge.answer({...g.origin,token,messageId:'question-card'});
  assert.equal(accepted.completed,true);
  await waiting;
  const state=f.bridge.state(f.session.id,1);
  f.bridge.progress(g.origin,state);
  await flushProgress(f);
  const resumed=snapshots.at(-1).activity;
  assert(!resumed.timeline.some(item=>item.text==='已经公开的第一段'));
  assert.equal(resumed.commentary,'');
  f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'after-question',revision:0});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'after-question',revision:0,index:0,chunk:{type:'block-start',index:0,blockType:'text'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'after-question',revision:0,index:1,chunk:{type:'text-delta',index:0,text:'回答后正在写的新内容'}});
  await flushProgress(f);
  const current=snapshots.at(-1).activity;
  assert.equal(current.activeTextDraft,'回答后正在写的新内容');
  assert(!JSON.stringify(current).includes('已经公开的第一段'));
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'回答后新增的已提交文本'}]}}});
  await flushProgress(f);
  assert.deepEqual(snapshots.at(-1).activity.timeline.filter(e=>e.type==='public-draft').map(e=>e.text),['回答后新增的已提交文本']);
 }finally{await g.off();await f.close();}
});

test('Discord final skips pending snapshots after a blocked in-flight progress edit',async()=>{
 const f=fixture(),calls=[];
 let unblock;
 const wait=new Promise(resolve=>unblock=resolve);
 const g=discordProgressFixture(f,{
   progress:async(_origin,body)=>{calls.push('progress:'+body.text);if(calls.length===1)await wait;},
   send:async(_origin,body)=>{calls.push('final:'+body.text);return{messageId:'final-message'};}
 });
 try{
   g.state.text='snapshot-0';f.bridge.progress(g.origin,g.state);
   await awaitCondition(()=>calls.length===1,'first edit');
   for(let i=1;i<=5;i++){g.state.text='snapshot-'+i;f.bridge.progress(g.origin,g.state);await delay(3);}
   f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'completed-response'}]}}});
   f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
   assert.equal(g.registration.progress.size,0,'final immediately invalidates latest unsent progress');
   assert.equal(g.registration.timers.size,0,'final clears pending progress timers');
   unblock();await delay(15);await f.bridge.idle();
   assert.deepEqual(calls,['progress:snapshot-0','final:completed-response']);
   assert.equal(g.registration.progressQueued.size,0);
 }finally{unblock();await g.off();await f.close();}
});

test('Discord final bypasses a queued but never-started progress update',async()=>{
 const f=fixture(),calls=[];
 let unblock;
 const gate=new Promise(resolve=>unblock=resolve);
 const g=discordProgressFixture(f,{
   progress:async(_origin,body)=>{calls.push('stale-progress:'+body.text);},
   send:async(_origin,body)=>{calls.push('final:'+body.text);return{messageId:'done'};}
 });
 try{
   // A blocked earlier Discord API action keeps the channel delivery tail busy.
   void f.bridge.queue(g.registration,g.origin,()=>gate);
   g.state.text='queued-old';f.bridge.progress(g.origin,g.state);
   await awaitCondition(()=>g.registration.progressQueued.size===1,'queued progress marker');
   f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
   unblock();await f.bridge.idle();
   assert.equal(calls.length,1,'queued stale progress never starts');
   assert(calls[0].startsWith('final:'));
 }finally{unblock();await g.off();await f.close();}
});

test('Ask User waiting suppresses queued Discord progress before showing question',async()=>{
 const f=fixture(),calls=[];
 let unblock;
 const gate=new Promise(resolve=>unblock=resolve);
 const g=discordProgressFixture(f,{
   progress:async()=>{calls.push('obsolete-progress');},
   question:async()=>{calls.push('ask-user');return{messageId:'question'};},
   send:async()=>({messageId:'unused'})
 });
 try{
   void f.bridge.queue(g.registration,g.origin,()=>gate);
   g.state.text='pending';f.bridge.progress(g.origin,g.state);
   await awaitCondition(()=>g.registration.progressQueued.size===1,'pending progress');
   g.state.waiting=true;
   void f.bridge.queue(g.registration,g.origin,()=>g.registration.adapter.question(g.origin,{text:'继续？'},[]));
   unblock();await f.bridge.idle();
   assert.deepEqual(calls,['ask-user']);
 }finally{unblock();await g.off();await f.close();}
});

test('overlapping streaming reasoning, block-end and committed native reasoning preserve natural segment order',async()=>{
 const f=fixture();
 try{
   f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'phase-one',revision:1});
   f.bridge.stream(f.session,{type:'chunk',attemptId:'phase-one',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'reasoning'}});
   f.bridge.stream(f.session,{type:'chunk',attemptId:'phase-one',revision:1,index:1,chunk:{type:'reasoning-delta',index:0,text:'先核对工具'}});
   f.bridge.stream(f.session,{type:'chunk',attemptId:'phase-one',revision:1,index:2,chunk:{type:'block-end',index:0,block:{type:'reasoning',text:'先核对工具，再查结果'}}});
   f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'先核对工具，再查结果'},{type:'tool-call',name:'read_file'}]}}});
   f.bridge.stream(f.session,{type:'start',turn:1,attemptId:'phase-two',revision:1});
   f.bridge.stream(f.session,{type:'chunk',attemptId:'phase-two',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'reasoning'}});
   f.bridge.stream(f.session,{type:'chunk',attemptId:'phase-two',revision:1,index:1,chunk:{type:'reasoning-delta',index:0,text:'最后整理论据'}});
   f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'最后整理论据'},{type:'text',text:'最终结论'}]}}});
   f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.showNarration=true;
   f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
   await f.bridge.idle();
   assert.equal(f.sent.at(-1).body.text,'最终结论');
   assert.deepEqual(f.sent.at(-1).body.drafts,['先核对工具，再查结果','最后整理论据'],'no repeated stream or commit blocks and chronological order preserved');
 }finally{await f.close();}
});


test('Feishu resume after Ask User shows only fresh progress, keeps original context for final',async()=>{
 const f=fixture();try{
  f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.showPublicDrafts=true;
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'text',text:'提问前已经展示的完整分析'}, {type:'tool-call',name:'ask_user_question'}
  ]}}});
  await flushProgress(f);
  assert(f.progress.at(-1).body.activity.timeline.some(e=>e.text==='提问前已经展示的完整分析'));
  const waiting=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'下一步？',options:[{label:'继续'}]}]},()=>assert.fail());
  await f.bridge.idle();
  assert.equal(f.questions.at(-1).body.context,'提问前已经展示的完整分析');
  const token=f.questions.at(-1).actions[0].token;
  const accepted=await f.bridge.answer({...f.origin,token,messageId:'question-a'});
  assert.equal(accepted.completed,true);
  await waiting;
  f.bridge.progress(f.origin,f.bridge.state(f.session.id,1));
  await flushProgress(f);
  const immediatelyAfter=f.progress.at(-1).body.activity;
  assert(!immediatelyAfter.timeline.some(e=>e.text==='提问前已经展示的完整分析'));
  assert.equal(immediatelyAfter.commentary,'');
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'回答之后新增内容'}]}}});
  await flushProgress(f);
  const newTimeline=f.progress.at(-1).body.activity.timeline;
  assert.deepEqual(newTimeline.filter(e=>e.type==='public-draft').map(e=>e.text),['回答之后新增内容']);
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'最终正式答复'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.equal(f.sent.at(-1).body.text,'最终正式答复');
  assert.deepEqual(f.sent.at(-1).body.publicDrafts,['回答之后新增内容'],'final retained process card must not replay prior Ask User context');
 }finally{await f.close();}
});

test('Feishu public draft history is retained without enabling private reasoning, only for verified owner DM',async()=>{
 const f=fixture();
 try{
  const adapter=f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter;
  adapter.showPublicDrafts=true;
  adapter.showNarration=false;
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'PRIVATE-REASONING'},{type:'text',text:'先检查配置'},{type:'tool-call',name:'read_file'}]}}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'这是正式回复'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.deepEqual(f.sent[0].body.publicDrafts,['先检查配置']);
  assert.equal(f.sent[0].body.drafts,undefined);
  assert(!JSON.stringify(f.sent[0].body).includes('PRIVATE-REASONING'));
 }finally{await f.close();}
 const g=fixture();
 try{
  g.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.showPublicDrafts=true;
  g.store.setOwner('feishu','test','other-user');
  g.bridge.event(g.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'私聊过程'},{type:'tool-call',name:'read_file'}]}}});
  g.bridge.event(g.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await g.bridge.idle();
  assert.equal(g.sent[0].body.publicDrafts,undefined,'non-owner must not receive retained draft history');
 }finally{await g.close();}
});

test('Feishu final card contains only the last native non-tool reply, not accumulated progress drafts',async()=>{
 const f=fixture();
 try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'reasoning',text:'模型内部思考，不应该进入公开回复'},
   {type:'text',text:'草稿：先读取文件并检查问题。'},
   {type:'tool-call',name:'read_file'}]}}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'text',text:'阶段性说明：再跑一次命令。'},
   {type:'tool-call',name:'pwsh'}]}}});
  await flushProgress(f);
  assert(f.progress.some(x=>x.body.activity.timeline.some(t=>t.type==='public-draft'&&t.text.includes('阶段性说明'))));
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'text',text:'这才是真正的最终答复。\n\n内容完整，不包含工具前言。'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].body.text,'这才是真正的最终答复。\n\n内容完整，不包含工具前言。');
  assert(!f.sent[0].body.text.includes('阶段性说明'));
  assert(!f.sent[0].body.text.includes('草稿：'));
 }finally{await f.close();}
});

test('Feishu final does not expose tool-call commentary when no final assistant reply was generated',async()=>{
 const f=fixture();
 try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[
   {type:'text',text:'临时计划：开始执行工作。'},{type:'tool-call',name:'pwsh'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.equal(f.sent[0].body.text,'本轮已完成。');
 }finally{await f.close();}
});

test('Feishu treats latest native standalone assistant message as final, rather than multiple intermediate messages',async()=>{
 const f=fixture();
 try{
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'早期已提交说明'}]}}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:1,message:{content:[{type:'text',text:'最新完整答复'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
  await f.bridge.idle();
  assert.equal(f.sent[0].body.text,'最新完整答复');
 }finally{await f.close();}
});

test('Discord final marks only earlier native committed public messages as draft prelude',async()=>{
 const f=fixture();
 try{
  const reg=f.bridge.adapters.get(JSON.stringify(['feishu','test']));
  await f.unregister();
  const unregister=f.bridge.register('discord','test',{showPublicDrafts:true,send:async(origin,body)=>{f.sent.push({origin,body});return {messageId:'done'};}});
  const from={...f.origin,provider:'discord'};
  f.store.setOwner('discord','test','user-a');
  f.store.claim({key:'discord-draft',requestId:'discord-draft',sessionId:f.session.id,origin:from,payload:'user'});
  f.bridge.claimed(f.session,'discord-draft',2);
  const event=(turn,content)=>f.bridge.event(f.session,{type:'assistant/message',data:{turn,message:{content}}});
  event(2,[{type:'text',text:'先检查配置。\n\n第二段备注。'},{type:'tool-call',name:'read_file'}]);
  event(2,[{type:'reasoning',text:'PRIVATE-THOUGHT'},{type:'text',text:'然后执行测试。'},{type:'tool-call',name:'pwsh'}]);
  event(2,[{type:'text',text:'**正式结论**\n\n所有检查通过。'}]);
  f.bridge.event(f.session,{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
  await f.bridge.idle();
  const b=f.sent.find(v=>v.origin.provider==='discord').body;
  assert.equal(b.draftPrelude,'先检查配置。\n\n第二段备注。\n\n然后执行测试。');
  assert.equal(b.finalReplyText,'**正式结论**\n\n所有检查通过。');
  assert.equal(b.text,b.draftPrelude+'\n\n'+b.finalReplyText);
  assert(!JSON.stringify(b).includes('PRIVATE-THOUGHT'));
  await unregister();
 }finally{await f.close();}
});

test('Discord one-message reply and uncommitted stream reasoning do not create artificial draft prelude',async()=>{
 const f=fixture();
 try{
  await f.unregister();
  const off=f.bridge.register('discord','test',{send:async(origin,body)=>{f.sent.push({origin,body});return{messageId:'ok'};}});
  const origin={...f.origin,provider:'discord'};
  f.store.claim({key:'single-response',requestId:'single-response',sessionId:f.session.id,origin,payload:'text'});
  f.bridge.claimed(f.session,'single-response',3);
  f.bridge.stream(f.session,{type:'start',turn:3,attemptId:'attempt',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'attempt',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'text'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'attempt',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'未提交文本'}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:3,message:{content:[{type:'text',text:'真正的完整回复'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:3,reason:{kind:'completed'}}});
  await f.bridge.idle();
  const body=f.sent.find(v=>v.origin.provider==='discord').body;
  assert.equal(body.text,'真正的完整回复');
  assert.equal(body.draftPrelude,undefined);
  assert.equal(body.finalReplyText,undefined);
  await off();
 }finally{await f.close();}
});

test('Discord omits the committed draft prelude when the draft switch is off',async()=>{
 const f=fixture();
 try{
  await f.unregister();
  const off=f.bridge.register('discord','test',{showPublicDrafts:false,send:async(origin,body)=>{f.sent.push({origin,body});return {messageId:'done'};}});
  const from={...f.origin,provider:'discord'};
  f.store.setOwner('discord','test','user-a');
  f.store.claim({key:'discord-nodraft',requestId:'discord-nodraft',sessionId:f.session.id,origin:from,payload:'user'});
  f.bridge.claimed(f.session,'discord-nodraft',4);
  const event=(turn,content)=>f.bridge.event(f.session,{type:'assistant/message',data:{turn,message:{content}}});
  event(4,[{type:'text',text:'先检查配置。'},{type:'tool-call',name:'read_file'}]);
  event(4,[{type:'text',text:'**正式结论**\n\n所有检查通过。'}]);
  f.bridge.event(f.session,{type:'turn/end',data:{turn:4,reason:{kind:'completed'}}});
  await f.bridge.idle();
  const b=f.sent.find(v=>v.origin.provider==='discord').body;
  assert.equal(b.draftPrelude,undefined,'关闭草稿开关时不应附带草稿');
  assert.equal(b.finalReplyText,undefined);
  assert.equal(b.text,'**正式结论**\n\n所有检查通过。');
  await off();
 }finally{await f.close();}
});

test('invalidated live Feishu answer unblocks the native question and retires the card',async()=>{
 const f=fixture(),closed=[];
 f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.questionClosed=async(origin,id,reason)=>closed.push({id,reason});
 try{
  const waiting=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'继续吗？',options:[{label:'继续'}]}]},()=>assert.fail());
  await f.bridge.idle();
  const capability=f.questions.at(-1).actions[0].token;
  f.store.db.prepare('DELETE FROM interactions WHERE token=?').run(capability);
  await assert.rejects(f.bridge.answer({...f.origin,token:capability}),{code:'stale-interaction'});
  await assert.rejects(waiting,{code:'ASK_USER_INVALIDATED'});
  await f.bridge.idle();
  assert.deepEqual(closed,[{id:'question-a',reason:'ASK_USER_INVALIDATED'}]);
  assert.equal(f.bridge.interactions.pending.size,0);
 }finally{await f.close();}
});

test('a stale answer from an older Feishu card cannot cancel the next question',async()=>{
 const f=fixture();
 try{
  const ask=()=>f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'确认？',options:[{label:'同意'}]}]},()=>assert.fail());
  const first=ask();await f.bridge.idle();
  const previous=f.questions.at(-1).actions[0].token;
  await f.bridge.answer({...f.origin,token:previous});
  await first;
  const second=ask();await f.bridge.idle();
  const current=f.questions.at(-1).actions[0].token;
  await assert.rejects(f.bridge.answer({...f.origin,token:previous}),{code:'stale-interaction'});
  assert.equal(f.bridge.interactions.pending.size,1);
  await f.bridge.answer({...f.origin,token:current});
  assert.deepEqual((await second).answers[0].selected,['同意']);
 }finally{await f.close();}
});

test('multi-question Ask User rejects stale first-step callback without cancelling second-step answer',async()=>{
 const f=fixture(),accepted=[];
 const reg=f.bridge.adapters.get(JSON.stringify(['feishu','test']));
 reg.adapter.questionAccepted=(origin,id)=>accepted.push(id);
 try{
   const waiting=f.bridge.interactions.request({agent:f.agent,questions:[
     {id:'first',question:'第一题',options:[{label:'选甲'}]},
     {id:'second',question:'第二题',options:[{label:'选乙'}]}
   ]},()=>assert.fail());
   await f.bridge.idle();
   const first=f.questions.at(-1).actions[0].token;
   const one=await f.bridge.answer({...f.origin,token:first});
   assert.equal(one.nextQuestionDelivered,true);
   assert.equal(f.questions.length,2);
   const second=f.questions.at(-1).actions[0].token;
   assert.notEqual(first,second);
   await assert.rejects(f.bridge.answer({...f.origin,token:first}),{code:'stale-interaction'});
   assert.equal(f.bridge.interactions.pending.size,1);
   const two=await f.bridge.answer({...f.origin,token:second});
   assert.equal(two.completed,true);
   assert.deepEqual((await waiting).answers.map(answer=>answer.selected),[['选甲'],['选乙']]);
   assert.deepEqual(accepted,['question-a','question-a'],'each accepted step is marked before advancing');
 }finally{await f.close();}
});

test('failed second-question publish releases native wait without a false delivery success',async()=>{
 const f=fixture();let issued=0,firstToken;
 const reg=f.bridge.adapters.get(JSON.stringify(['feishu','test']));
 const original=reg.adapter.question;
 reg.adapter.question=async(origin,body,actions)=>{
   issued++;
   if(issued===1){firstToken=actions[0].token;return {messageId:'first-card'};}
   throw Object.assign(new Error('mock remote send failure'),{code:'remote-send-failed'});
 };
 try{
   const waiting=f.bridge.interactions.request({agent:f.agent,questions:[
     {id:'a',question:'第一题',options:[{label:'选甲'}]},
     {id:'b',question:'第二题',options:[{label:'选乙'}]}
   ]},()=>assert.fail());
   await f.bridge.idle();
   const reply=await f.bridge.answer({...f.origin,token:firstToken});
   assert.equal(reply.nextQuestionDelivered,false);
   await assert.rejects(waiting,{code:'ASK_USER_DELIVERY_FAILED'});
   assert.equal(f.bridge.interactions.pending.size,0);
   assert.equal(issued,2);
 }finally{reg.adapter.question=original;await f.close();}
});

test('card delivered after native abort is retired rather than stranded',async()=>{
 const f=fixture(),closed=[];
 const reg=f.bridge.adapters.get(JSON.stringify(['feishu','test']));
 let release;const gate=new Promise(resolve=>release=resolve);
 reg.adapter.question=async()=>{await gate;return {messageId:'late-card'};};
 reg.adapter.questionClosed=async(origin,id,reason)=>closed.push({id,reason});
 try{
   const abort=new AbortController();
   const waiting=f.bridge.interactions.request({agent:f.agent,signal:abort.signal,questions:[
     {id:'a',question:'是否继续',options:[{label:'继续'}]}
   ]},()=>assert.fail());
   await new Promise(resolve=>setImmediate(resolve));
   abort.abort();
   await assert.rejects(waiting,{code:'ASK_ABORTED'});
   release();
   await f.bridge.idle();
   assert.deepEqual(closed,[{id:'late-card',reason:'ASK_USER_INVALIDATED'}]);
 }finally{release?.();await f.close();}
});

test('native question timeout releases wait, revokes capabilities and retires the card',async()=>{
 const f=fixture(),closed=[];
 f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter.questionClosed=async(origin,id,reason)=>closed.push(reason);
 try{
  const waiting=f.bridge.interactions.request({agent:f.agent,questions:[{id:'q',question:'继续吗？'}]},()=>assert.fail());
  await f.bridge.idle();
  const active=[...f.bridge.interactions.pending.values()][0];
  f.bridge.interactions.settle(active,Object.assign(new Error('ASK_USER_TIMEOUT'),{code:'ASK_USER_TIMEOUT'}));
  await assert.rejects(waiting,{code:'ASK_USER_TIMEOUT'});
  await f.bridge.idle();
  assert.deepEqual(closed,['ASK_USER_TIMEOUT']);
  assert.equal(f.bridge.interactions.pending.size,0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM interactions').get().n,0);
 }finally{await f.close();}
});

test('group turns show public text drafts with switch on but never model reasoning',async()=>{
 const f=fixture();
 try{
  const adapter=f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter;
  adapter.showPublicDrafts=true;adapter.showNarration=true;
  const group={...f.origin,kind:'group',userId:'group-member',conversationId:'group-a',messageId:'group-input'};
  f.store.claim({key:'group-input',requestId:'group-input',sessionId:f.session.id,origin:group,payload:'group'});
  f.bridge.claimed(f.session,'group-input',2);
  f.bridge.stream(f.session,{type:'start',turn:2,attemptId:'group-stream',revision:1});
  for(const [index,chunk] of [
   {type:'block-start',index:0,blockType:'reasoning'},
   {type:'reasoning-delta',index:0,text:'PRIVATE-GROUP-REASONING'},
   {type:'block-start',index:1,blockType:'text'},
   {type:'text-delta',index:1,text:'群聊实时公开草稿'}
  ].entries())f.bridge.stream(f.session,{type:'chunk',attemptId:'group-stream',revision:1,index,chunk});
  await flushProgress(f);
  const live=f.progress.findLast(x=>x.from.kind==='group')?.body.activity;
  assert.equal(live.activeTextDraft,'群聊实时公开草稿');
  assert.equal(live.activeDraft,'');
  assert.equal(live.narration,'');
  assert(!JSON.stringify(live).includes('PRIVATE-GROUP-REASONING'));
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:2,message:{content:[
   {type:'reasoning',text:'PRIVATE-GROUP-REASONING'},
   {type:'text',text:'群聊已提交的阶段说明'},
   {type:'tool-call',name:'read_file'}
  ]}}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:2,message:{content:[{type:'text',text:'群聊最终答案'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
  await f.bridge.idle();
  const final=f.sent.find(x=>x.from.kind==='group')?.body;
  assert.equal(final.text,'群聊最终答案');
  assert.deepEqual(final.publicDrafts,['群聊已提交的阶段说明']);
  assert.equal(final.drafts,undefined);
  assert(!JSON.stringify(final).includes('PRIVATE-GROUP-REASONING'));
 }finally{await f.close();}
});
test('group public draft setting off retains neither tentative nor committed draft history',async()=>{
 const f=fixture();
 try{
  const adapter=f.bridge.adapters.get(JSON.stringify(['feishu','test'])).adapter;
  adapter.showPublicDrafts=false;
  const group={...f.origin,kind:'thread',userId:'thread-member',conversationId:'group-b',messageId:'thread-input'};
  f.store.claim({key:'thread-input',requestId:'thread-input',sessionId:f.session.id,origin:group,payload:'thread'});
  f.bridge.claimed(f.session,'thread-input',3);
  f.bridge.stream(f.session,{type:'start',turn:3,attemptId:'thread-stream',revision:1});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'thread-stream',revision:1,index:0,chunk:{type:'block-start',index:0,blockType:'text'}});
  f.bridge.stream(f.session,{type:'chunk',attemptId:'thread-stream',revision:1,index:1,chunk:{type:'text-delta',index:0,text:'不可显示的实时草稿'}});
  await flushProgress(f);
  const live=f.progress.findLast(x=>x.from.kind==='thread')?.body.activity;
  assert.equal(live.activeTextDraft,'');
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:3,message:{content:[{type:'text',text:'阶段说明'},{type:'tool-call',name:'read_file'}]}}});
  f.bridge.event(f.session,{type:'assistant/message',data:{turn:3,message:{content:[{type:'text',text:'最终答案'}]}}});
  f.bridge.event(f.session,{type:'turn/end',data:{turn:3,reason:{kind:'completed'}}});
  await f.bridge.idle();
  const body=f.sent.find(x=>x.from.kind==='thread')?.body;
  assert.equal(body.publicDrafts,undefined);
  assert.equal(body.drafts,undefined);
 }finally{await f.close();}
});
