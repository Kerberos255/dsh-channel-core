import { PassThrough } from 'node:stream';
import { checkAbort, boundedBytes, statusLabel } from 'dsh-channel-core/transport-utils';
import { renderProgressLines } from 'dsh-channel-core/progress-lines';
import { renderFooter } from '../../lib/footer.js';
import { createCardKitChannel, streamingCard } from './cardkit.js';
import { installStatusMenu } from './menu-status.js';
import { completedAskUserText } from '../../lib/answered-question.js';
import { groupAllowlistFor } from '../../lib/channel-runtime.js';
import { verifyQueuedImage } from '../../lib/outbound-image.js';
import { verifyQueuedFile } from '../../lib/outbound-file.js';

const imageExtension=head=>{
  if(head.length>=12&&head.toString('latin1',0,4)==='RIFF'&&head.toString('latin1',8,12)==='WEBP')return 'webp';
  if(head.length>=8&&head[0]===0x89&&head.toString('latin1',1,4)==='PNG')return 'png';
  if(head.length>=3&&head[0]===0xff&&head[1]===0xd8&&head[2]===0xff)return 'jpg';
  if(head.length>=6&&head.toString('latin1',0,3)==='GIF')return 'gif';
  return null;
};
// Feishu image resources carry no file name and the bytes keep their original
// format (WebP screenshots, JPEG photos), so the stored name follows the bytes.
async function sniffImage(stream){
  const head=await new Promise((resolve,reject)=>{
    let settled=false;
    const done=value=>{if(settled)return;settled=true;stream.off('readable',onReadable);stream.off('end',onEnd);stream.off('error',onError);resolve(value);};
    const onReadable=()=>{const chunk=stream.read(16);if(chunk&&chunk.length)done(chunk);};
    const onEnd=()=>done(Buffer.alloc(0));
    const onError=error=>{if(settled)return;settled=true;stream.off('readable',onReadable);stream.off('end',onEnd);stream.off('error',onError);reject(error);};
    stream.on('readable',onReadable);stream.once('end',onEnd);stream.once('error',onError);
    onReadable();
    if(stream.readableEnded)done(Buffer.alloc(0));
  });
  const extension=imageExtension(head),data=new PassThrough();
  if(head.length)data.write(head);
  stream.pipe(data);
  return {name:`image.${extension??'png'}`,data};
}

export function normalize(message,config){
  return {provider:'feishu',accountId:config.accountId,conversationId:message.chatId,userId:message.senderId,messageId:message.messageId,
    ...(message.threadId?{threadId:message.threadId}:{}),...(message.replyToMessageId?{replyTo:message.replyToMessageId}:{}),
    kind:message.chatType==='p2p'?'dm':message.threadId?'thread':'group',text:message.content??'',attachments:[],resources:message.resources??[],
    timestamp:Math.trunc(message.createTime??Date.now()),mentionedBot:!!message.mentionedBot};
}
const CARD_TEXT_BYTES=9000;
const CARD_JSON_BYTES=24000;
const byteLength=text=>Buffer.byteLength(String(text??''),'utf8');

/** Byte-bounded, Unicode-safe card splitting; preserve code fences across cards. */
export function splitFeishuMarkdown(value,maxBytes=CARD_TEXT_BYTES){
  const text=String(value??'');
  if(!text)return ['本轮已完成。'];
  const chars=Array.from(text),chunks=[];
  let start=0,fence='';
  while(start<chars.length){
    const prefix=fence?'\x60\x60\x60'+fence+'\n':'';
    const limit=maxBytes-byteLength(prefix)-96;
    if(limit<100)throw new Error('feishu-card-budget-too-small');
    let end=start,length=0,lastNewline=-1;
    while(end<chars.length&&end-start<6000){
      const size=byteLength(chars[end]);
      if(length+size>limit)break;
      length+=size;
      if(chars[end]==='\n')lastNewline=end;
      end++;
    }
    if(end===start)throw new Error('feishu-character-exceeds-card-budget');
    if(end<chars.length&&lastNewline>start+(end-start)/2)end=lastNewline+1;
    const segment=chars.slice(start,end).join('');
    for(const match of segment.matchAll(/(?:^|\n)\x60\x60\x60([^\n]*)/g))
      fence=fence?'':match[1].trim().slice(0,48)||' ';
    chunks.push(prefix+segment+(fence?'\n\x60\x60\x60':''));
    start=end;
  }
  return chunks;
}
function tailWithinBytes(input,maxBytes){
  const chars=Array.from(String(input));let total=0,start=chars.length;
  while(start>0&&total+byteLength(chars[start-1])<=maxBytes)total+=byteLength(chars[--start]);
  return {text:chars.slice(start).join(''),truncated:start>0};
}
const safeAgent=value=>{
  const clean=String(value??'').replace(/[\r\n\x00-\x1f\x7f]/g,'').trim().slice(0,48);
  return clean||'Agent';
};
// A model's channel_send confirms one outbound delivery, not the Turn's end.
const title=body=>safeAgent(body.agentName)+' · '+(body.processSnapshot?'阶段记录':body.channelSend===true&&body.final&&body.status==='completed'?'已发送':statusLabel(body.status))+(body.partCount>1?' · '+body.partIndex+'/'+body.partCount:'');
const wrapCard=(body,elements)=>({
  schema:'2.0',config:{wide_screen_mode:true,update_multi:true},
  header:{title:{tag:'plain_text',content:title(body)},template:body.status==='failed'?'red':body.final&&!body.processSnapshot?(body.channelSend===true?'turquoise':'green'):'blue'},
  body:{elements},
});

