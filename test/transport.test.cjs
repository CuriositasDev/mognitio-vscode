const {test}=require('node:test'),assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {createMessageConnection,StreamMessageReader,StreamMessageWriter}=require('vscode-jsonrpc/node');
const {buildSync}=require('esbuild'),Module=require('node:module');
const source=buildSync({entryPoints:['src/transport.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const mod=new Module('transport');mod._compile(source,'transport.cjs');
const {guardedTransports}=mod.exports;
const good=(version='1.9.0')=>({serverInfo:{name:'mognitio-lsp',version},capabilities:{positionEncoding:'utf-16',
 textDocumentSync:{openClose:true,change:1,save:{includeText:false}},
 semanticTokensProvider:{full:{delta:true},range:true,legend:{tokenTypes:['variable'],tokenModifiers:['readonly']},documentSelector:[{language:'other'}]},
 hoverProvider:true,completionProvider:{},workspace:{workspaceFolders:{supported:true}},experimental:{mognitio:{editorProfiles:[1]}}}});
const tick=()=>new Promise(r=>setImmediate(r));
async function until(predicate){const deadline=Date.now()+2000;while(!predicate()){if(Date.now()>deadline)throw Error('Framed transport dispatch timed out');await tick();}}
function fixture(t,version='1.9.0',expected){
 const outbound=new PassThrough(),inbound=new PassThrough(),sent=[],received=[],bases=[];
 const remoteReader=new StreamMessageReader(outbound),remoteWriter=new StreamMessageWriter(inbound);
 remoteReader.listen(message=>sent.push(message));
 const guarded=guardedTransports({reader:new StreamMessageReader(inbound),writer:new StreamMessageWriter(outbound)},version,expected,basis=>bases.push(basis));
 const connection=createMessageConnection(guarded.reader,guarded.writer);
 connection.onNotification('textDocument/publishDiagnostics',p=>received.push(p));connection.listen();
 t.after(()=>{connection.dispose();remoteReader.dispose();remoteWriter.dispose();outbound.destroy();inbound.destroy();});
 return {connection,guarded,sent,received,bases,send:message=>remoteWriter.write(message),async init(){
  const pending=connection.sendRequest('initialize',{capabilities:{}});await until(()=>sent.some(m=>m.method==='initialize'));
  return {pending,id:sent.find(m=>m.method==='initialize').id};
 }};
}
test('original initialize is checked before only selected providers reach the client',async t=>{
 const f=fixture(t),{pending,id}=await f.init();
 await f.send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{before:true}});
 await f.send({jsonrpc:'2.0',id,result:good()});const result=await pending;
 assert.deepEqual(f.received,[]);assert.deepEqual(f.bases,['editor profile 1']);
 assert.deepEqual(result.capabilities,{positionEncoding:'utf-16',textDocumentSync:{openClose:true,change:1,save:{includeText:false}},
  semanticTokensProvider:{full:true,legend:{tokenTypes:['variable'],tokenModifiers:['readonly']}}});
 await f.send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{after:true}});await until(()=>f.received.length===1);
 assert.deepEqual(f.received,[{after:true}]);
});
for(const bad of ['identity','encoding','sync','save','legend','profile','unsupported','missing-result','error'])test('reject '+bad+' before synchronization and discard all notifications',async t=>{
 const f=fixture(t),{pending,id}=await f.init();const rejected=assert.rejects(pending);
 const r=good();
 if(bad==='identity')r.serverInfo.name='other';if(bad==='encoding')delete r.capabilities.positionEncoding;
 if(bad==='sync')r.capabilities.textDocumentSync.change=2;if(bad==='save')delete r.capabilities.textDocumentSync.save;
 if(bad==='legend')r.capabilities.semanticTokensProvider.legend.tokenModifiers=[1];
 if(bad==='profile')r.capabilities.experimental.mognitio.editorProfiles=[1,1];
 if(bad==='unsupported')r.capabilities.experimental.mognitio.editorProfiles=[2];
 await f.send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{before:true}});
 await f.send(bad==='error'?{jsonrpc:'2.0',id,error:{code:-32603,message:'original server error'}}:
  bad==='missing-result'?{jsonrpc:'2.0',id}:{jsonrpc:'2.0',id,result:r});
 await rejected;
 await f.send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{after:true}});await tick();
 assert.deepEqual(f.received,[]);assert.deepEqual(f.bases,[]);
 await assert.rejects(f.connection.sendNotification('textDocument/didOpen',{text:'private document'}));
 assert.equal(f.sent.some(m=>m.method==='textDocument/didOpen'),false);
});
test('all registration names reject entire requests before and after initialization; full requests continue',async t=>{
 const f=fixture(t),{pending,id}=await f.init();let requestId=100;
 const methods=['client/registerCapability','client/unregisterCapability','client/registerFeature','client/unregisterFeature'];
 for(const phase of ['before','after']){
  if(phase==='after'){await f.send({jsonrpc:'2.0',id,result:good()});await pending;}
  for(const method of methods)await f.send({jsonrpc:'2.0',id:requestId++,method,params:{registrations:[{id:'good',method:'textDocument/semanticTokens'},{id:'bad',method:'textDocument/hover'}]}});
  await until(()=>f.sent.filter(m=>m.id>=100).length===(phase==='before'?4:8));
 }
 const responses=f.sent.filter(m=>m.id>=100);assert.equal(responses.length,8);assert(responses.every(m=>m.error.code===-32601));
 const full=f.connection.sendRequest('textDocument/semanticTokens/full',{textDocument:{uri:'file:///a.mgn'}});await until(()=>f.sent.some(m=>m.method==='textDocument/semanticTokens/full'));
 const request=f.sent.find(m=>m.method==='textDocument/semanticTokens/full');assert(request);
 await f.send({jsonrpc:'2.0',id:request.id,result:{data:[0,0,1,0,0]}});assert.deepEqual(await full,{data:[0,0,1,0,0]});
});
test('a fresh transport revalidates a changed executable identity at the same path',async t=>{
 for(const [version,profiles,accept] of [['1.9.0',undefined,true],['2.0.0',[1],true],['2.0.0',[2],false],['1.9.0',undefined,true]]){
  const f=fixture(t,version),{pending,id}=await f.init(),r=good(version);
  if(profiles===undefined)delete r.capabilities.experimental;else r.capabilities.experimental.mognitio.editorProfiles=profiles;
  const completion=accept?pending:assert.rejects(pending);
  await f.send({jsonrpc:'2.0',id,result:r});await completion;assert.equal(f.bases.length,accept?1:0);
 }
});
test('transport errors, close, disposal and end remain attached to the original transport',async()=>{
 const callbacks={},calls=[];const event=name=>(callback)=>(callbacks[name]=callback,{dispose(){calls.push(name+':unsubscribe');}});
 const reader={onError:event('read-error'),onClose:event('read-close'),onPartialMessage:event('partial'),dispose:()=>calls.push('reader-dispose'),listen:()=>({dispose(){}})};
 const writer={onError:event('write-error'),onClose:event('write-close'),dispose:()=>calls.push('writer-dispose'),end:()=>calls.push('end'),write:async()=>{}};
 const t=guardedTransports({reader,writer},'1.9.0',undefined,()=>{}),seen=[];
 t.reader.onError(e=>seen.push(e));t.reader.onClose(()=>seen.push('read-closed'));t.writer.onClose(()=>seen.push('write-closed'));
 const error=Error('transport failed');callbacks['read-error'](error);callbacks['read-close']();callbacks['write-close']();
 assert.deepEqual(seen,[error,'read-closed','write-closed']);t.reader.dispose();t.writer.end();t.writer.dispose();
 assert.deepEqual(calls,['reader-dispose','end','writer-dispose']);
});
