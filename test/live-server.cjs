const assert=require('node:assert/strict'),{spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{pathToFileURL}=require('node:url');
const {createMessageConnection,StreamMessageReader,StreamMessageWriter}=require('vscode-jsonrpc/node');
const {buildSync}=require('esbuild'),Module=require('node:module');
const source=buildSync({entryPoints:['src/policy.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const mod=new Module('policy');mod._compile(source,'policy.cjs');const policy=mod.exports;
(async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mognitio-live-profile-'));
 const file=path.join(directory,'sample.mgn');fs.writeFileSync(file,'let broken: Int = ;\n');
 const command=process.argv[2];if(!command)throw Error('Pass an absolute language server executable path');
 const version=execFileSync(command,['--version'],{encoding:'utf8'}).slice('mognitio-lsp '.length,-1);
 const expected=process.env.MOGNITIO_LIVE_EXPECTED_VERSION||undefined;
 assert(policy.compatibleVersion(version,expected));
 const child=spawn(command,['--stdio'],{detached:true,stdio:'pipe'});
 let stderr='';child.stderr.on('data',data=>stderr+=data);
 const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
 const connection=createMessageConnection(new StreamMessageReader(child.stdout),new StreamMessageWriter(child.stdin));
 const notifications=[];connection.onNotification('textDocument/publishDiagnostics',params=>notifications.push(params));
 connection.onRequest('workspace/semanticTokens/refresh',()=>null);connection.listen();
 const timer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}},20000);
 async function until(predicate){const deadline=Date.now()+10000;while(!predicate()){if(Date.now()>deadline)throw Error('Live LSP notification timed out: '+stderr);await new Promise(r=>setTimeout(r,10));}}
 try{
  const result=await connection.sendRequest('initialize',{processId:process.pid,rootUri:null,workspaceFolders:null,
   capabilities:policy.selectedClientCapabilities({textDocument:{semanticTokens:{tokenTypes:['keyword'],tokenModifiers:[]}}})});
  const decision=policy.compatibility(result,version,expected);assert(decision.accepted,JSON.stringify(decision));
  await connection.sendNotification('initialized',{});
  const uri=pathToFileURL(file).href;
  await connection.sendNotification('textDocument/didOpen',{textDocument:{uri,languageId:'mognitio',version:1,text:'let broken: Int = ;\n'}});
  await until(()=>notifications.some(p=>p.uri===uri&&p.version===1&&p.diagnostics.length));
  const tokens=await connection.sendRequest('textDocument/semanticTokens/full',{textDocument:{uri}});assert(tokens?.data?.length);
  await connection.sendNotification('textDocument/didChange',{textDocument:{uri,version:2},contentChanges:[{text:'let value: Int = 1;\n'}]});
  await until(()=>notifications.some(p=>p.uri===uri&&p.version===2&&p.diagnostics.length===0));
  await connection.sendNotification('textDocument/didSave',{textDocument:{uri}});
  const refreshed=await connection.sendRequest('textDocument/semanticTokens/full',{textDocument:{uri}});assert(refreshed?.data?.length);
  await connection.sendNotification('textDocument/didClose',{textDocument:{uri}});
  assert.equal(await connection.sendRequest('shutdown'),null);await connection.sendNotification('exit');
  assert.deepEqual(await exited,{code:0,signal:null});
  console.log(JSON.stringify({version,basis:decision.basis,profile:result.capabilities.experimental?.mognitio?.editorProfiles,
   full:result.capabilities.semanticTokensProvider.full,tokenIntegers:tokens.data.length,lifecycle:'initialize/open/error/full/change/clear/save/full/close/shutdown/exit',exit:0}));
 }finally{
  clearTimeout(timer);connection.dispose();try{process.kill(-child.pid,'SIGKILL');}catch{}
  fs.rmSync(directory,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exit(1);});