const isToolLine=text=>/^(?:✅|❌|⏳) /.test(text);
export function formatProgressRows(rows){
  return rows.map((text,index)=>index===0?text:
    (isToolLine(rows[index-1])&&isToolLine(text)?'\n':'\n\n')+text).join('');
}
export function card(body,actions=[],options){
  const isProgress=body.final!==true&&options?.mode==='progress';
  const lines=isProgress?renderProgressLines(body,{...options.progress,feishuLayout:true,reasoningMaxChars:7000}):[];
  // Never use body.text as a progress fallback: it can contain a transient draft.
  const fallback=isProgress?(statusLabel(body.status)||'正在处理…'):(body.text||statusLabel(body.status));
  const content=String(lines.length?formatProgressRows(lines):fallback).slice(0,7500);
  if(body.processSnapshot)return draftCard({...body,text:'',drafts:[],publicDrafts:[content]});
  const elements=[{tag:'markdown',content},
    ...actions.map(action=>({tag:'button',text:{tag:'plain_text',content:action.label.slice(0,80)},type:'default',behaviors:[{type:'callback',value:{dsh:action.token}}]}))];
  // Historical process snapshots must never inherit Ask User controls.
  if(body.ui&&!body.processSnapshot){
    const ui=body.ui;
    const fields=[];
    if(ui.multi&&ui.options.length)fields.push({
      tag:'multi_select_static',name:'ask_choices',required:false,
      placeholder:{tag:'plain_text',content:'请选择一项或多项'},
      options:ui.options.map(option=>({text:{tag:'plain_text',content:option.label.slice(0,80)},value:option.value}))
    });
    fields.push({tag:'input',name:'ask_custom',input_type:'multiline_text',required:!ui.multi,
      label:{tag:'plain_text',content:ui.multi?'补充说明或其他回答（可选）':'其他回答'},
      placeholder:{tag:'plain_text',content:'选项都不合适？直接在这里输入'},
      max_length:1000});
    fields.push({tag:'button',name:'ask_submit',type:'primary',form_action_type:'submit',
      text:{tag:'plain_text',content:ui.multi?'确认选择':'提交自定义回答'},
      behaviors:[{type:'callback',value:{dsh:ui.multi?ui.submitToken:ui.customToken}}]});
    elements.push({tag:'form',name:'ask_form',elements:fields});
  }
  // A footer belongs to a completed card, not an in-flight draft.
  // Keep styling Feishu-specific; shared renderFooter returns plain text.
  if(body.final===true&&body.footerText){
    const safe=String(body.footerText).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    elements.push({tag:'hr'});
    elements.push({tag:'markdown',content:"<font color='grey'>"+safe+'</font>',text_size:'notation'});
  }
  return wrapCard(body,elements);
}

/** Independent final draft card: the full answer is never placed in this card. */
/** Keep genuine chronological reasoning while hiding answer-only repeats. */
export function distinctReasoning(drafts,answer=''){
  const normalize=value=>String(value??'').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
  const reference=normalize(answer),grams=new Set();
  for(let i=0;i+3<=reference.length;i++)grams.add(reference.slice(i,i+3));
  return (drafts??[]).map(raw=>String(raw??'').split(/\n\s*\n/).filter(paragraph=>{
    const line=normalize(paragraph);
    if(!reference)return true;
    if(line&&reference.includes(line))return false;
    if(line.length<36)return true;
    let matched=0,total=0;
    for(let i=0;i+3<=line.length;i++){total++;if(grams.has(line.slice(i,i+3)))matched++;}
    return !total||matched/total<0.88;
  }).join('\n\n').trim()).filter(Boolean);
}
export function processEntries(body){
  const thoughts=distinctReasoning(body.drafts,body.text).map(text=>'💭 '+text);
  const publicDrafts=distinctReasoning(body.publicDrafts,body.text).map(text=>'📝 '+text);
  return [...thoughts,...publicDrafts];
}
export function draftCard(body){
  const entries=processEntries(body);
  const raw=entries.join('\n\n');
  const visible=tailWithinBytes(raw,7000);
  const content=(visible.truncated||body.draftsTruncated?'…（较早过程已省略）\n':'')+visible.text;
  return wrapCard({...body,partCount:undefined},[{
    tag:'collapsible_panel',expanded:false,
    header:{title:{tag:'plain_text',content:'📝 阶段记录'},vertical_align:'center',
      icon:{tag:'standard_icon',token:'down-small-ccm_outlined',size:'16px 16px'},icon_position:'right',icon_expanded_angle:-180},
    border:{color:'grey',corner_radius:'5px'},vertical_spacing:'8px',padding:'8px 8px 8px 8px',
    elements:[{tag:'markdown',content,text_size:'notation'}],
  }]);
}
const withinBudget=payload=>byteLength(JSON.stringify(payload))<=CARD_JSON_BYTES;

/** Keep every byte of the final answer; further split any JSON-escaped outlier. */
export function finalCards(body,options){
  let parts=splitFeishuMarkdown(body.text);
  while(true){
    const cards=parts.map((text,i)=>card({...body,text,footerText:i===parts.length-1?body.footerText:'',final:true,partIndex:i+1,partCount:parts.length},[],options));
    if(cards.every(withinBudget))return cards;
    const next=parts.flatMap((text,i)=>withinBudget(cards[i])?[text]:splitFeishuMarkdown(text,Math.max(1500,Math.floor(byteLength(text)/2))));
    if(next.length===parts.length)throw new Error('feishu-card-payload-too-large');
    parts=next;
  }
}
/**
 * CardKit finalization is an in-place edit, never a new IM message. If the
 * settings or update call fails, retry once with a new monotonically increasing
 * sequence; this cannot duplicate a message in the chat.
 */
