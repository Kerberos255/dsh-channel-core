import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { CoreStore } from './store.js';
import { IdentityRouter } from './routing.js';
import { Coordinator } from './coordinator.js';
import { CoreError } from './validation.js';
import { randomUUID } from 'node:crypto';
import { ConfigFile, configPath,validateConfig } from './config.js';
import { ChannelBridge } from './bridge.js';
import { deliveryKey } from './delivery-store.js';
import path from 'node:path';
import { realpath,stat } from 'node:fs/promises';
import { configureRuntimeNetwork } from './runtime-network.js';
import { BindingManager } from './binding-manager.js';
import { isOwnerChannelSession, isGroupChannelSession } from './memory-access.js';
import { rotateTrustedDM, rotateTrustedSession } from './safe-rotate.js';
import { migrateChannelConfigs, registerChannelAdapters } from './channel-components.js';
import { ArchivedSessionRecovery } from './archived-session-recovery.js';
import { NewSessionMigration } from './new-session-migration.js';
import { SessionRotation } from './rotation.js';
import { channelModelCommand } from './channel-model-command.js';
import { ProactiveOutbound } from './proactive-outbound.js';
import { TaskNotifications } from './task-notifications.js';
import { installOutboundAgentTool } from './outbound-agent-tool.js';

/** User-facing summary of a /new migration. Never claims more than happened. */
function describeMigration(sessionId,outcome){
  const parts=[`已创建新会话：${sessionId}`];
  const migrated=outcome?.migrated??[],skipped=outcome?.skipped??[],failed=outcome?.failed??[],archived=outcome?.archived;
  if(migrated.length)parts.push(`已迁移 ${migrated.length} 个定时任务`);
  if(skipped.length)parts.push(`跳过 ${skipped.length} 个（${[...new Set(skipped.map(row=>row.reason))].join('、')}）`);
  if(failed.length)parts.push(`失败 ${failed.length} 个`);
  if(archived?.ok)parts.push('旧会话已归档');
  else if(archived?.code)parts.push(`旧会话暂未归档（${archived.code}）`);
  return parts.join(' · ');
}

