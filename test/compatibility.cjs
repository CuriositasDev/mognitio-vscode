const vscode=require('vscode'),assert=require('node:assert/strict'),fs=require('node:fs');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,label){const end=Date.now()+20000;while(Date.now()<end){const value=await predicate();if(value)return value;await delay(40);}throw Error('Timeout: '+label);}
exports.run=async()=>{
 const rejections=[];const rejected=error=>rejections.push(String(error));process.on('unhandledRejection',rejected);
 const config=process.env.MOGNITIO_COMPAT_CONFIG,trace=process.env.MOGNITIO_COMPAT_TRACE;
 const root=vscode.workspace.workspaceFolders[0].uri,uri=vscode.Uri.joinPath(root,'src/sample.mgn');
 const document=await vscode.workspace.openTextDocument(uri);await vscode.window.showTextDocument(document);
 const extension=vscode.extensions.getExtension('mognitio.mognitio');assert(extension);await extension.activate();
 assert.equal(extension.packageJSON.version,require('../package.json').version);
 const messages=()=>fs.readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
 const tokens=()=>vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens',uri);
 const errors=u=>vscode.languages.getDiagnostics(u).filter(d=>d.source==='Mognitio');
 async function restart(value,accepted=true){
  const previous=messages().length;fs.writeFileSync(config,JSON.stringify(value));
  await vscode.commands.executeCommand('mognitio.restartServer');
  await until(()=>messages().slice(previous).some(r=>r.message.method==='probe'),'fresh executable probe');
  if(accepted)await until(async()=>(await tokens())?.data?.length,'full tokens after restart');
  else {await delay(150);assert(!(await tokens())?.data?.length);assert.deepEqual(errors(uri),[]);}
  return messages().slice(previous);
 }
 await until(async()=>(await tokens())?.data?.length,'legacy startup');
 for(const value of [{version:'1.9.0'},...Array.from({length:10},(_,i)=>({version:`1.${i}.0`})),
  {version:'0.15.0'},{version:'0.15.1'},{version:'1.10.0',profiles:[1]},
  {version:'2.0.0',profiles:[2,1]},{version:'9007199254740993.0.0',profiles:[1]}]){
  const records=await restart(value),initialize=records.find(r=>r.message.method==='initialize');assert(initialize);
  const c=initialize.message.params.capabilities;
  assert.deepEqual(c.textDocument.semanticTokens.requests,{full:true});
  assert.deepEqual(c.general.positionEncodings,['utf-16']);assert.equal(c.workspace.semanticTokens.refreshSupport,true);
  assert(!JSON.stringify(c).includes('dynamicRegistration'));assert.equal(c.textDocument.hover,undefined);
 }
 for(const [index,full] of [true,{}, {delta:false}, {delta:true}].entries()){
  await restart({version:'2.0.0',profiles:[1],full});
  await until(()=>messages().filter(r=>r.message.id==='registration-3'&&r.message.error).length>=1,'dynamic requests rejected');
  assert.equal(await vscode.commands.executeCommand('vscode.provideDocumentRangeSemanticTokens',uri,new vscode.Range(0,0,2,0)),undefined);
  assert.equal(await vscode.commands.executeCommand('vscode.executeHoverProvider',uri,new vscode.Position(1,5)).then(v=>v?.length||0),0);
  const loose=vscode.Uri.joinPath(root,`loose-${index}.mgn`);await vscode.workspace.fs.writeFile(loose,Buffer.from('let broken: Int = ;\n'));
  const standalone=await vscode.workspace.openTextDocument(loose);await vscode.window.showTextDocument(standalone,{preview:false});
  await until(()=>errors(loose).length,'standalone diagnostics');
  await until(async()=>(await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens',loose))?.data?.length,'standalone full tokens');
  assert.equal(await vscode.commands.executeCommand('vscode.provideDocumentRangeSemanticTokens',loose,new vscode.Range(0,0,1,0)),undefined);
  const edit=new vscode.WorkspaceEdit();edit.replace(loose,new vscode.Range(0,0,standalone.lineCount,0),'// corrected\nlet value: Int = 1;\n');
  assert(await vscode.workspace.applyEdit(edit));await until(()=>!errors(loose).length,'standalone correction');assert(await standalone.save());
  await until(()=>messages().some(r=>r.message.method==='textDocument/didSave'&&r.message.params.textDocument.uri===loose.toString()),'standalone save');
  await vscode.languages.setTextDocumentLanguage(standalone,'plaintext');await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await vscode.window.showTextDocument(document);
 }
 const bad=[{version:'0.16.0'},{version:'1.0.1'},{version:'1.10.0'},{version:'2.0.0'},
  ...[[2],[],[1,1],[0,1],[1.5,1],[2147483648,1],['1'],null].map(profiles=>({version:'1.9.0',profiles})),
  ...[null,[],{mognitio:null},{mognitio:[]}].map(experimental=>({experimental})),
  {name:'wrong'},{initializeVersion:'1.9.1'},{capabilities:{positionEncoding:'utf-8'}},
  {capabilities:{textDocumentSync:{openClose:true,change:1}}},
  {capabilities:{semanticTokensProvider:{full:true,legend:{tokenTypes:[1],tokenModifiers:[]}}}},
  ...[false,null,[],1,'yes',{delta:1}].map(full=>({full})),{initializeError:true}];
 for(const value of bad){
  const records=await restart({...value,diagnosticUri:uri.toString()},false);
  assert(records.some(r=>r.message.method==='initialize'));
  assert(!records.some(r=>['initialized','textDocument/didOpen','textDocument/didChange','workspace/didChangeWatchedFiles'].includes(r.message.method)),'rejected handshake sent documents or notifications');
 }
 for(const value of [{version:'2.0.0-beta',profiles:[1]},{version:'1.09.0'},
  {probe:'mognitio-lsp 1.9.0\n\n'},{probe:'mognitio-lsp 1.9.0\r\n'},{stderr:'unexpected stderr'},{exit:1}]){
  const records=await restart(value,false);assert(!records.some(r=>r.message.method==='initialize'),'bad version probe launched stdio');
 }
 await require('./editing.cjs').run(document);
 await restart({version:'1.9.0'});
 const independent=vscode.Uri.joinPath(root,'independent');await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(independent,'src'));
 await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(independent,'mognitio.toml'),Buffer.from('[project]\nname = "independent"\nroot_namespace = "Other"\n'));
 const other=vscode.Uri.joinPath(independent,'src/other.mgn');await vscode.workspace.fs.writeFile(other,Buffer.from('let other: Int = 1;\n'));
 assert(vscode.workspace.updateWorkspaceFolders(1,0,{uri:independent,name:'Independent'}));
 const otherDoc=await vscode.workspace.openTextDocument(other);await vscode.window.showTextDocument(otherDoc);
 await until(async()=>(await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens',other))?.data?.length,'independent session');
 await restart({version:'1.9.0',rejectPrimary:true,diagnosticUri:uri.toString()},false);
 assert((await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens',other))?.data?.length,'independent accepted root survives rejected root');
 assert.equal(document.languageId,'mognitio');await restart({version:'1.9.0'});
 const methods=messages().map(r=>r.message.method).filter(Boolean);
 assert(!methods.some(method=>method.includes('/semanticTokens/range')||method.includes('/semanticTokens/full/delta')));
 const dynamic=messages().filter(r=>String(r.message.id).startsWith('registration-')&&r.message.error);
 assert(dynamic.length>=16);assert(dynamic.every(r=>r.message.error.code===-32601));
 await delay(200);process.off('unhandledRejection',rejected);assert.deepEqual(rejections,[],'initialization rejection must not leak an unhandled promise');
 console.log('PASS installed VSIX negotiation: legacy/profile matrix, all full forms, full-only project/standalone providers, dynamic rejection, malformed raw handshakes/probes, no rejected document sends, diagnostics/correction/save, same-path recovery and independent root isolation');
};
