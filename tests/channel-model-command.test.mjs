import test from 'node:test';
import assert from 'node:assert/strict';
import { channelModelCommand } from '../lib/channel-model-command.js';
import { ChannelRuntime } from '../lib/channel-runtime.js';
import ChannelCore from '../lib/index.js';

const catalog={default:{provider:'p',model:'alpha'},
 groups:[{id:'p',name:'Provider',models:[
  {id:'alpha',name:'Alpha',reasoning:{defaultEffort:'low',efforts:[{id:'off',name:'关闭'},{id:'low',name:'低'},{id:'max',name:'最高'}]}},
  {id:'beta',name:'Beta'}]}]};
function host(overrides={}){
 const writes=[];
 const controller={
  modelCatalog:async()=>catalog,
  projections:async()=>({values:{modelSelection:{next:{provider:'p',model:'alpha',reasoningEffort:'off'}}}}),
  selectModel:async request=>{writes.push(request);return{selected:request};},...overrides};
 return{controller,writes};
}
test('Feishu text model command lists real models and switches only valid choices',async()=>{
 const {controller,writes}=host();
 const shown=await channelModelCommand(controller,'s1','model','');
 assert.match(shown,/当前模型：p\/alpha/);
 assert.match(shown,/p\/beta/);
 const rejected=await channelModelCommand(controller,'s1','model','p/nonexistent');
 assert.match(rejected,/未找到/);assert.equal(writes.length,0);
 const ok=await channelModelCommand(controller,'s1','model','p/alpha');
 assert.match(ok,/从下一次请求开始生效/);
 assert.deepEqual(writes,[{sessionId:'s1',provider:'p',model:'alpha',reasoningEffort:'off'}]);
});
test('Feishu /think presents only published efforts and never accepts arbitrary values',async()=>{
 const {controller,writes}=host();
 const shown=await channelModelCommand(controller,'s1','think','');
 assert.match(shown,/可选强度/);
 assert.match(shown,/max/);
 assert.match(await channelModelCommand(controller,'s1','think','insane'),/不可用/);
 assert.equal(writes.length,0);
 await channelModelCommand(controller,'s1','think','max');
 assert.deepEqual(writes,[{sessionId:'s1',provider:'p',model:'alpha',reasoningEffort:'max'}]);
 const unsupported=host({projections:async()=>({values:{modelSelection:{next:{provider:'p',model:'beta'}}}})});
 assert.match(await channelModelCommand(unsupported.controller,'s1','think','max'),/没有公布/);
 assert.equal(unsupported.writes.length,0);
});
test('Feishu model changes propagate native errors instead of reporting success',async()=>{
 const x=host({selectModel:async()=>{throw new Error('native-refused');}});
 await assert.rejects(channelModelCommand(x.controller,'s1','model','p/beta'),/native-refused/);
});
test('channel runtime routes /model and /think only after sender authorization; Discord text stays ordinary',async()=>{
 const calls=[],fakeCore={
  store:{setOwner:()=>{}},
  command:async(msg,cmd,args)=>{calls.push(['command',cmd,args,msg.userId]);return{accepted:true};},
  receive:async msg=>{calls.push(['message',msg.text]);return{accepted:true};}};
 const runtime=Object.create(ChannelRuntime.prototype);
 Object.assign(runtime,{core:fakeCore,closed:false,provider:'feishu',lastEventAt:null,diagnostic:()=>{},sessionContext:async()=>({create:{cwd:'E:/test'},scope:{workspaceId:'test'}})});
 const cfg={accountId:'default',ownerMode:'manual',ownerUserId:'allowed',dmPolicy:'allowlist',allowedUsers:['allowed'],allowGroups:false,groupPolicy:'allowlist',allowedGroups:[],requireMention:true,autoCollectGroups:false,inputMode:'inherit'};
 const origin={provider:'feishu',accountId:'default',conversationId:'chat',messageId:'event',userId:'allowed',kind:'dm',text:'/model p/beta'};
 const signal=new AbortController().signal;
 await runtime.receive(origin,cfg,{},signal);
 await runtime.receive({...origin,text:'/think max'},cfg,{},signal);
 assert.deepEqual(calls.map(x=>x.slice(0,3)),[['command','model','p/beta'],['command','think','max']]);
 assert.deepEqual(await runtime.receive({...origin,userId:'intruder'},cfg,{},signal),{ignored:true});
 assert.equal(calls.length,2);
 runtime.provider='discord';
 await runtime.receive({...origin,provider:'discord'},cfg,{},signal);
 assert.deepEqual(calls.at(-1).slice(0,1),['message']);
 // Discord has no text /model command, so it stays an ordinary message and now
 // carries the local date stamp ahead of the original text.
 assert.match(calls.at(-1)[1],/^\[\d{4}-\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}\] \/model p\/beta$/);
});