export default class ChannelCore extends TypertRemoteService {
  // Core bindings and session management must remain available even when optional
  // channel delivery services are not installed. Adapters inject them separately.
  static inject = ['sessionController', 'workspaceController', 'dshHomePath'];
  constructor(ctx, config = {}) {
    super(ctx, 'channelCore');
  ctx.inject(['pluginDiagnostics'],scope=>{const diag=scope.get('pluginDiagnostics');diag.start('dsh-channel-core');scope.effect(()=>()=>diag.stop('dsh-channel-core'));});
    if (Object.keys(config).length) throw new CoreError('config-migration', 'Channel Core 配置现由插件目录的 config.json 管理，请将旧参数移入该文件并移除 Cordis config 覆盖');
    this.closed = false;
    this.coreCtx = ctx;
    this.commandTasks=new Map();
    this.configFile = new ConfigFile(configPath(ctx.dshHomePath()), {
      onError: error => console.warn('[channel-core]', error.code, error.message),
    });
    ctx.effect(() => () => { this.closed = true; this.configFile.close() });
    this.store = new CoreStore(ctx.dshHomePath('channel-core', 'state.sqlite'));
    this.router = new IdentityRouter(this.store, { scope: {
      workspaceId: 'default', presetId: 'default', memoryNamespace: 'private', scheduleNamespace: 'private',
    } });
    this.coordinator = new Coordinator(this.store, {
      prompt: (request, signal) => ctx.sessionController.prompt(request, signal),
      cancel: request => ctx.sessionController.cancel(request),
    });
    this.controller = ctx.sessionController;
    this.archivedRecovery = new ArchivedSessionRecovery({store:this.store,router:this.router,controller:this.controller,homePath:(...parts)=>ctx.dshHomePath(...parts),getSharedDM:()=>this.configFile.value.sharedDM});
    this.bridge = new ChannelBridge(ctx, this);
    this.proactive = new ProactiveOutbound(this);
    this.taskNotifications = new TaskNotifications(this);
    installOutboundAgentTool(ctx,this);
    ctx.on('dsh/task-alert', alert => {
      void this.taskNotifications.notify(alert).then(result => {
        if (!['sent','pending','disabled','ignored'].includes(result.state)) ctx.get('pluginDiagnostics')?.record('dsh-channel-core','warn','task-alert.not-delivered',{state:result.state});
      }).catch(error => ctx.get('pluginDiagnostics')?.record('dsh-channel-core','error','task-alert.failed',{code:error?.code??'unknown'}));
    }, { global: true });
    ctx.inject(['statusCenter'],scope=>{const service=scope.statusCenter;this.statusCenter=service;scope.effect(()=>()=>{if(this.statusCenter===service)this.statusCenter=null;});});
    this.bindings = new BindingManager(this);
    this.rotation = new SessionRotation(this);
    this.rotation.start();
    ctx.effect(() => () => this.rotation.stop());
    this.managementReady=Promise.resolve();ctx.inject(['sessionQuery'],()=>{this.managementReady=this.managementReady.then(()=>this.bindings.recover());this.managementReady.catch(()=>{});});
    for (const initialize of remoteInitializers) initialize.call(this);
    this.networkRoot=path.resolve(ctx.dshHomePath(), '..');
     this.networkReady = configureRuntimeNetwork(this.networkRoot).then(network => {
      if (this.closed) { network.restore(); this.networkRestored = true; }
      this.runtimeNetwork = network;
      return network;
    });
    this.networkReady.catch(() => {});
    this.channelConfigMigration=migrateChannelConfigs(ctx.dshHomePath());
    ctx.inject(['credentials','fileUploads'],scope=>{
      this.channelAdapters=registerChannelAdapters(scope,this);
      scope.effect(()=>()=>{this.channelAdapters=[];});
    });
    ctx.effect(() => async () => { try { await this.bindings.close();await this.managementReady.catch(()=>{});await this.coordinator.close(); await Promise.allSettled(this.commandTasks.values()); await this.bridge.close() } finally { this.store.close(); const network=await this.networkReady.catch(()=>null);if(network&&!this.networkRestored){this.networkRestored=true;network.restore();} } });
  }
  /** Single-flight proxy refresh. Only the Host core owns the global Node proxy;
   * channel recovery asks this owner to refresh rather than patching globals. */
  async readyRuntimeNetwork({refresh=false}={}){
    if(!refresh)return this.networkReady;
    if(this.closed)throw Object.assign(new Error('network-closed'),{code:'network-closed'});
    if(this.networkRefreshing)return this.networkRefreshing;
    const task=this.networkReady.catch(async()=>{
      const network=await configureRuntimeNetwork(this.networkRoot);
      if(this.closed){network.restore();throw Object.assign(new Error('network-closed'),{code:'network-closed'});}
      this.runtimeNetwork=network;
      return network;
    }).then(async network=>{
      if(this.closed)throw Object.assign(new Error('network-closed'),{code:'network-closed'});
      await network.refresh?.();
      return network;
    });
    this.networkRefreshing=task.finally(()=>{this.networkRefreshing=null;});
    this.networkReady=this.networkRefreshing;
    return this.networkRefreshing;
  }
  /** Internal trusted-plugin API; external targets must already be bound to this Session. */
  sendToBoundSession(request){return this.proactive.send(request);}
  /** Read-only route choices, scoped to a native Session. */
  outboundTargets(sessionId){return this.proactive.targets(sessionId).map(({id,provider,kind})=>({bindingId:id,provider,kind}));}
  notificationChannels(){return this.taskNotifications.channels();}
  trustedMemorySession(sessionId,ownerIdentityId){return isOwnerChannelSession(this.store,sessionId,ownerIdentityId);}
  /** Owner-approved group/thread access; does not change private-DM ownership. */
  sharedGroupMemorySession(sessionId){return isGroupChannelSession(this.store,sessionId);}
  rotateTrustedDM(request){return rotateTrustedDM(this,request);}
  rotateTrustedSession(request){return rotateTrustedSession(this,request);}
  /**
   * Toggle the channel's "show thinking" switch from a chat command.
   * It edits the same setting the plugin page owns — streaming.progress.narration —
   * so both entry points always agree. The save triggers the runtime's normal
   * reconfigure, which is why the reply warns about a short reconnect.
   */
  reasonCommand(origin,args){
    const settings=this.coreCtx.get?.(origin.provider==='discord'?'discordChannelSettings':'feishuChannelSettings');
    if(!settings?.getConfig||!settings?.setConfig)return '当前渠道不支持这个开关。';
    let snapshot;
    try{snapshot=settings.getConfig()}catch{return '读取渠道设置失败。';}
    const current=snapshot?.value?.streaming?.progress?.narration===true;
    const raw=String(args??'').trim().toLowerCase();
    if(!raw)return '思考显示：'+(current?'开':'关')+'\n\n使用 /reason on 或 /reason off 切换。';
    const want=['on','开','true','1'].includes(raw)?true:['off','关','false','0'].includes(raw)?false:null;
    if(want===null)return '参数无效。使用 /reason on 或 /reason off。';
    if(want===current)return '思考显示已经是'+(current?'开':'关')+'状态。';
    const value=snapshot.value;
    const next={...value,streaming:{...value.streaming,progress:{...value.streaming.progress,narration:want}}};
    try{settings.setConfig(next,snapshot.revision)}catch(error){return '保存失败：'+String(error?.message??error).replace(/\s+/g,' ').slice(0,150);}
    return '已'+(want?'开启':'关闭')+'思考显示。渠道会短暂重连后生效。';
  }
  getConfig() { return this.configFile.reload() }
  setConfig(value, revision) {
    try {
      const valid=validateConfig(value);if(valid.sharedDM!==this.configFile.value.sharedDM&&this.bindings.state().active.some(row=>row.kind==='dm'))throw new CoreError('binding-review-required','请审阅受影响私聊，明确选择已有会话或新会话后应用共享设置');
      return this.configFile.save(valid, revision)
    }
    catch (error) {
      if (error instanceof CoreError) throw new RemoteError('channel-config/' + error.code, error.message, {});
      throw error;
    }
  }
  async bindingOperation(operation){try{await this.managementReady;return await operation();}catch(error){if(error instanceof CoreError)throw new RemoteError('channel-binding/'+error.code,error.message,{});throw error;}}
  bindingCatalog(){return this.bindingOperation(()=>this.bindings.catalog());}
  previewBindings(request,revision){return this.bindingOperation(()=>this.bindings.preview(request,revision));}
  applyBindings(proposalId,decisions,confirmation){return this.bindingOperation(()=>this.bindings.apply(proposalId,decisions,confirmation));}
  cancelBindings(proposalId){return this.bindingOperation(()=>this.bindings.cancel(proposalId));}
  health({sessionId=''}={}){
    if(this.closed)throw new CoreError('core-closed');
    const where=sessionId?' WHERE session_id=?':'',args=sessionId?[sessionId]:[];
    const rows=this.store.db.prepare('SELECT status AS state,COUNT(*) AS count FROM receipts'+where+' GROUP BY status').all(...args),inputs=Object.fromEntries(rows.map(row=>[row.state,row.count]));
    const waiting=this.store.db.prepare('SELECT COUNT(*) AS count FROM interactions WHERE consumed=0 AND expires_at>?'+(sessionId?' AND session_id=?':'')).get(Date.now(),...args).count;
    return {inputMode:this.configFile.value.defaultMode,inputs,uncertainInputs:inputs.uncertain??0,pendingInteractions:waiting,admissions:sessionId?[...this.coordinator.tails.keys()].filter(id=>id===sessionId).length:this.coordinator.tails.size};
  }
  async resolveWorkspace(config,signal) {
    signal?.throwIfAborted();
    let selected=config.workspacePath;
    if(!selected){
      const initialized=await this.ctx.workspaceController.initializeDefault(signal??new AbortController().signal);
      const workspace=initialized?.workspace??initialized;
      const registry=this.ctx.get?.('workspaceRegistry')??this.ctx.workspaceRegistry;
      selected=workspace?.defaultEnvironmentId&&typeof registry?.environments?.mainDirectory==='function'
        ?registry.environments.mainDirectory(workspace.defaultEnvironmentId)
        :workspace?.path;
    }
    if(!selected)throw new CoreError('channel-workspace-required','请在客户端登记默认工作区，或填写渠道工作区路径');
    const cwd=await realpath(path.resolve(selected));
    if(!(await stat(cwd)).isDirectory())throw new CoreError('channel-workspace-invalid','渠道工作区必须是已存在的目录');
    signal?.throwIfAborted();return cwd;
  }
  async resolveSessionWorkspace(config, signal) {
    signal?.throwIfAborted();
    // Instruction Files owns role definitions; the official Workspace Registry owns IDs.
    const service = this.ctx.get('instructionFilesSettings');
    const profiles = service?.configFile?.value?.profiles ?? [];
    const requested = config.rolePreset || config.agentPreset;
    const role = profiles.find(row => row.preset === requested);
    if (config.rolePreset && !role) throw new CoreError('channel-role-unavailable', '指定角色未登记，请在“指令文件与角色”中检查角色配置');
    const canonicalPath = value => process.platform === 'win32' ? value.toLowerCase() : value;
    const roleMatches = role && (config.rolePreset || !config.workspacePath ||
      canonicalPath(path.resolve(config.workspacePath)) === canonicalPath(path.resolve(role.workspace)));
    const cwd = await this.resolveWorkspace({ ...config, workspacePath: roleMatches ? role.workspace : config.workspacePath }, signal);
    const registry = this.ctx.get('workspaceRegistry');
    let workspace;
    if (registry && typeof registry.resolveByPath === 'function') {
      workspace = await registry.resolveByPath(cwd);
    } else if (registry && typeof registry.findByMainDirectory === 'function') {
      workspace = (await registry.findByMainDirectory(cwd))?.[0];
    } else {
      workspace = registry?.list?.().find(row => typeof row?.path === 'string' && canonicalPath(path.resolve(row.path)) === canonicalPath(cwd));
    }
    if (roleMatches && registry && !workspace) workspace = await registry.create(cwd, role.name);
    if (config.rolePreset && !workspace?.id) throw new CoreError('channel-role-workspace-unavailable', '角色工作区尚未在 DSH 原生注册表中登记');
    signal?.throwIfAborted();
    return { cwd, ...(workspace?.id ? { workspaceId: workspace.id } : {}), agentPreset: roleMatches ? role.preset : config.agentPreset };
  }
  async receive(message, options = {}) {
    if (this.closed) throw new CoreError('core-closed');
    const settings = this.configFile.value;
    const routingOptions={defaultMode:settings.defaultMode,sharedDM:settings.sharedDM,...options,channelMode:options.channelMode??settings.defaultMode};
    const initial=this.router.route(options.uploadAttachments && !message.text.trim()?{...message,text:'（附件消息）'}:message,routingOptions);
    const existing=this.store.db.prepare('SELECT * FROM receipts WHERE key=?').get(initial.receiptKey);
    if(existing&&['accepted','settled'].includes(existing.status)){
      if(existing.digest!==deliveryKey(options.idempotencyPayload??initial.message))throw new CoreError('receipt-conflict');
      return {accepted:true,duplicate:true,sessionId:existing.session_id,bindingId:JSON.parse(existing.origin).bindingId};
    }
    const create=options.create??{};
    const route=await this.archivedRecovery.recover(initial,routingOptions,create,options.signal);
    const {binding}=route;
    if (binding.scope.workspaceId !== 'default' && (options.workspaceScope ?? create.workspaceId) !== binding.scope.workspaceId) throw new CoreError('workspace-scope-mismatch');
    if (binding.scope.presetId !== 'default' && create.agentPreset !== binding.scope.presetId) throw new CoreError('preset-scope-mismatch');
    const content = [{ type: 'text', text: route.message.text }, ...route.message.attachments.map(a => ({ type: 'file', receiptId: a.receiptId }))];
    const value = await this.coordinator.admit({
      sessionId: binding.sessionId, requestId: options.requestId ?? 'channel-' + randomUUID(), content,
    }, {
      key: route.receiptKey, payload: options.idempotencyPayload ?? route.message,
      origin: { bindingId: binding.id, ...Object.fromEntries(['kind','userId','provider','accountId','conversationId','threadId','messageId'].filter(key=>route.message[key]!==undefined).map(key=>[key,route.message[key]])) },
      policy: route.inboundMode, signal: options.signal,
      prepare: async () => {
        await this.controller.create({ ...create, sessionId: binding.sessionId });
        if(options.uploadAttachments){
          const files=await options.uploadAttachments(binding.sessionId);
          content.splice(0,content.length,...(message.text.trim()?[{type:'text',text:message.text}]:[]),...files.map(file=>({type:'file',receiptId:file.receiptId})));
        }
      },
    });
    return { ...value, sessionId: binding.sessionId, bindingId: binding.id };
  }
  async command(message,command,args,options={}){
    if(this.closed)throw new CoreError('core-closed');options.signal?.throwIfAborted();
    const routingOptions={...options,defaultMode:this.configFile.value.defaultMode,sharedDM:this.configFile.value.sharedDM};
    const initial=this.router.route({...message,text:message.text||'/'+command},routingOptions);
    const route=command==='new'?initial:await this.archivedRecovery.recover(initial,routingOptions,options.create??{},options.signal);
    const origin={...route.message,bindingId:route.binding.id};
    if(command==='answer')return this.bridge.answerText(origin,args);
    if(this.commandTasks.has(route.receiptKey))return this.commandTasks.get(route.receiptKey);
    const record=this.bridge.store.command(route.receiptKey,options.idempotencyPayload??message,{origin,binding:route.binding,create:options.create??{},mode:route.inboundMode});
    if(record.result)return {...record.result,duplicate:true};
    const task=(async()=>{
      const {origin,binding,create,mode}=record.request;
      if(command==='stop')await this.controller.cancel({sessionId:binding.sessionId});
      let sessionId=binding.sessionId;
      let text=command==='stop'?'已按 DSH 原生行为停止当前轮次。':command==='session'?'当前会话：'+sessionId:'渠道已连接；输入方式：'+mode;
      let feishuCard;
      if(command==='status'&&this.statusCenter){
        if(origin.provider==='feishu'){
          const owner=this.store.owner(origin.provider,origin.accountId);
          if(origin.kind==='dm'&&owner?.userId===origin.userId&&this.statusCenter.feishuPersonalStatus){
            const payload=await this.statusCenter.feishuPersonalStatus(sessionId,{provider:origin.provider,accountId:origin.accountId},this.recentReplyAt(sessionId));
            text=payload.text;feishuCard=payload.card;
          }else text='余额与额度状态卡仅限已验证的主人在飞书私聊中查询。';
        }else text=await this.statusCenter.channelStatus(sessionId,{provider:origin.provider,accountId:origin.accountId},mode);
      }
      if(command==='model'||command==='think')text=await channelModelCommand(this.controller,sessionId,command,args,options.signal,()=>this.coreCtx?.get('modelController')?.catalog?.());
      if(command==='reason')text=this.reasonCommand(origin,args);
      if(command==='new'){
        if(args.trim())throw new CoreError('new-command-arguments');
        sessionId='session-'+deliveryKey([route.receiptKey,'new']).slice(0,32);
        const previous=binding.sessionId;
        const migration=new NewSessionMigration(this);
        // Admission runs before the Session is created so a refusal leaves no
        // half-made successor behind. run() re-checks under the same rules.
        // A Host without the Scheduler degrades here instead of refusing /new.
        let pendingTasks=[];
        try{pendingTasks=await migration.tasks(previous);}
        catch(error){if(error?.code!=='schedule-unavailable')throw error;}
        const gate=migration.admission(previous,pendingTasks);
        if(!gate.ok)throw new CoreError(gate.code,gate.message);
        await this.controller.create({...create,sessionId});
        const outcome=await migration.run({previous,next:sessionId,scope:binding.scope,correlationId:route.receiptKey});
        text=describeMigration(sessionId,outcome);
      }else if(command==='session'&&args.trim()){
        sessionId=args.trim();
        if(!this.sessions(origin,binding).includes(sessionId))throw new CoreError('session-not-owned-by-channel');
        this.store.rebindScope(binding.sessionId,sessionId,binding.scope);
        text='已切换会话：'+sessionId;
      }
      this.bridge.reply(origin,{id:deliveryKey([route.receiptKey,'reply']),text,status:'completed',final:true,...(feishuCard?{feishuStatusCard:feishuCard}:{})});
      const result={accepted:true,sessionId};this.bridge.store.finishCommand(route.receiptKey,result);return result;
    })();
    this.commandTasks.set(route.receiptKey,task);
    try{return await task;}finally{this.commandTasks.delete(route.receiptKey);}
  }
  /** Timestamp of a successfully delivered final Agent response, not a status command. */
  recentReplyAtForOwner(provider,accountId,userId){
    if(!['feishu','discord'].includes(provider)||!accountId||!userId)return null;
    const row=this.store.db.prepare("SELECT MAX(created_at) AS at FROM channel_deliveries WHERE provider=? AND account_id=? AND state='sent' AND json_valid(origin) AND json_valid(body) AND json_extract(origin,'$.userId')=? AND json_extract(origin,'$.kind')='dm' AND json_extract(body,'$.status')='completed' AND json_extract(body,'$.feishuStatusCard') IS NULL").get(provider,accountId,userId);
    return Number.isFinite(row?.at)?row.at:null;
  }
  recentReplyAt(sessionId){
    if(typeof sessionId!=='string'||!sessionId)return null;
    const row=this.store.db.prepare("SELECT MAX(created_at) AS at FROM channel_deliveries WHERE state='sent' AND json_extract(body,'$.sessionId')=? AND json_extract(body,'$.status')='completed'").get(sessionId);
    return Number.isFinite(row?.at)?row.at:null;
  }
  sessions(origin,binding){
    const rows=this.store.db.prepare('SELECT request,result FROM channel_commands WHERE result IS NOT NULL ORDER BY created_at DESC LIMIT 1000').all();
    const ids=[binding.sessionId];
    for(const row of rows){const request=JSON.parse(row.request),result=JSON.parse(row.result),from=request.origin;
      if(from&&from.provider===origin.provider&&from.accountId===origin.accountId&&from.conversationId===origin.conversationId&&(from.threadId??'')===(origin.threadId??'')&&JSON.stringify(request.binding.scope)===JSON.stringify(binding.scope)&&result.sessionId)ids.push(result.sessionId);
    }
    return [...new Set(ids)].slice(0,25);
  }
  channelSessions(message,options){const route=this.router.route({...message,text:'/session'},{...options,defaultMode:this.configFile.value.defaultMode,sharedDM:this.configFile.value.sharedDM});return this.sessions(route.message,route.binding);}
}

// Apply the public standard-decorator API without a build step or private metadata.
const remoteInitializers = [];
for (const name of ['getConfig', 'setConfig','notificationChannels','bindingCatalog','previewBindings','applyBindings','cancelBindings']) {
  Remote(ChannelCore.prototype[name], { kind: 'method', name, static: false, private: false,
    addInitializer: initialize => remoteInitializers.push(initialize),
  });
}