export async function finalizeCardKitMessage(kitApi,record,payload){
 // A full-card update can confirm final text, but not the remote streaming flag.
 const completed={...payload,config:{...payload.config,streaming_mode:false}};
 let closeError;
 for(let attempt=0;attempt<2;attempt++){
  try{await kitApi.close(record);closeError=null;break;}
  catch(error){closeError=error;}
 }
 for(let attempt=0;attempt<2;attempt++){
  try{
   await kitApi.update(record,completed);
   return {finalContentUpdated:true,streamClosed:!closeError,closeError};
  }catch(error){
   if(attempt===1){
    const failure=new Error('feishu-cardkit-final-update-failed',{cause:error});
    failure.code=error?.code??'feishu-cardkit-final-update-failed';
    failure.closeError=closeError;
    throw failure;
   }
  }
 }
}
export async function createTransport({config,credentials,signal,receive,state,diagnostic,action,host,menuStatus},sdkOverride){
  // Legacy IM card.patch has a much lower safe update frequency than CardKit.
  const patchThrottleMs=Math.max(1200,config.throttleMs);
  const sdk=sdkOverride??await import('@larksuiteoapi/node-sdk');
  const silent=Object.fromEntries(['error','warn','info','debug','trace'].map(name=>[name,()=>{}]));
  const http=sdk.defaultHttpInstance?{
    request:options=>sdk.defaultHttpInstance.request({...options,timeout:15000,signal}),
    ...Object.fromEntries(['get','delete','head','options'].map(method=>[method,(url,options)=>sdk.defaultHttpInstance[method](url,{...options,timeout:15000,signal})])),
    ...Object.fromEntries(['post','put','patch'].map(method=>[method,(url,data,options)=>sdk.defaultHttpInstance[method](url,data,{...options,timeout:15000,signal})])),
  }:undefined;
  const channel=sdk.createLarkChannel({appId:config.appId,appSecret:credentials[0],domain:config.domain==='lark'?sdk.Domain.Lark:sdk.Domain.Feishu,source:'dsh-channel-feishu',logger:silent,includeRawEvent:true,handshakeTimeoutMs:15000,
    // The SDK otherwise leaves ping liveness disabled: a half-open socket can
    // look connected forever after the network or proxy disappears.
    wsConfig:{pingTimeout:60},
    ...(http?{httpInstance:http}:{}),
    // The SDK must admit DMs for first-dm ownership; ChannelRuntime enforces user permissions.
    policy:{dmMode:'all',dmAllowlist:config.allowedUsers,groupAllowlist:groupAllowlistFor(config),requireMention:config.requireMention,respondToMentionAll:false},
    safety:{chatQueue:{enabled:false},batch:{text:{delayMs:0,longDelayMs:0},media:{delayMs:0}},staleMessageWindowMs:300000},outbound:{streamThrottleMs:patchThrottleMs,textChunkLimit:6000,retry:{maxAttempts:1}}});
  installStatusMenu(channel,{onStatus:menuStatus,signal,state});
  const runtimeMetrics=new Map();
  async function presentation(body,force=false){
    const sessionId=body.sessionId,previous=sessionId?runtimeMetrics.get(sessionId):null;
    let metrics=previous?.value??{};
    if(body.final===true&&sessionId&&host?.runtimeMetrics&&(force||!previous||Date.now()-previous.at>=6000)){
      try{
        const fresh=await host.runtimeMetrics(sessionId);
        if(fresh&&typeof fresh==='object'){metrics=fresh;runtimeMetrics.set(sessionId,{at:Date.now(),value:fresh});}
        if(runtimeMetrics.size>256)runtimeMetrics.delete(runtimeMetrics.keys().next().value);
      }catch{/* Missing session metrics must not interrupt card delivery. */}
    }
    let role=body.agentName||metrics.agentName;
    if(!role)try{role=host?.defaultAgentName?.();}catch{}
    const footerText=body.final===true?renderFooter(config.streaming.footer,body,metrics):'';
    return {...body,agentName:role||'Agent',footerText};
  }
  const progress=new Map(),presented=new Map(),kitRecords=new Map(),questionCards=new Map(),questionCardsByMessage=new Map(),questionContexts=new Map(),disposers=[];
  // Do not silently evict an active stream or unanswered Ask User card.
  // Refuse excess new cards instead of leaking unbounded remote state.
  const CARD_STATE_LIMIT=512, CARD_STATE_TTL_MS=24*60*60*1000, QUESTION_HISTORY_LIMIT=200;
  // A 24-hour-inactive card without a queued operation is abandoned, even
  // when its last known stream-close ACK was lost. Its card ID is never reused.
  const cardTouched=new Map();
  const stillReferenced=id=>[progress,presented,kitRecords,questionCards,questionContexts].some(map=>map.has(id));
  const untouchIfEmpty=id=>{if(!stillReferenced(id))cardTouched.delete(id);};
  const discardCardState=id=>{
    progress.delete(id);presented.delete(id);kitRecords.delete(id);
    questionCards.delete(id);questionContexts.delete(id);cardTouched.delete(id);
    for(const [messageId,record] of questionCardsByMessage)
      if(record.key===id)questionCardsByMessage.delete(messageId);
  };
  const pruneCardState=()=>{
    const now=Date.now();
    for(const [id,at] of cardTouched){
      if(!stillReferenced(id)){cardTouched.delete(id);continue;}
      // Native Ask User tokens have a shorter lifetime than this TTL; a card
      // untouched for 24 hours with no active mutation is no longer live.
      if(now-at<CARD_STATE_TTL_MS || cardOps.has(id))continue;
      const abandonedStream=kitRecords.get(id);
      if(abandonedStream?.streaming&&kitApi)
        void kitApi.close(abandonedStream).catch(error=>
          cardNotice('过期卡片流式关闭失败：'+(error?.code??'unknown'),'stale-card-close'));
      discardCardState(id);
    }
  };
  const ensureCardCapacity=id=>{
    pruneCardState();
    for(const current of [progress,presented,kitRecords,questionCards,questionContexts])
      if(!current.has(id)&&current.size>=CARD_STATE_LIMIT){
        const failure=new Error('feishu-card-state-capacity');
        failure.code='feishu-card-state-capacity';
        failure.definitelyNotSent=true;
        throw failure;
      }
  };
  const trimQuestionHistory=()=>{
    for(const [messageId,record] of questionCardsByMessage){
      if(questionCardsByMessage.size<=QUESTION_HISTORY_LIMIT)break;
      // Do not evict an answerable card just to meet the history target.
      if(questionCards.get(record.key)===record&&!record.retireAttemptedAt)continue;
      questionCardsByMessage.delete(messageId);
      if(questionCards.get(record.key)===record)questionCards.delete(record.key);
      if(!questionCards.has(record.key)&&!progress.has(record.key)&&!kitRecords.has(record.key))
        questionContexts.delete(record.key);
      untouchIfEmpty(record.key);
    }
  };
  // Steer segmentation: generation guard plus the last payload a user actually saw.
  // One record per card segment owns its generation and its last visible payload,
  // so freezing, releasing and bounding the lifetime all happen in one place.
  const SEGMENT_LIMIT=200;
  const segments=new Map();
  // One freeze per card id at a time: CardKit sequences must stay ordered even
  // when two interjections arrive back to back.
  // Every remote mutation of one card shares this queue. While a request is
  // in flight, intermediate progress is replaced by one newest snapshot.
  const cardOps=new Map();
  const runCard=(id,task,{coalesce=false,terminal=false}={})=>{
    let entry=cardOps.get(id);
    if(!entry){entry={tail:Promise.resolve(),pending:null};cardOps.set(id,entry);}
    const enqueue=fn=>{
      const next=entry.tail.catch(()=>{}).then(fn);
      entry.tail=next;
      void next.catch(()=>{}).finally(()=>{
        if(entry.tail===next&&!entry.pending)cardOps.delete(id);
      });
      return next;
    };
    if(terminal&&entry.pending)entry.pending.task=null;
    if(coalesce){
      if(entry.pending){entry.pending.task=task;return entry.pending.promise;}
      const pending={task,promise:null};
      entry.pending=pending;
      pending.promise=enqueue(async()=>{
        if(entry.pending===pending)entry.pending=null;
        return pending.task?pending.task():{messageId:null};
      });
      return pending.promise;
    }
    return enqueue(task);
  };
  // An epoch must never repeat even after the segment map releases its key.
  let nextSegmentEpoch=0;
  const segmentOf=id=>{
    let segment=segments.get(id);
    if(!segment){
      segment={epoch:++nextSegmentEpoch,shown:null,at:Date.now()};
      segments.set(id,segment);
      trimSegments();
    }
    return segment;
  };
  const trimSegments=()=>{
    if(segments.size<=SEGMENT_LIMIT)return;
    const stale=[...segments.entries()].sort((a,b)=>a[1].at-b[1].at).slice(0,segments.size-SEGMENT_LIMIT);
    for(const [key] of stale)segments.delete(key);
  };
  const rememberShown=(id,payload)=>{
    const segment=segmentOf(id);
    segments.set(id,{epoch:segment.epoch,shown:payload,at:Date.now()});
    cardTouched.set(id,Date.now());
    trimSegments();
  };
  const bumpSegment=id=>{
    const segment=segmentOf(id);
    const epoch=++nextSegmentEpoch;
    segments.set(id,{epoch,shown:segment.shown,at:Date.now()});
    return epoch;
  };
  // A finished card no longer needs its snapshot: every view is released here.
  const releaseSegment=id=>{progress.delete(id);presented.delete(id);segments.delete(id);untouchIfEmpty(id);};
  // A completed Ask User button belongs to one specific bot-owned card.
  // Recall it only after the bridge has authenticated and accepted the answer.
  // If Feishu disallows recall (permission/retention policy), remove buttons
  // with a non-interactive card update instead of pretending it disappeared.
  const SAFE_CODE=/^[a-z]+(?:-[a-z]+){0,2}$/;
  // Card-level degradation stays out of the channel connection status: the text
  // is still shown to the user, but only a structured diagnostic is recorded.
  const cardNotice=(message,code)=>{diagnostic?.('warn','channel.card-degraded',{code:SAFE_CODE.test(String(code??''))?code:'unknown',state:'failed'});state(message,undefined,'card');};
  async function retireQuestionCard(messageId,conversationId,answered,reason){
    if(!messageId||!conversationId)return;
    const record=questionCardsByMessage.get(messageId);
    if(!record||record.conversationId!==conversationId)return;
    const id=record.key;
    try{
      const previous=JSON.parse(record.signature);
      const questionText=String(previous.body?.elements?.find(element=>element.tag==='markdown')?.content??'')
        .split(/\n\n文字(?:备用|回答)：\/answer /u)[0]
        .replace(/\n选好后点击“确认选择”。/gu,'');
      const title=String(previous.header?.title?.content??'Agent · 等待回答');
      const agentName=title.replace(/ · 等待回答$/u,'');
      const advanced=reason==='ASK_USER_ADVANCED';
      const nextFailed=reason==='ASK_USER_DELIVERY_FAILED'&&record.accepted;
      const inactive=typeof reason==='string'&&!advanced&&!nextFailed;
      const detail=reason==='ASK_USER_TIMEOUT'?'等待回答已超时':reason==='ASK_ABORTED'?'原任务已取消':'原回答请求已失效';
      const response=nextFailed?questionText+'\n\n✅ 本题已提交，但后续问题发送失败，请重新提问。':
        advanced?questionText+'\n\n✅ 本题已提交，请在下一张问题卡继续回答。':
        inactive?questionText+'\n\n⚠️ '+detail+'，请重新发起提问。':
        Array.isArray(answered)&&answered.length?completedAskUserText(answered):questionText+'\n\n✅ 已回答';
      const finished=card({agentName,status:inactive?'failed':'completed',text:response,final:true},[],config.streaming);
      finished.header.title.content=safeAgent(agentName)+(inactive?' · 已失效':' · 已回答');
      if(!withinBudget(finished))throw new Error('feishu-answer-card-too-large');
      await channel.updateCard(record.messageId,finished);
      questionCardsByMessage.delete(messageId);
      if(questionCards.get(id)?.messageId===messageId)questionCards.delete(id);
      if(!questionCards.has(id)&&!progress.has(id)&&!kitRecords.has(id))questionContexts.delete(id);
      untouchIfEmpty(id);
    }catch(error){
      record.retireAttemptedAt=Date.now();
      cardNotice('飞书问题卡更新失败：'+(error?.code??'api-error'),error?.code);
    }
  }
  const originalAction=action;
  action=async request=>{
    const outcome=await originalAction(request);
    if(outcome?.accepted&&outcome.completed){
      const active=questionCardsByMessage.get(request.messageId);
      if(active)active.accepted=true;
      // A successful selection must ACK without waiting for remote card recall.
      void retireQuestionCard(request.messageId,request.conversationId,outcome.answered)
        .catch(error=>cardNotice('飞书问题卡清理失败：'+(error?.code??'unknown'),error?.code));
    }
    return outcome;
  };

  let kitApi=null; // resolve lazily: rawClient can appear after channel.connect()
  let kitDisabled=false, kitDisabledUntil=0;
  let kitRetryAfter=0; // transient failures retry after a short cooldown
  const kitPermissionError=error=>{
    const code=Number(error?.code??error?.response?.data?.code);
    const status=Number(error?.status??error?.statusCode??error?.response?.status);
    const detail=String(error?.msg??error?.response?.data?.msg??error?.message??'');
    return status===403 || [99991672,99991676,99991679].includes(code) ||
      /permission|scope|forbidden|unauthorized|access.denied|权限不足|缺少.{0,8}权限|无权限|未授权/iu.test(detail);
  };
  const canAttemptCardKit=()=>{
    // Authorization may change without a DSH restart. The circuit is bounded.
    if(kitDisabled&&kitDisabledUntil&&Date.now()>=kitDisabledUntil){
      kitDisabled=false;kitDisabledUntil=0;
    }
    return !kitDisabled&&Date.now()>=kitRetryAfter;
  };
  const noteKitError=error=>{
    if(kitPermissionError(error)){
      kitDisabled=true;kitDisabledUntil=Date.now()+15*60*1000;
      cardNotice('CardKit 缺少权限，暂时使用兼容卡片；授权恢复后自动重试','card-permission');
    }else kitRetryAfter=Date.now()+120000;
  };
  const key=origin=>JSON.stringify([origin.conversationId,origin.threadId??'',origin.messageId]);
  const sendOptions=origin=>({replyTo:origin.messageId,replyInThread:!!origin.threadId});
  disposers.push(channel.on('message',async message=>{
    if(signal.aborted)return;
    const origin=normalize(message,config);
    try{await receive(origin);}
    catch(error){
      state('消息处理失败：'+(error?.code??'请查看 DSH 日志'));
      await present(origin,{text:'消息未被接收，请查看渠道设置与 DSH 日志。',status:'failed',final:true}).catch(()=>{});
      progress.delete(key(origin));presented.delete(key(origin));
    }
  }));
  disposers.push(channel.on('cardAction',async event=>{
    const token=event?.action?.value?.dsh;
    if(signal.aborted)return {toast:{type:'error',content:'渠道正在重连，请稍后重试。'}};
    if(typeof token!=='string'||!token)return {toast:{type:'error',content:'按钮缺少有效操作信息，请重新发起提问。'}};
    try{
      // The channel SDK exposes form_value only on the opted-in raw event.
      // Do not log raw payloads: they may contain freeform user answers.
      const form=event.raw?.action?.form_value??event.action?.form_value;
      const selectedValues=form?.ask_choices;
      const customText=form?.ask_custom;
      const outcome=await action({token,userId:event.operator?.openId,conversationId:event.chatId,
        threadId:event.threadId,messageId:event.messageId,
        ...(Array.isArray(selectedValues)?{selectedValues}:{}),
        ...(typeof customText==='string'?{customText}:{}),
        values:event.action?.option?[event.action.option]:undefined});
      return outcome?.nextQuestionDelivered===false?
        {toast:{type:'error',content:'本题已提交，但下一题发送失败，请重新发起提问。'}}:
        {toast:{type:'success',content:outcome?.completed?'已收到回答':'已记录选择'}};
    }catch(error){
      if(error?.code==='stale-interaction'){
        // A callback from an older rendering must not invalidate a newer card.
        const record=questionCardsByMessage.get(event.messageId);
        if(record?.signature.includes(JSON.stringify(token).slice(1,-1)))
          void retireQuestionCard(event.messageId,event.chatId,undefined,
            questionCards.get(record.key)?.messageId!==event.messageId?'ASK_USER_ADVANCED':
              record.accepted?undefined:'ASK_USER_INVALIDATED');
      }
      const content=error?.code==='stale-interaction'?'这张问题卡已处理或失效，请在最新问题卡继续回答。':
        error?.code==='interaction-actor-mismatch'?'请使用发起提问的原账号回答。':'回答未提交，请重新选择或用文字回答。';
      return {toast:{type:'error',content}};
    }
  }));
  disposers.push(channel.on('error',error=>state('渠道错误：'+error.code)));
  disposers.push(channel.on('reconnecting',()=>state('渠道正在重连…',false)));
  disposers.push(channel.on('reconnected',()=>state('渠道已重新连接',true)));
  async function presentPayloadNow(origin,payload,{recreateMissing=true,streaming=false,final=false}={},epoch=segmentOf(key(origin)).epoch){
    checkAbort(signal);
    if(!withinBudget(payload))throw Object.assign(new Error('feishu-card-payload-too-large'),{definitelyNotSent:true});
    const id=key(origin),signature=JSON.stringify(payload);
    const stale=()=>segmentOf(id).epoch!==epoch;
    if(stale())return {messageId:null};
    ensureCardCapacity(id);
    if(streaming&&!kitApi&&config.streaming.cardEngine==='cardkit'&&canAttemptCardKit()){
      kitApi=createCardKitChannel(channel);
      if(!kitApi){kitDisabled=true;cardNotice('CardKit SDK 接口不可用，已自动使用兼容卡片','sdk-unavailable');}
    }
    const existing=progress.get(id);
    if(existing&&presented.get(id)===signature)return {messageId:existing};
    const record=kitRecords.get(id);
    if(record){
      // CardKit-linked IM messages must be edited through CardKit, not
      // through the legacy IM patch API. One serial sequence owns all updates.
      try{
      if(streaming&&record.streaming){
        if(kitDisabled&&kitDisabledUntil>Date.now())return {messageId:record.messageId};
        if(stale())return {messageId:record.messageId};
        const next=streamingCard(payload);
        const structure=JSON.stringify({header:next.header,extra:next.body.elements.slice(1)});
        if(record.structural!==structure)await kitApi.update(record,next);
        else await kitApi.text(record,next.body.elements[0].content);
        if(stale())return {messageId:record.messageId};
      }else{
        if(stale())return {messageId:record.messageId};
        const outcome=await finalizeCardKitMessage(kitApi,record,payload);
        if(!outcome.streamClosed){
          noteKitError(outcome.closeError);
          cardNotice('CardKit 最终正文已更新，但流式关闭未确认，请检查客户端动画',
            'stream-close-unconfirmed');
        }
        if(stale())return {messageId:record.messageId};
        kitRecords.delete(id);
      }
      rememberShown(id,payload);
      presented.set(id,signature);
      if(final)releaseSegment(id);
      return {messageId:record.messageId};
      }catch(error){noteKitError(error);throw error;}
    }
    if(existing){
      try{
        if(stale())return {messageId:existing};
        // Patch progress is a best-effort snapshot, never a terminal delivery.
        // Skip too-early intermediate edits instead of delaying a queued final.
        // This also protects an in-flight CardKit->Patch fallback: the bridge
        // may still have a 300ms timer outstanding from before the downgrade.
        if(streaming&&!final&&Date.now()-(cardTouched.get(id)??0)<patchThrottleMs)
          return {messageId:existing};
        await channel.updateCard(existing,payload);
        if(stale())return {messageId:existing};
        rememberShown(id,payload);
        presented.set(id,signature);
        if(final)releaseSegment(id);
        return {messageId:existing};
      }catch(error){
        if(error?.status!==404&&error?.statusCode!==404)throw error;
        if(stale())return {messageId:existing};
        progress.delete(id);presented.delete(id);
        cardNotice('原进度卡片不存在，'+(recreateMissing?'重新发送卡片':'已跳过折叠思考卡'),'card-missing');
        if(!recreateMissing)return {messageId:null};
      }
    }
    if(streaming&&kitApi&&canAttemptCardKit()){
      try{
        if(stale())return {messageId:null};
        const created=await kitApi.create(origin,payload);
        if(stale()){
          // A stale reply may already be visible: do not resurrect the old Map.
          let closed=false;
          for(let attempt=0;attempt<2&&!closed;attempt++){
            try{await kitApi.close(created);closed=true;}catch{}
          }
          if(!closed)cardNotice('切段后卡片流式态关闭失败','stale-card-close');
          return {messageId:created.messageId};
        }
        kitRecords.set(id,created);
        rememberShown(id,payload);
        progress.set(id,created.messageId);presented.set(id,signature);
        if(final)releaseSegment(id);
        return {messageId:created.messageId};
      }catch(error){
        // Fallback is safe only when card.create failed BEFORE any IM send.
        if(!error.cardKitFallbackSafe)throw error;
        // Safe fallback: no IM message was attempted. Transient failures cool down.
        noteKitError(error);
        cardNotice('CardKit 创建失败，已回退兼容卡片：'+(error.code??'api-unavailable'),error?.code);
      }
    }
    checkAbort(signal);
    if(stale())return {messageId:null};
    const sent=await channel.send(origin.conversationId,{card:payload},sendOptions(origin));
    if(stale())return sent;
    rememberShown(id,payload);
    progress.set(id,sent.messageId);presented.set(id,signature);
    if(final)releaseSegment(id);
    return sent;
  }
  /** Freeze the card a steered Turn was using, so the next segment opens a new card. */
  const freezePayload=payload=>{
    if(!payload||typeof payload!=='object')return null;
    const next=JSON.parse(JSON.stringify(payload));
    const title=next.header?.title;
    if(title&&typeof title.content==='string'&&!title.content.includes('已切换至新消息'))title.content=title.content+' · 已切换至新消息';
    const first=next.body?.elements?.[0];
    if(first&&typeof first.content==='string')first.content=first.content+'\n\n⏸ 后续内容见下方';
    return next;
  };
  function cutProgress(options={}){
    if(!options.previousOrigin)return Promise.resolve({frozen:false});
    const id=key(options.previousOrigin);
    // Invalidate in-flight snapshots before entering the same per-card queue.
    const epoch=bumpSegment(id);
    return runCard(id,()=>freezeSegment(options,epoch),{terminal:true});
  }
  async function freezeSegment({previousOrigin}={},epoch){
    if(!previousOrigin)return {frozen:false};
    const startedAt=Date.now();
    const report=(state,code)=>diagnostic?.('info','channel.steer-cut',{state,code,durationMs:Date.now()-startedAt});
    const id=key(previousOrigin);
    // cutProgress invalidated old snapshots synchronously before queuing.
    const record=kitRecords.get(id);
    const cardMessageId=progress.get(id); // Robot-issued progress card, never the incoming user message.
    const frozen=freezePayload(segmentOf(id).shown);
    progress.delete(id);presented.delete(id);
    if(!record){
      let patched=false;
      if(frozen&&cardMessageId){
        try{await channel.updateCard(cardMessageId,frozen);patched=true;}
        catch(error){
          cardNotice('旧兼容卡片封版失败：'+(error?.code??'unknown'),error?.code);
          report('failed','patch-error');
          return {frozen:false,closed:false,synthetic:true};
        }
      }
      if(segmentOf(id).epoch===epoch)segments.delete(id);
      report('ok',patched?'patched':'empty');
      return {frozen:patched,synthetic:true};
    }
    let closed=false;
    try{await kitApi.close(record);closed=true;}
    catch(error){noteKitError(error);cardNotice('原卡片停止流式失败：'+(error?.code??'unknown'),error?.code);}
    if(frozen)await kitApi.update(record,frozen).catch(error=>{
      noteKitError(error);
      cardNotice('原卡片封版失败：'+(error?.code??'unknown'),error?.code);
    });
    // The old segment was abandoned: never let its state occupy a live slot.
    kitRecords.delete(id);
    untouchIfEmpty(id);
    if(segmentOf(id).epoch===epoch)segments.delete(id);
    report('ok',!frozen?'empty':closed?'frozen':'frozen-unclosed');
    return {frozen:!!frozen,closed};
  }
  const present=async(origin,body,actions=[],options)=>{
    const epoch=segmentOf(key(origin)).epoch;
    const formatted=await presentation(body);
    const payload=card(formatted,actions,options);
    return runCard(key(origin),()=>presentPayloadNow(origin,payload,{streaming:(options?.mode==='progress'||options?.mode==='partial')&&!actions.length&&body.final!==true,final:body.final===true},epoch),{coalesce:body.final!==true,terminal:body.final===true});
  };
  const connectionHealth=()=>{
    // Use the SDK's actual WebSocket readyState rather than message activity.
    // An idle conversation must never be mistaken for a dead connection.
    const status=channel.getConnectionStatus?.();
    return {ready:status?.state==='connected',recovering:status?.state==='connecting'||status?.state==='reconnecting',
      terminal:false,code:status?.state==='failed'?'feishu-sdk-failed':null};
  };
  let closing;const close=()=>closing??=(async()=>{signal.removeEventListener('abort',onAbort);disposers.splice(0).forEach(dispose=>dispose());const incompleteHandshake=channel.connected!==true;
    try{await channel.disconnect();}finally{
      // LarkChannel.disconnect() is a no-op before the first successful login.
      // Clean up a failed handshake's WSClient so it cannot retry in the background
      // after a replacement channel takes ownership.
      if(incompleteHandshake)try{channel.rawWsClient?.close?.({force:true});}catch{}
    }
    progress.clear();presented.clear();kitRecords.clear();questionCards.clear();questionCardsByMessage.clear();questionContexts.clear();cardOps.clear();})();
  const onAbort=()=>{void close().catch(()=>{});};signal.addEventListener('abort',onAbort,{once:true});
  return {
    // Bridge reads this on each new timer, so CardKit failure immediately
    // raises Patch's cadence without slowing healthy CardKit streams.
    get throttleMs(){return config.streaming.cardEngine==='cardkit'&&canAttemptCardKit()
      ?config.throttleMs:patchThrottleMs;},
    coalesceProgress:true,
    showNarration:config.streaming.mode==='progress'&&config.streaming.progress.narration,
    showPublicDrafts:config.streaming.mode==='progress'&&config.streaming.progress.draft,
    start:()=>channel.connect(),
    health:connectionHealth,
    details:()=>({feishuCardEngine:kitRecords.size?'CardKit':kitDisabled?'兼容模式（CardKit 权限或接口限制）':Date.now()<kitRetryAfter?'兼容模式（CardKit 冷却中）':config.streaming.cardEngine==='patch'?'兼容模式':'CardKit 待首次流式创建'}),
    cutProgress,
    close,
    progress:config.streaming.mode!=='off'?(origin,body)=>present(origin,body,[],config.streaming):undefined,
    async send(origin,body){return runCard(key(origin),async()=>{
      const id=key(origin);
      let preserveRetryState=false;
      try{
      if(body.filePath){
        const {filePath,fileName}=verifyQueuedFile(body);
        return channel.send(origin.conversationId,{file:{source:filePath,fileName}},sendOptions(origin));
      }
      if(body.imagePath){
        const file=verifyQueuedImage(body);
        // The Channel SDK uploads media first and sends a native image message.
        // No draft/card message is created for a proactive image.
        return channel.send(origin.conversationId,{image:{source:file}},sendOptions(origin));
      }
      if(body.feishuStatusCard){
        if(body.feishuStatusCard.schema!=='2.0'||!withinBudget(body.feishuStatusCard))
          throw new Error('feishu-status-card-invalid');
        return channel.send(origin.conversationId,{card:body.feishuStatusCard},sendOptions(origin));
      }
      // Group process cards retain public drafts only; never unreviewed reasoning.
      const safeBody=origin.kind==='dm'?body:{...body,drafts:[],draftsTruncated:false,
        publicDrafts:config.streaming.mode==='progress'&&config.streaming.progress.draft?body.publicDrafts:[]};
      const finished=await presentation({...safeBody,final:true},true);
      const hasDrafts=['dm','group','thread'].includes(origin.kind)&&config.streaming.mode==='progress'
        &&!questionCards.has(key(origin))&&progress.has(key(origin))&&processEntries(finished).length>0;
      // Only retain a collapsed reasoning card if content remains after answer overlap removal.
      // The final answer is never placed inside that same card.
      // Prepare and validate all answer cards before mutating the progress card.
      const cards=finalCards(finished,config.streaming);
      // Confirm answer delivery before converting the old progress message
      // into a retained thought card. A failed thought-card patch must never
      // suppress an otherwise successful final response.
      let result;
      for(let i=0;i<cards.length;i++){
        checkAbort(signal);
        if(i===0&&!hasDrafts)result=await presentPayloadNow(origin,cards[i],{final:true});
        else{
          const sent=await channel.send(origin.conversationId,{card:cards[i]},sendOptions(origin));
          result??=sent;
        }
      }
      if(hasDrafts){
        try{await presentPayloadNow(origin,draftCard(finished),{recreateMissing:false});}
        catch(error){cardNotice('飞书最终答复已发送，但折叠思考卡更新失败：'+(error?.code??'unknown'),error?.code);}
      }
      const pendingQuestion=questionCards.get(id);
      if(pendingQuestion)await retireQuestionCard(pendingQuestion.messageId,origin.conversationId,undefined,
        pendingQuestion.accepted?undefined:'ASK_USER_INVALIDATED');
      return result;
      }catch(error){
        // A confirmed no-send failure may safely retry against the same state.
        preserveRetryState=error?.definitelyNotSent===true;
        throw error;
      }finally{
        if(!preserveRetryState){
          progress.delete(id);presented.delete(id);kitRecords.delete(id);
          questionContexts.delete(id);segments.delete(id);
          untouchIfEmpty(id);
        }
      }
    },{terminal:true});},
    questionAccepted(origin,messageId){
      const record=questionCardsByMessage.get(messageId);
      if(record?.conversationId===origin.conversationId)record.accepted=true;
    },
    async questionClosed(origin,messageId,reason){
      const id=key(origin);
      await retireQuestionCard(messageId,origin.conversationId,undefined,reason);
      if(!questionCards.has(id)&&!progress.has(id)&&!kitRecords.has(id)){
        questionContexts.delete(id);
        untouchIfEmpty(id);
      }
    },
    async question(origin,body,actions){return runCard(key(origin),async()=>{
      const id=key(origin),context=String(body.context??''),previous=questionContexts.get(id)??'';
      const hadContext=questionContexts.has(id),oldTouched=cardTouched.get(id);
      ensureCardCapacity(id);
      const added=context.startsWith(previous)?context.slice(previous.length).trimStart():context;
      const hasProgress=progress.has(id);
      // An Ask User card must never replace the visible public text/draft
      // progress card. Freeze the original first, then send a separate button
      // card. CardKit streaming has to be closed before the old card is frozen.
      if(hasProgress){
        if(added){
          const formatted=await presentation({...body,ui:undefined,status:'generating',final:true,processSnapshot:true});
          const parts=splitFeishuMarkdown(added,6000);
          const payload=card({...formatted,text:parts[0],partIndex:1,partCount:parts.length},[],config.streaming);
          const saved=await presentPayloadNow(origin,payload,{recreateMissing:false});
          if(!saved.messageId)await channel.send(origin.conversationId,{card:payload},sendOptions(origin));
          for(let i=1;i<parts.length;i++){
            const extra=card({...formatted,text:parts[i],partIndex:i+1,partCount:parts.length},[],config.streaming);
            if(!withinBudget(extra))throw new Error('feishu-card-payload-too-large');
            await channel.send(origin.conversationId,{card:extra},sendOptions(origin));
          }
        }else{
          const record=kitRecords.get(id);
          if(record)try{await kitApi.close(record);}catch(error){noteKitError(error);throw error;}
        }
        progress.delete(id);presented.delete(id);kitRecords.delete(id);
      }else if(added){
        const formatted=await presentation({...body,ui:undefined,status:'generating',final:true,processSnapshot:true});
        const parts=splitFeishuMarkdown(added,6000);
        for(let i=0;i<parts.length;i++){
          const payload=card({...formatted,text:parts[i],partIndex:i+1,partCount:parts.length},[],config.streaming);
          if(!withinBudget(payload))throw new Error('feishu-card-payload-too-large');
          await channel.send(origin.conversationId,{card:payload},sendOptions(origin));
        }
      }
      questionContexts.set(id,context);
      cardTouched.set(id,Date.now());
      try{
      const payload=card(await presentation(body),actions);
      if(!withinBudget(payload))throw new Error('feishu-card-payload-too-large');
      const signature=JSON.stringify(payload),prior=questionCards.get(id);
      if(prior?.signature===signature)return {messageId:prior.messageId};
      // Give each question a distinct card. Replacing the previous card in place
      // lets cached mobile views submit old form tokens against the next step.
      const sent=await channel.send(origin.conversationId,{card:payload},sendOptions(origin));
      if(sent?.messageId){
        const record={key:id,conversationId:origin.conversationId,messageId:sent.messageId,signature};
        questionCards.set(id,record);
        questionCardsByMessage.set(sent.messageId,record);
        cardTouched.set(id,Date.now());
        // The new question stays usable even when retiring the old card fails.
        if(prior&&prior.messageId!==sent.messageId)
          void retireQuestionCard(prior.messageId,origin.conversationId,undefined,'ASK_USER_ADVANCED');
        trimQuestionHistory();
      }
      return sent;
      }catch(error){
        // An unsent next question must not claim context advancement or
        // permanently consume a question-state slot.
        if(hadContext)questionContexts.set(id,previous);
        else questionContexts.delete(id);
        if(oldTouched===undefined)untouchIfEmpty(id);
        else cardTouched.set(id,oldTouched);
        throw error;
      }
    },{terminal:true});},
    async upload(message,sessionId,fileUploads,uploadSignal){
      if(!config.attachments)throw Object.assign(new Error('attachments-disabled'),{code:'attachments-disabled'});
      if(message.resources.length>16)throw new Error('too-many-attachments');
      const files=[];
      for(const resource of message.resources){
        checkAbort(uploadSignal);
        const response=await channel.rawClient.im.v1.messageResource.get({path:{message_id:message.messageId,file_key:resource.fileKey},params:{type:resource.type==='image'?'image':'file'}});
        let data=response.getReadableStream(),name=resource.fileName;
        if(!name&&resource.type==='image'){const sniffed=await sniffImage(data);data=sniffed.data;name=sniffed.name;}
        const uploaded=await fileUploads.uploadStream({sessionId,data:boundedBytes(data,config.maxAttachmentMB*1024*1024,uploadSignal),signal:uploadSignal,name:name??(resource.type==='image'?'image.png':'attachment')});
        files.push(uploaded);
      }
      return files;
    },
  };
}
