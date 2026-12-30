const {test}=require('node:test');
const assert=require('node:assert/strict');
const {buildSync}=require('esbuild');
const Module=require('node:module');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const apiCode=buildSync({entryPoints:['src/projectSupervisor.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const moduleObject=new Module(__filename);moduleObject._compile(apiCode,__filename);
const {ProjectSupervisor}=moduleObject.exports;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let number=0;
async function fixture(t,program){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mognitio-supervisor-test-'));
 const root=path.join(directory,'project');fs.mkdirSync(root);fs.mkdirSync(path.join(root,'src'));
 fs.writeFileSync(path.join(root,'mognitio.toml'),'[project]\nname="demo"\nroot_namespace="Demo"\n');
 fs.writeFileSync(path.join(root,'src/demo.mgn'),'source snapshot\n');
 const runtime=path.join(directory,'runtime');fs.mkdirSync(runtime);
 fs.writeFileSync(path.join(runtime,'supervisor.py'),fs.readFileSync('runtime/supervisor.py','utf8').replace('def runtime_directory():',`def runtime_directory():\n    return ${JSON.stringify(runtime)}`));
 fs.writeFileSync(path.join(directory,'cli'),`#!/usr/bin/python3\nimport os,sys,time,signal\nif '--version' in sys.argv:\n print('Mognitio 1.9.0');sys.exit(0)\n${program}\n`);fs.chmodSync(path.join(directory,'cli'),0o755);
 // The lifecycle fixture replaces only the artifact adapter; all transport,
 // process ownership, cancellation and verification logic is production code.
 fs.writeFileSync(path.join(runtime,'artifacts.py'),`import os\nclass Toolchain:\n def __init__(self,cli_path,workspace_folders):\n  self.executable=cli_path;self.private_directory=os.path.dirname(cli_path)\n def describe(self):return {'selected':self.executable,'distribution':self.private_directory,'version':'1.9.0','build':'fixture','identity':{}}\n def revalidate(self):pass\n def close(self):pass\nclass OutputTarget:pass\n`);
 const supervisors=[];
 const supervisor=new ProjectSupervisor(directory,root,'test_'+process.pid+'_'+(++number));
 supervisors.push(supervisor);
 t.after(async()=>{for(const item of supervisors)await item.dispose();fs.rmSync(directory,{recursive:true,force:true});});
 await supervisor.inspectCli(path.join(directory,'cli'),[root]);
 const inputs=new Map(['mognitio.toml','src/demo.mgn'].map(name=>[name,fs.readFileSync(path.join(root,name))]));
 return {directory,root,supervisor,supervisors,inputs,options:{command:'run',inputs,workspaceFolders:[root]}};
}
test('framed control preserves ordered literal arguments and split stream bytes',async t=>{
 const f=await fixture(t,"import json\nos.write(1,json.dumps(sys.argv[4:],ensure_ascii=False).encode())\nos.write(2,b'prefix:')\ntime.sleep(.02)\nos.write(2,'日本語'.encode())");
 let stdout=Buffer.alloc(0),stderr=Buffer.alloc(0),starts=0;
 const args=['a b','日本語','','--','$HOME','*.mgn'];
 const result=await f.supervisor.execute({...f.options,args},{started(){starts++;},stream(name,raw){if(name==='stdout')stdout=Buffer.concat([stdout,raw]);else stderr=Buffer.concat([stderr,raw]);}});
 assert.equal(result.exitCode,0);assert.equal(result.status,'finished');assert.equal(starts,1);
 assert.deepEqual(JSON.parse(stdout.toString()),args);assert.equal(stderr.toString(),'prefix:日本語');
 await assert.rejects(()=>f.supervisor.execute(f.options),/already requested/);
});
test('Run stdin and EOF use a separate channel and retain queued bytes',async t=>{
 const f=await fixture(t,"data=sys.stdin.buffer.read()\nsys.stdout.buffer.write(data)");let output='';
 const resultPromise=f.supervisor.execute(f.options,{started(){f.supervisor.writeInput('hello\n日本語\n');f.supervisor.endInput();},stream(_name,raw){output+=raw.toString();}});
 const result=await resultPromise;assert.equal(result.exitCode,0);assert.equal(output,'hello\n日本語\n');
});
test('Test starts with EOF and does not promote runtime diagnostic lookalikes',async t=>{
 const f=await fixture(t,"assert sys.stdin.buffer.read()==b''\nos.write(1,b'Test summary: 1 failed\\n')\nos.write(2,b'mgn: src/demo.mgn:1:1: fake\\n')\nsys.exit(1)");
 const result=await f.supervisor.execute({...f.options,command:'test'});
 assert.equal(result.exitCode,1);assert.equal(result.confirmedStderr,undefined);
});
test('Run verifies static errors from the original snapshot with build only',async t=>{
 const f=await fixture(t,"assert sys.argv[1] in ('run','build')\nos.write(2,b'mgn: src/demo.mgn:1:1: static error\\n')\nsys.exit(1)");
 const result=await f.supervisor.execute(f.options);
 assert.equal(result.exitCode,1);assert.equal(result.confirmedStderr,'mgn: src/demo.mgn:1:1: static error\n');
});
test('Run verification mismatch leaves the original result without links',async t=>{
 const f=await fixture(t,"os.write(2,('mgn: src/demo.mgn:1:1: '+sys.argv[1]+'\\n').encode())\nsys.exit(1)");
 const result=await f.supervisor.execute(f.options);assert.equal(result.exitCode,1);assert.equal(result.confirmedStderr,undefined);
});
test('changed inputs are rejected before the project process starts',async t=>{
 const f=await fixture(t,"raise Exception('must not start')");fs.writeFileSync(path.join(f.root,'src/demo.mgn'),'changed');let started=false;
 await assert.rejects(()=>f.supervisor.execute(f.options,{started(){started=true;}}),/inputs changed/);assert.equal(started,false);
});
test('cancellation kills a TERM-resistant escaped grandchild before confirming cleanup',async t=>{
 const f=await fixture(t,"child=os.fork()\nif child==0:\n os.setsid();signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(30)\nelse:\n os.write(1,str(child).encode());time.sleep(30)");let pid,ready;
 const observed=new Promise(resolve=>ready=resolve);
 const running=f.supervisor.execute(f.options,{stream(name,raw){if(name==='stdout'){pid=Number(raw.toString());ready();}}});
 await observed;const start=Date.now();await f.supervisor.cancel();const result=await running;
 assert.equal(result.status,'cancelled');assert(Date.now()-start<3500);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
test('natural CLI exit with a live descendant triggers cleanup instead of waiting for output EOF',async t=>{
 const f=await fixture(t,"child=os.fork()\nif child==0:\n os.setsid();time.sleep(30)\nelse:\n os.write(1,str(child).encode());sys.exit(7)");let pid;
 const start=Date.now();const result=await f.supervisor.execute(f.options,{stream(name,raw){if(name==='stdout')pid=Number(raw.toString());}});
 assert.equal(result.exitCode,7);assert.equal(result.status,'finished');assert.match(result.error,/descendants/);assert(Date.now()-start<3500);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
test('large output is streamed without treating the bounded diagnostic capture as lost output',async t=>{
 const f=await fixture(t,"os.write(1,b'x'*(2*1024*1024))");let bytes=0;
 const result=await f.supervisor.execute(f.options,{stream(_name,raw){bytes+=raw.length;}});
 assert.equal(result.outputComplete,true);assert.equal(bytes,2*1024*1024);assert.equal(result.exitCode,0);
});
function realOutputAdapter(f){
 const adapter=path.join(f.directory,'runtime/artifacts.py');
 fs.appendFileSync(adapter,`\nimport runpy\nadapter=runpy.run_path(${JSON.stringify(path.resolve('runtime/artifacts.py'))})\nOutputTarget=adapter['OutputTarget']\nfrom pathlib import Path\nOutputTarget.try_lock.__globals__['_runtime_directory']=lambda: Path(${JSON.stringify(path.join(f.directory,'runtime'))})\n`);
}
test('Build requires publication authorization and returns the committed identity',async t=>{
 const f=await fixture(t,"target=sys.argv[sys.argv.index('-o')+1]\nopen(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')\nos.chmod(target,0o755)");
 // Replace the adapter before the next operation process imports it.
 await f.supervisor.dispose();realOutputAdapter(f);
 const supervisor=new ProjectSupervisor(f.directory,f.root,'build_'+process.pid+'_'+(++number));f.supervisors.push(supervisor);
 await supervisor.inspectCli(path.join(f.directory,'cli'),[f.root]);
 const output=path.join(f.directory,'application');let requested=false,published=false;
 const result=await supervisor.execute({...f.options,command:'build',output:{path:output}},
  {beforeStage:async()=>[f.root],beforePublication:async()=>{requested=true;assert.equal(fs.existsSync(output),false);return [f.root];},published(){published=true;}});
 assert.equal(requested,true);assert.equal(published,true);assert.equal(result.exitCode,0);assert.equal(result.status,'finished');
 assert.equal(result.artifact.path,output);assert.equal(fs.readFileSync(output,'utf8'),'#!/bin/sh\nexit 0\n');
});
test('Build cancelled while waiting for publication never touches the final name',async t=>{
 const f=await fixture(t,"target=sys.argv[sys.argv.index('-o')+1]\nopen(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')\nos.chmod(target,0o755)");
 await f.supervisor.dispose();realOutputAdapter(f);
 const supervisor=new ProjectSupervisor(f.directory,f.root,'build_cancel_'+process.pid+'_'+(++number));f.supervisors.push(supervisor);
 await supervisor.inspectCli(path.join(f.directory,'cli'),[f.root]);
 const output=path.join(f.directory,'application');
 const result=await supervisor.execute({...f.options,command:'build',output:{path:output}},
  {beforeStage:async()=>[f.root],beforePublication:async()=>{await supervisor.cancel();return true;}});
 assert.equal(result.status,'cancelled');assert.equal(fs.existsSync(output),false);
});
test('Build final validation protects a workspace added after compilation',async t=>{
 const f=await fixture(t,"target=sys.argv[sys.argv.index('-o')+1]\nopen(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')\nos.chmod(target,0o755)");
 await f.supervisor.dispose();realOutputAdapter(f);
 const supervisor=new ProjectSupervisor(f.directory,f.root,'build_roots_'+process.pid+'_'+(++number));f.supervisors.push(supervisor);
 await supervisor.inspectCli(path.join(f.directory,'cli'),[f.root]);
 const added=path.join(f.directory,'added');fs.mkdirSync(added);fs.mkdirSync(path.join(added,'src'));
 const output=path.join(added,'src','application');
 const result=await supervisor.execute({...f.options,command:'build',output:{path:output}},
  {beforeStage:async()=>[f.root],beforePublication:async()=>[f.root,added]});
 assert.equal(result.status,'failed');assert.equal(fs.existsSync(output),false);
});
test('control EOF cleans a running operation even when the host cannot request shutdown',async t=>{
 const f=await fixture(t,"os.write(1,str(os.getpid()).encode());time.sleep(30)");let pid,ready;
 const observed=new Promise(resolve=>ready=resolve);
 const running=f.supervisor.execute(f.options,{stream(name,raw){if(name==='stdout'){pid=Number(raw.toString());ready();}}});
 await observed;f.supervisor.child.stdin.end();
 const result=await running;assert.equal(result.status,'cancelled');await f.supervisor.dispose();
 assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
 assert.equal(await ProjectSupervisor.pending(f.root,f.directory),undefined);
});
test('version probes reject extra output, stderr and nonzero exits',async t=>{
 const f=await fixture(t,'pass');
 await f.supervisor.dispose();
 for(const program of ["print('Mognitio 1.9.0\\nextra')","print('Mognitio 1.9.0');print('noise',file=sys.stderr)","print('Mognitio 1.9.0');sys.exit(3)"]){
  const cli=path.join(f.directory,'cli');
  fs.writeFileSync(cli,'#!/usr/bin/python3\nimport sys\n'+program+'\n');
  const supervisor=new ProjectSupervisor(f.directory,f.root,'probe_'+(++number));
  f.supervisors.push(supervisor);
  await assert.rejects(supervisor.inspectCli(cli,[f.root]),/version response/);
  await supervisor.dispose();
 }
});
test('a hanging probe can be stopped and leaves no recovery hold',async t=>{
 const f=await fixture(t,'pass');
 await f.supervisor.dispose();
 const cli=path.join(f.directory,'cli'),marker=path.join(f.directory,'ready');
 fs.writeFileSync(cli,"#!/usr/bin/python3\nimport time\nopen("+JSON.stringify(marker)+",'w').close()\ntime.sleep(30)\n");
 const supervisor=new ProjectSupervisor(f.directory,f.root,'hang_'+(++number));
 f.supervisors.push(supervisor);
 const rejection=assert.rejects(supervisor.inspectCli(cli,[f.root]),/version response/);
 for(let i=0;i<200 && !fs.existsSync(marker);i++)await wait(10);
 assert(fs.existsSync(marker));
 assert.match(await ProjectSupervisor.pending(f.root,f.directory),/previous operation/);
 await supervisor.cancel();
 await rejection;
 await supervisor.dispose();
 assert.equal(await ProjectSupervisor.pending(f.root,f.directory),undefined);
});
test('a project with a replaced source directory cannot start',async t=>{
 const f=await fixture(t,'pass');
 fs.renameSync(path.join(f.root,'src'),path.join(f.root,'other'));
 fs.symlinkSync('other',path.join(f.root,'src'));
 await assert.rejects(f.supervisor.execute(f.options),/source directory/);
});
test('an abnormal successful compiler leaving descendants cannot request publication',async t=>{
 const f=await fixture(t,"child=os.fork()\nif child==0:\n os.setsid();time.sleep(30)\nelse:\n sys.exit(0)");
 await f.supervisor.dispose();
 const file=path.join(f.directory,'runtime/artifacts.py');
 fs.appendFileSync(file,"\nclass OutputTarget:\n def __init__(self,*args):pass\n def revalidate(self,*args):pass\n def close(self):pass\n");
 const supervisor=new ProjectSupervisor(f.directory,f.root,'abnormal_'+(++number));
 f.supervisors.push(supervisor);
 await supervisor.inspectCli(path.join(f.directory,'cli'),[f.root]);
 const result=await supervisor.execute({...f.options,command:'build',output:{path:path.join(f.root,'app')}},
   {beforeStage:async()=>[f.root],beforePublication:async()=>assert.fail()});
 assert.equal(result.exitCode,0);
 assert.equal(result.status,'failed');
 assert.match(result.error,/descendants/);
 assert(!result.artifact);
});
test('a cancel frame in the same read as execute wins before launch',async t=>{
 const f=await fixture(t,"time.sleep(1)");
 // Batch the two complete wire frames into a single pipe write.
 const input=f.supervisor.child.stdin,write=input.write.bind(input);
 let first;
 input.write=(bytes,cb)=>{
  if(!first){first=bytes;return true;}
  input.write=write;
  return write(Buffer.concat([first,bytes]),cb);
 };
 let started=false;
 const run=f.supervisor.execute(f.options,{started(){started=true;}});
 const cancel=f.supervisor.cancel();
 const [result]=await Promise.all([run,cancel]);
 assert.equal(result.status,'cancelled');
 assert(!started);
});
test('the host can reject a prepared launch, refresh the snapshot and retry exactly once',async t=>{
 const f=await fixture(t,"print(open('src/demo.mgn').read())");
 const events=[];
 const result=await f.supervisor.execute(f.options,{
  beforeLaunch(){events.push('check');return false;},started(){events.push('start');}
 });
 assert.deepEqual(events,['check']);
 assert.equal(result.status,'retry');
 const source='reconfirmed';
 fs.writeFileSync(path.join(f.root,'src/demo.mgn'),source);
 f.inputs.set('src/demo.mgn',Buffer.from(source));
 let output='';
 const retried=await f.supervisor.execute(f.options,{
  beforeLaunch(){events.push('check');return true;},started(){events.push('start');},
  stream(name,raw){output+=raw.toString();}
 });
 assert.equal(retried.exitCode,0);
 assert.deepEqual(events,['check','check','start']);
 assert.equal(output.trim(),source);
});
async function buildFixture(t,id,modify=source=>source){
 const f=await fixture(t,"target=sys.argv[sys.argv.index('-o')+1]\nopen(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')\nos.chmod(target,0o755)");
 await f.supervisor.dispose();realOutputAdapter(f);
 const source=path.join(f.directory,'runtime/supervisor.py');
 fs.writeFileSync(source,modify(fs.readFileSync(source,'utf8')));
 const sup=new ProjectSupervisor(f.directory,f.root,'build_'+id+'_'+(++number));
 f.supervisors.push(sup);
 await sup.inspectCli(path.join(f.directory,'cli'),[f.root]);
 const output=path.join(f.directory,'application');
 return {f,sup,output,options:{...f.options,command:'build',output:{path:output}}};
}
test('the final host check can revoke an earlier publication grant',async t=>{
 const {f,sup,output,options}=await buildFixture(t,'revoke');
 const sequence=[];
 const result=await sup.execute(options,{
  beforeStage:async()=>{sequence.push('stage');return [f.root];},
  beforePublication:async()=>{sequence.push('grant');return [f.root];},
  beforeCommit(){sequence.push('recheck');return false;}
 });
 assert.equal(fs.existsSync(output),false);
 assert.equal(result.status,'cancelled');
 assert.deepEqual(sequence,['stage','grant','recheck']);
});
for(const delivered of [true,false])test('transport loss after rename with publication notification '+delivered,async t=>{
 const {sup,output,options}=await buildFixture(t,'loss',source=>{
  const marker="self.send({'type': 'published', 'artifact': result['artifact']})";
  assert(source.includes(marker));
  // Withhold the final response. Either flush the event or exit before it.
  const indent=source.match(/^ +(?=self.send\(\{'type': 'published')/m)[0];
  return source.replace(marker,delivered ? marker+'\n'+indent+'while self.outgoing: self.poll_control(0.01, lambda _: None)\n'+indent+'os._exit(3)' : 'os._exit(3)');
 });
 const result=await sup.execute(options,{beforeStage:async()=>options.workspaceFolders,beforePublication:async()=>true});
 assert(fs.existsSync(output));
 assert.match(result.error,/cleanup/i);
 assert.equal(result.status,delivered?'finished':'pending');
 assert.equal(result.artifact?.path,delivered?output:undefined);
 assert(result.cleanupPending);
 if(!delivered){
  assert(result.error.includes(output));
  assert.match(result.error,/unknown.*inspect/i);
 }
});

// Exercise the real host, supervisor and filesystem together. Pause on the
// supervisor side so the editor can change after a request has crossed IPC.
async function commandFixture(t,phase){
 const program=[
  "if sys.argv[1]=='build':",
  " target=sys.argv[sys.argv.index('-o')+1]",
  " open(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')",
  " os.chmod(target,0o755)",
  "else:",
  " with open('started','a') as log: log.write(open('src/demo.mgn').read())"
 ].join('\n');
 const f=await fixture(t,program);
 await f.supervisor.dispose();
 realOutputAdapter(f);
 const staged=path.join(f.directory,'staged');
 // Record staging even if the operation subsequently removes all traces.
 fs.appendFileSync(path.join(f.directory,'runtime/artifacts.py'),`
import sys
def observe(event,args):
 if event=='os.mkdir' and str(args[0]).startswith('.mognitio-build-'):
  Path(${JSON.stringify(staged)}).touch()
sys.addaudithook(observe)
`);
 const script=path.join(f.directory,phase==='build'?'cli':'runtime/supervisor.py');
 const waitAt={
  validate:'self.validate(data)',build:'os.chmod(target,0o755)',
  autosave:'self.check_inputs(inputs)',launch:'generated = os.path.join(self.toolchain.private_directory',
  stage:'self.target.stage(generated',grant:'self.target.revalidate(self.publication_folders',
  rename:'self.poll_control(0, lambda _: None)'
 }[phase];
 const code=fs.readFileSync(script,'utf8');
 const start=code.indexOf(waitAt,phase==='rename'?code.indexOf('def may_'):0);
 assert(start>=0);
 const indent=code.slice(code.lastIndexOf('\n',start)+1,start);
 const barrier=[
  ...(phase==='validate'?["self.checks = getattr(self, 'checks', 0) + 1"]:[]),
  'if '+({validate:'self.checks == 2 and ',rename:'self.target.stage_fd is not None and '}[phase]??'')+
    "os.path.exists(os.path.join(self.root, 'pause')):",
  "    os.unlink(os.path.join(self.root, 'pause'))",
  "    open(os.path.join(self.root, 'ready'), 'w').close()",
  "    until = time.monotonic() + 6",
  "    while not os.path.exists(os.path.join(self.root, 'resume')):",
  "        if time.monotonic() > until: raise RuntimeError('Gate timeout')",
  "        time.sleep(.005)",''
 ].join('\n'+indent).replaceAll('self.root',JSON.stringify(f.root));
 fs.writeFileSync(script,code.slice(0,start)+barrier+code.slice(start));
 const active=new Set(),saves=new Set(),messages=[],errors=[],confirmations=[],details=[];
 const disposable=()=>({dispose(){}});
 const uri=file=>({scheme:'file',fsPath:file});
 const watcher={onDidChange:disposable,onDidCreate:disposable,onDidDelete:disposable,dispose(){}};
 const other=path.join(f.directory,'other'),output=path.join(other,'src','app');
 fs.mkdirSync(path.dirname(output),{recursive:true});
 const workspace={
  isTrusted:true,textDocuments:[],workspaceFolders:[{uri:uri(f.root)}],
  getConfiguration:()=>({inspect:()=>({globalValue:path.join(f.directory,'cli')})}),
  createFileSystemWatcher:()=>watcher,
  onDidChangeTextDocument(fn){active.add(fn);return {dispose(){active.delete(fn);}};},
  onDidOpenTextDocument:disposable,onDidCloseTextDocument:disposable,onDidSaveTextDocument(fn){saves.add(fn);return {dispose(){saves.delete(fn);}};},
  onDidChangeWorkspaceFolders:disposable
 };
 const window={
  showQuickPick:async items=>items[0],showInputBox:async()=>output,
  showWarningMessage:async(title,opts,action)=>{confirmations.push(title);details.push(opts?.detail);return action;},
  showErrorMessage:async text=>{errors.push(text);},
  withProgress:async(_,fn)=>fn({report(){}},{onCancellationRequested:disposable}),
  createTerminal({pty}){return {show(){pty.open({columns:100});}};},
  registerTerminalLinkProvider:disposable,onDidCloseTerminal:disposable
 };
 const vscode={workspace,window,env:{uiKind:1},UIKind:{Desktop:1},Uri:{file:uri},RelativePattern:class{},
  ProgressLocation:{Notification:1},EventEmitter:class{fire(text){messages.push(text);}dispose(){}},
  CancellationTokenSource:class{
   token={isCancellationRequested:false,onCancellationRequested:disposable};
   cancel(){this.token.isCancellationRequested=true;}
   dispose(){}
  }};
 const bundle=buildSync({entryPoints:['src/projectCommands.ts'],bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false}).outputFiles[0].text;
 const mod=new Module(__filename);
 // The platform parser has separate tests. Keep this fixture independent
 // of the release fields on the machine running the Linux process tests.
 const localFs={...fs,promises:{...fs.promises,readFile:(file,...args)=>file==='/etc/os-release' ?
  Promise.resolve('ID=ubuntu\nVERSION_ID=26.04\n') : fs.promises.readFile(file,...args)}};
 mod.require=id=>id==='vscode'?vscode:id==='node:fs'?localFs:require(id);
 mod._compile(bundle,__filename);
 const commands=new mod.exports.ProjectCommands(f.directory,()=>undefined);
 t.after(()=>commands.shutdown());
 const edit=(name,text)=>{
  const file=path.join(f.root,name);
  const document={uri:uri(file),isDirty:true,isClosed:false,version:2,getText:()=>text,
   async save(){fs.writeFileSync(file,text);this.isDirty=false;for(const fn of saves)fn(this);return true;}};
  workspace.textDocuments.push(document);
  for(const fn of active)fn({document,contentChanges:[{text}]});
  return document;
 };
 const addFolder=(root=other)=>{
  const folder={uri:uri(root)};
  workspace.workspaceFolders.push(folder);
  commands.foldersChanged({added:[folder],removed:[]});
 };
 const removeFolder=index=>{
  const removed=workspace.workspaceFolders.splice(index,1);
  commands.foldersChanged({added:[],removed});
 };
 const pause=async(op,change,expectedError)=>{
  const marker=name=>path.join(f.root,name);
  fs.writeFileSync(marker('pause'),'');
  const operation=commands.run(op);
  try{
   for(let i=0;i<500 && !fs.existsSync(marker('ready'));i++)await wait(10);
   assert(fs.existsSync(marker('ready')),JSON.stringify({errors,messages}));
   await change();
  }finally{
   fs.writeFileSync(marker('resume'),'');
   await operation;
  }
  if(expectedError)assert.match(errors.join(''),expectedError);
  else assert.deepEqual(errors,[]);
 };
 return {f,commands,pause,confirmations,details,messages,edit,output,staged,addFolder,removeFolder};
}
test('an editor change during supervisor launch preparation requires confirmation before the first child',async t=>{
 const h=await commandFixture(t,'launch');
 await h.pause('test',()=>h.edit('src/demo.mgn','edited after preparation\n'));
 assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'edited after preparation\n');
 assert.equal(h.confirmations.filter(m=>m.includes('Project inputs changed')).length,1);
});
test('an auto-saved edit during validation still requires a fresh approval, without a second save',async t=>{
 const h=await commandFixture(t,'autosave');
 await h.pause('test',async()=>{
  const doc=h.edit('src/demo.mgn','already saved\n');
  await doc.save();
  await h.edit('unrelated.txt','outside the inputs').save();
  doc.save=()=>assert.fail('Auto Save already completed');
 });
 assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'already saved\n');
 assert.equal(h.confirmations.filter(m=>m.includes('Project inputs changed')).length,1);
 assert.match(h.details.at(-1),/Saved: src\/demo\.mgn\nUnsaved: none/);
});
for(const dirty of [false,true])test('overlap during validation blocks '+(dirty?'save':'launch'),async t=>{
 const h=await commandFixture(t,'validate');
 if(dirty)h.edit('src/demo.mgn','do not save');
 await h.pause('test',()=>{
  const nested=path.join(h.f.root,'src','nested');
  fs.mkdirSync(path.join(nested,'src'),{recursive:true});
  fs.copyFileSync(path.join(h.f.root,'mognitio.toml'),path.join(nested,'mognitio.toml'));
  h.addFolder(nested);
 },/overlap/);
 assert.equal(fs.readFileSync(path.join(h.f.root,'src/demo.mgn'),'utf8'),'source snapshot\n');
 assert.equal(fs.existsSync(path.join(h.f.root,'started')),false);
});
test('a newly protected destination blocks staging as well as publication',async t=>{
 const h=await commandFixture(t,'build');
 await h.pause('build',h.addFolder);
 assert.equal(fs.existsSync(h.output),false);
 assert.equal(fs.existsSync(h.staged),false);
});
for(const phase of ['stage','grant','rename']){
 for(const change of ['remove','add'])test(change+' unrelated project at '+phase+' preserves publication',async t=>{
  const h=await commandFixture(t,phase);
  const sibling=path.join(h.f.directory,'sibling');
  fs.mkdirSync(path.join(sibling,'src'),{recursive:true});
  fs.copyFileSync(path.join(h.f.root,'mognitio.toml'),path.join(sibling,'mognitio.toml'));
  if(change==='remove')h.addFolder(sibling);
  await h.pause('build',()=>change==='remove'?h.removeFolder(1):h.addFolder(sibling));
  assert.equal(fs.existsSync(h.staged),true);
  assert.equal(fs.existsSync(h.output),true);
  assert.doesNotMatch(h.messages.join(''),/cancelled/);
 });
 test('removing the selected folder stops publication at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.pause('build',()=>h.removeFolder(0));
  assert.equal(fs.existsSync(h.output),false);
  assert.match(h.messages.join(''),/cancelled/);
 });
 test('adding a protected folder revokes permission at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.pause('build',h.addFolder);
  assert.equal(fs.existsSync(h.staged),phase!=='stage');
  assert.equal(fs.existsSync(h.output),false);
  assert.match(h.messages.join(''),/cancelled/);
 });
 test('an overlapping project revokes permission at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.pause('build',()=>{
   const nested=path.join(h.f.root,'src','nested');
   fs.mkdirSync(path.join(nested,'src'),{recursive:true});
   h.addFolder(nested);
  });
  assert.equal(fs.existsSync(h.output),false);
  assert.match(h.messages.join(''),/cancelled/);
 });
 test('an unsaved entry change revokes replacement at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.commands.run('build');
  const original=fs.statSync(h.output).ino;
  await h.pause('build',()=>h.edit('mognitio.toml','[project]\nname="other"\nroot_namespace="Demo"\n'));
  assert.equal(fs.statSync(h.output).ino,original);
  assert.match(h.messages.join(''),/cancelled/);
 });
}