test('provider-only shortcut selects exactly one published model and its default effort',async()=>{
 const c={default:{provider:'opencode-go',model:'deepseek-v4.1-flash'},groups:[{id:'opencode-go',name:'OpenCode Go',models:[{id:'deepseek-v4.1-flash',name:'DeepSeek Flash',reasoning:{defaultEffort:'max',efforts:[{id:'max',name:'Max'}]}}]}]};
 const {controller,writes}=host({modelCatalog:async()=>c});
 const response=await channelModelCommand(controller,'session-2','model','opencode-go');
 assert.match(response,/已切换模型：opencode-go\/deepseek-v4\.1-flash/);
 assert.deepEqual(writes,[{sessionId:'session-2',provider:'opencode-go',model:'deepseek-v4.1-flash',reasoningEffort:'max'}]);
});

test('provider-only shortcut with multiple models only lists options and does not mutate the session',async()=>{
 const {controller,writes}=host();
 const response=await channelModelCommand(controller,'session-1','model','p');
 assert.match(response,/2 个可选模型/);
 assert.match(response,/p\/alpha/);assert.match(response,/p\/beta/);
 assert.match(response,/使用 \/model provider\/model 切换/);
 assert.equal(writes.length,0);
 assert.equal((await channelModelCommand(controller,'session-1','model','unknown')).includes('未找到这个提供方'),true);
 assert.equal(writes.length,0);
});

test('empty provider and nested slash IDs resolve through the catalog with no guessing',async()=>{
 const m={groups:[{id:'empty',name:'Empty',models:[]},{id:'siliconflow',name:'SiliconFlow',models:[{id:'BAAI/bge-m3',name:'BGE m3'}]}]};
 const {controller,writes}=host({modelCatalog:async()=>m});
 assert.match(await channelModelCommand(controller,'s1','model','empty'),/没有可用模型/);
 assert.equal(writes.length,0);
 assert.match(await channelModelCommand(controller,'s1','model','siliconflow/BAAI/bge-m3'),/已切换模型/);
 assert.equal(writes[0].model,'BAAI/bge-m3');
});

test('model and think help place usage before candidates with a consistent non-Markdown bullet',async()=>{
 const {controller}=host();
 const model=await channelModelCommand(controller,'s1','model','');
 assert(model.indexOf('当前模型：')<model.indexOf('使用 /model'));
 assert(model.indexOf('使用 /model')<model.indexOf('可选模型：'));
 assert.match(model,/可选模型：\n• p\/alpha · Alpha\n• p\/beta · Beta/);
 assert(!model.includes('\n- ')&&!model.includes('\n* '));
 const think=await channelModelCommand(controller,'s1','think','');
 assert(think.indexOf('当前推理强度：')<think.indexOf('使用 /think'));
 assert(think.indexOf('使用 /think')<think.indexOf('可选强度：'));
 assert.match(think,/可选强度：\n• off · 关闭\n• low · 低\n• max · 最高/);
});

test('shorthand never changes model when native Host declines the selection',async()=>{
 const c={groups:[{id:'opencode-go',name:'OpenCode Go',models:[{id:'flash',name:'Flash'}]}]};
 const {controller}=host({modelCatalog:async()=>c,selectModel:async()=>{throw new Error('native-denied');}});
 await assert.rejects(channelModelCommand(controller,'s1','model','opencode-go'),/native-denied/);
});

test('Feishu /models is authorized and routed as a model command without an LLM turn',async()=>{
 const calls=[],runtime=Object.create(ChannelRuntime.prototype);
 Object.assign(runtime,{closed:false,provider:'feishu',diagnostic:()=>{},
  core:{store:{setOwner:()=>{}},command:async(_msg,cmd,args)=>{calls.push([cmd,args]);return{accepted:true};},
   receive:async()=>{throw new Error('model command reached the LLM');}},
  sessionContext:async()=>({create:{cwd:'E:/test'},scope:{workspaceId:'test'}})});
 const cfg={accountId:'default',ownerMode:'manual',ownerUserId:'allowed',dmPolicy:'allowlist',allowedUsers:['allowed'],allowGroups:false,groupPolicy:'allowlist',allowedGroups:[],requireMention:true,autoCollectGroups:false,inputMode:'inherit'};
 const msg={provider:'feishu',accountId:'default',conversationId:'chat',messageId:'event',userId:'allowed',kind:'dm',text:'/models'};
 const signal=new AbortController().signal;
 await runtime.receive(msg,cfg,{},signal);
 await runtime.receive({...msg,text:'/models p/beta'},cfg,{},signal);
 assert.deepEqual(await runtime.receive({...msg,userId:'intruder'},cfg,{},signal),{ignored:true});
 assert.deepEqual(calls,[['model',''],['model','p/beta']]);
});

