import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {installOutboundAgentTool} from '../lib/outbound-agent-tool.js';
import {readWorkspaceText} from '../lib/outbound-textfile.js';

const SESSION='session-textpath';
function registered(){
 const calls=[];
 let tool;
 const core={sendToBoundSession:async x=>{calls.push(x);return{id:'sent-1',state:'sent'};}};
 const ctx={inject(deps,cb){cb({tools:{register(t){tool=t;}}});},on(){}};
 installOutboundAgentTool(ctx,core);
 return {tool,calls};
}
const BODY='条件单收盘检查 · 2026-12-15\n✅ 校验通过\n\n【格力电器】\n行情：40.210 元\n【长江电力】\n行情：30.790 元\n';
test('textPath sends the exact file bytes, newlines included',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'cc-textpath-'));
 try{
  writeFileSync(path.join(dir,'payload.txt'),BODY,'utf8');
  const {tool,calls}=registered();
  const exec={agent:{session:{id:SESSION,header:{cwd:dir}}},callId:'call-1',signal:new AbortController().signal};
  await tool.execute({textPath:'payload.txt'},exec);
  assert.equal(calls.length,1);
  assert.equal(calls[0].text,BODY);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('textPath and text are mutually exclusive',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'cc-textpath-'));
 try{
  writeFileSync(path.join(dir,'payload.txt'),BODY,'utf8');
  const {tool,calls}=registered();
  const exec={agent:{session:{id:SESSION,header:{cwd:dir}}},callId:'call-1',signal:new AbortController().signal};
  await assert.rejects(tool.execute({text:'hi',textPath:'payload.txt'},exec),/text-ambiguous/);
  assert.equal(calls.length,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('textPath rejects paths outside the workspace, missing files and binary content',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'cc-textpath-'));
 const other=mkdtempSync(path.join(os.tmpdir(),'cc-textpath-out-'));
 try{
  writeFileSync(path.join(other,'secret.txt'),'nope','utf8');
  writeFileSync(path.join(dir,'bin.txt'),Buffer.from([0x41,0x00,0x42]));
  const {tool,calls}=registered();
  const exec={agent:{session:{id:SESSION,header:{cwd:dir}}},callId:'call-1',signal:new AbortController().signal};
  await assert.rejects(tool.execute({textPath:path.join(other,'secret.txt')},exec),/outside-workspace/);
  await assert.rejects(tool.execute({textPath:'missing.txt'},exec),/not-found/);
  await assert.rejects(tool.execute({textPath:'bin.txt'},exec),/not-utf8/);
  assert.equal(calls.length,0);
 }finally{rmSync(dir,{recursive:true,force:true});rmSync(other,{recursive:true,force:true});}
});
test('readWorkspaceText strips a UTF-8 BOM and reports the digest',()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'cc-textpath-'));
 try{
  writeFileSync(path.join(dir,'payload.txt'),'\uFEFF'+BODY,'utf8');
  const r=readWorkspaceText('payload.txt',dir);
  assert.equal(r.text,BODY);
  assert.equal(r.bytes,Buffer.byteLength('\uFEFF'+BODY,'utf8'));
  assert.match(r.digest,/^[0-9a-f]{64}$/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
