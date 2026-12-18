import {realpathSync,statSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const fail=code=>{throw Object.assign(new Error(code),{code});};
const TEXT_MAX=200*1024;

/** Read a workspace text file verbatim so channel_send can deliver the exact bytes
 * the caller wrote, instead of a model regenerating the message body. */
export function readWorkspaceText(requestedPath,workspacePath){
 if(typeof requestedPath!=='string'||!requestedPath.trim()||requestedPath.length>1024||
    typeof workspacePath!=='string'||!workspacePath.trim())fail('outbound-text-path-invalid');
 let root,file;
 try{root=realpathSync(workspacePath);file=realpathSync(path.resolve(workspacePath,requestedPath));}
 catch{fail('outbound-text-not-found');}
 const relative=path.relative(root,file);
 if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))
  fail('outbound-text-outside-workspace');
 let stat;
 try{stat=statSync(file);}catch{fail('outbound-text-not-found');}
 if(!stat.isFile()||stat.size<1||stat.size>TEXT_MAX)fail('outbound-text-size-invalid');
 let bytes;
 try{bytes=readFileSync(file);}catch{fail('outbound-text-not-readable');}
 if(bytes.length!==stat.size)fail('outbound-text-content-changed');
 if(bytes.includes(0))fail('outbound-text-not-utf8');
 let text=bytes.toString('utf8');
 if(text.includes('\uFFFD'))fail('outbound-text-not-utf8');
 if(text.charCodeAt(0)===0xFEFF)text=text.slice(1);
 if(!text.trim())fail('outbound-text-empty');
 return {text,path:file,workspacePath:root,bytes:stat.size,digest:createHash('sha256').update(bytes).digest('hex')};
}