test('ChannelCore forwards its command lifetime to the native model projection',async()=>{
 const stop=new AbortController(),seen=[],replies=[];
 const {controller}=host({projections:async(request,signal)=>{
  signal.throwIfAborted();seen.push({request,signal});return null;
 }});
 const message={provider:'feishu',text:'/model',messageId:'event'};
 const route={message,binding:{id:'binding',sessionId:'session-model'},receiptKey:'receipt-model',inboundMode:'queue'};
 const core={closed:false,controller,commandTasks:new Map(),configFile:{value:{}},
  router:{route:()=>route},archivedRecovery:{recover:async value=>value},
  bridge:{store:{command:(_key,_payload,request)=>({request}),finishCommand:()=>{}},
   reply:(_origin,body)=>replies.push(body)}};
 const result=await ChannelCore.prototype.command.call(core,message,'model','',{signal:stop.signal});
 assert.equal(result.accepted,true);
 assert.equal(seen[0].signal,stop.signal);
 assert.deepEqual(seen[0].request,{sessionId:'session-model'});
 assert.match(replies[0].text,/可选模型/);
});

test('Feishu /think is case-insensitive but sends the published canonical ID',async()=>{
 const {controller,writes}=host();
 for(const input of ['MAX','MaX',' max ','LoW','OFF']){
  assert.match(await channelModelCommand(controller,'s1','think',input),/已更新/);
 }
 assert.deepEqual(writes.map(row=>row.reasoningEffort),['max','max','max','low','off']);
 assert.match(await channelModelCommand(controller,'s1','think','Ultra'),/不可用/);
 assert.equal(writes.length,5);
});

test('model switch retains a compatible effort and never carries unsupported IDs',async()=>{
 const altered={groups:[{id:'p',models:[
  {id:'source',reasoning:{efforts:[{id:'low',name:'Low'},{id:'high',name:'High'}]}},
  {id:'match',reasoning:{defaultEffort:'off',efforts:[{id:'off',name:'Off'},{id:'HIGH',name:'High'}]}},
  {id:'no-reasoning'},
  {id:'fallback',reasoning:{defaultEffort:'low',efforts:[{id:'low',name:'Low'}]}}
 ]}]};
 const selection={provider:'p',model:'source',reasoningEffort:'high'},writes=[];
 const controller={modelCatalog:async()=>altered,projections:async()=>({values:{modelSelection:{next:selection}}}),
   selectModel:async value=>{writes.push(value);return{selected:value};}};
 await channelModelCommand(controller,'s','model','p/match');
 await channelModelCommand(controller,'s','model','p/no-reasoning');
 await channelModelCommand(controller,'s','model','p/fallback');
 assert.equal(writes[0].reasoningEffort,'HIGH');
 assert.equal('reasoningEffort' in writes[1],false);
 assert.equal(writes[2].reasoningEffort,'low');
});

test('Feishu command failures are captured by channel diagnostics',async()=>{
 const records=[],runtime=Object.create(ChannelRuntime.prototype);
 Object.assign(runtime,{closed:false,provider:'feishu',lastEventAt:null,diagnostic:(...args)=>records.push(args),
 core:{store:{setOwner(){}},command:async()=>{throw Object.assign(new Error('refused'),{code:'pending-input'});}},
 sessionContext:async()=>({create:{},scope:{workspaceId:'test'}})});
 const cfg={accountId:'test',ownerMode:'manual',ownerUserId:'owner',dmPolicy:'all',allowedUsers:['owner'],allowGroups:false,groupPolicy:'allowlist',allowedGroups:[],requireMention:false,autoCollectGroups:false,inputMode:'inherit'};
 await assert.rejects(runtime.receive({provider:'feishu',accountId:'test',kind:'dm',conversationId:'chat',userId:'owner',messageId:'id',text:'/new'},cfg,{},new AbortController().signal),{code:'pending-input'});
 assert(records.some(([level,event,detail])=>level==='error'&&event==='channel.receive-failed'&&detail.code==='pending-input'));
});
