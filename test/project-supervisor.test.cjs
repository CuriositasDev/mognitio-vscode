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
function disableSourceWatch(directory){
 const script=path.join(directory,'runtime/supervisor.py');
 const code=fs.readFileSync(script,'utf8');
 const call='self.libc.inotify_add_watch(fd, os.fsencode(path), mask)';
 assert(code.includes(call));
 fs.writeFileSync(script,code.replace(call,'-1'));
}
async function fixture(t,program,setup,nested=false){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mognitio-supervisor-test-'));
 const root=path.join(directory,nested?'workspace':'','project');fs.mkdirSync(root,{recursive:true});fs.mkdirSync(path.join(root,'src'));
 fs.writeFileSync(path.join(root,'mognitio.toml'),'[project]\nname="demo"\nroot_namespace="Demo"\n');
 fs.writeFileSync(path.join(root,'src/demo.mgn'),'source snapshot\n');
 const runtime=path.join(directory,'runtime');fs.mkdirSync(runtime);
 fs.writeFileSync(path.join(runtime,'supervisor.py'),fs.readFileSync('runtime/supervisor.py','utf8').replace('def runtime_directory():',`def runtime_directory():\n    return ${JSON.stringify(runtime)}`));
 fs.writeFileSync(path.join(directory,'cli'),`#!/usr/bin/python3\nimport os,sys,time,signal\nif '--version' in sys.argv:\n print('Mognitio 1.9.0');sys.exit(0)\n${program}\n`);fs.chmodSync(path.join(directory,'cli'),0o755);
 // The lifecycle fixture replaces only the artifact adapter; all transport,
 // process ownership, cancellation and verification logic is production code.
 fs.writeFileSync(path.join(runtime,'artifacts.py'),`import os\nclass Toolchain:\n def __init__(self,cli_path,workspace_folders):\n  self.executable=cli_path;self.private_directory=os.path.dirname(cli_path)\n def describe(self):return {'selected':self.executable,'distribution':self.private_directory,'version':'1.9.0','build':'fixture','identity':{}}\n def revalidate(self):pass\n def close(self):pass\nclass OutputTarget:pass\n`);
 setup?.(directory);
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
test('changed inputs return the affected paths before the project process starts',async t=>{
 const f=await fixture(t,"raise Exception('must not start')");fs.writeFileSync(path.join(f.root,'src/demo.mgn'),'changed');let started=false;
 const result=await f.supervisor.execute(f.options,{started(){started=true;}});
 assert(!started);
 assert.equal(result.status,'retry');
 assert.equal(result.inputsChanged,true);
 assert.deepEqual(result.changedPaths,['src/demo.mgn']);
});
test('cancelled supervisor acknowledges an execute request without starting a child',async t=>{
 const f=await fixture(t,'pass');
 await f.supervisor.cancel();
 let started=false;
 const result=await f.supervisor.execute(f.options,{started(){started=true;}});
 assert.equal(result.status,'cancelled');
 assert(!started);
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
function realOutputAdapter(f,publication=path.resolve('runtime/artifacts.py')){
 const adapter=path.join(f.directory,'runtime/artifacts.py');
 fs.appendFileSync(adapter,`\nimport runpy\nadapter=runpy.run_path(${JSON.stringify(publication)})\nOutputTarget=adapter['OutputTarget']\nfrom pathlib import Path\nOutputTarget.try_lock.__globals__['_runtime_directory']=lambda: Path(${JSON.stringify(path.join(f.directory,'runtime'))})\n`);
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
for(const approved of [true,false])test('a project with a replaced source directory cannot start, approved='+approved,async t=>{
 const f=await fixture(t,'pass');
 fs.renameSync(path.join(f.root,'src'),path.join(f.root,'other'));
 fs.symlinkSync('other',path.join(f.root,'src'));
 await assert.rejects(f.supervisor.execute(f.options,{beforeLaunch:()=>approved}),/source directory/);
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
async function commandFixture(t,phase,consume='src/demo.mgn',nested=false){
 const program=[
  "if os.path.exists('diagnose'):",
  " print('mgn: src/demo.mgn:1:1: type: invalid value [bytes 0,1)',file=sys.stderr);sys.exit(1)",
  "if sys.argv[1]=='build':",
  " target=sys.argv[sys.argv.index('-o')+1]",
  " open(target,'wb').write(b'#!/bin/sh\\nexit 0\\n')",
  " os.chmod(target,0o755)",
  "else:",
  " with open('started','a') as log: log.write(open('src/demo.mgn').read())"
 ].join('\n');
 const f=await fixture(t,program,undefined,nested);
 await f.supervisor.dispose();
 const publication=path.join(f.directory,'publication.py');
 fs.copyFileSync('runtime/artifacts.py',publication);
 realOutputAdapter(f,publication);
 const staged=path.join(f.directory,'staged');
 // Record staging even if the operation subsequently removes all traces.
 fs.appendFileSync(path.join(f.directory,'runtime/artifacts.py'),`
import sys
def observe(event,args):
 if event=='os.mkdir' and str(args[0]).startswith('.mognitio-build-'):
  Path(${JSON.stringify(staged)}).touch()
sys.addaudithook(observe)
`);
 const script=['rename','fsync'].includes(phase)?publication:path.join(f.directory,['build','consume'].includes(phase)?'cli':'runtime/supervisor.py');
 const waitAt={
  saveCheck:'self.validate(data)',preflight:'self.validate(data)',compare:'content = stream.read()',validate:'self.validate(data)',build:'os.chmod(target,0o755)',
  consume:'os.chmod(target,0o755)',monitor:'fd = self.libc.inotify_init1(',approved:'self.check_cancelled()',lookup:'self.check_root()',
  diagnosis:'self.check_inputs(inputs, baseline=launch_stamps)',
  walk:'if any(os.path.islink(os.path.join(parent, name))',finalScan:'self.check_inputs(inputs, launch_stamps)',
  sourceOpen:'before = os.fstat(fd)',sourceRead:'content = stream.read()',
  autosave:'changed_paths = []',launch:'generated = os.path.join(self.toolchain.private_directory',
  stage:'self.target.stage(generated',grant:'self.target.revalidate(self.publication_folders, self.may_write)',
  fsync:'os.fsync(self.parent_fd)',rename:'if may_rename is not None and not may_rename():'
 }[phase];
 const code=fs.readFileSync(script,'utf8');
 const offset=phase==='rename'?code.indexOf('if self.previous is None:',code.indexOf('def publish(')):
   phase==='lookup'?code.indexOf('def settle_inputs('):
   ['preflight','approved'].includes(phase)?code.indexOf('def execute('):0;
 const start=code.indexOf(waitAt,offset);
 assert(start>=0);
 const indent=code.slice(code.lastIndexOf('\n',start)+1,start);
 const check=phase==='saveCheck'?3:phase==='validate'?2:0;
 const barrier=[
  ...(check?["self.checks = getattr(self, 'checks', 0) + 1"]:[]),
  (check?'if self.checks == '+check+' and ':'if ')+
    (phase.startsWith('source')?"name == 'src/demo.mgn' and ":"")+
    "os.path.exists(os.path.join(self.root, 'pause')):",
  "    os.unlink(os.path.join(self.root, 'pause'))",
  "    open(os.path.join(self.root, 'ready'), 'w').close()",
  "    until = time.monotonic() + 6",
  // Read the intermediate source before the editor restores the original.
  ...(phase==='consume'?[
   "    while not os.path.exists('input-ready') and time.monotonic()<until: time.sleep(.005)",
   `    data = open(${JSON.stringify(consume)},'rb').read()`,
   "    open(target,'ab').write(data)",
   "    open('reading','wb').write(data)",
   "    os.rename('reading','consumed')"
  ]:[]),
  "    while not os.path.exists(os.path.join(self.root, 'resume')):",
  "        if time.monotonic() > until: raise RuntimeError('Gate timeout')",
  "        time.sleep(.005)",''
 ].join('\n'+indent).replaceAll('self.root',JSON.stringify(f.root));
 // Instrument the last callback in both rename paths, after all prior checks.
 if(phase==='rename'||phase==='fsync'){
  assert.equal(indent.length,12);
  fs.writeFileSync(script,code.replace('import ctypes','import time\nimport ctypes').replaceAll('\n'+indent+waitAt,'\n'+indent+barrier+waitAt));
 }else fs.writeFileSync(script,code.slice(0,start)+barrier+code.slice(start));
 // Simulate one failed open during input verification. Restore the real
 // file before the host can rescan, without delivering a watcher event.
 if(phase==='autosave')fs.appendFileSync(path.join(f.directory,'runtime/artifacts.py'),`
import os
original_open = os.open
def test_open(file, *args, **kwargs):
    marker = os.path.join(${JSON.stringify(f.root)}, 'miss')
    if isinstance(file, str) and file.endswith('/mognitio.toml') and os.path.exists(marker):
        count = int(Path(marker).read_text())
        if count == 1:
            os.unlink(marker)
            os.rename(file, file + '.away')
            try:
                return original_open(file, *args, **kwargs)
            finally:
                os.rename(file + '.away', file)
        Path(marker).write_text(str(count - 1))
    return original_open(file, *args, **kwargs)
os.open = test_open
`);
 const active=new Set(),saves=new Set(),messages=[],errors=[],confirmations=[],details=[];
 const disposable=()=>({dispose(){}});
 const uri=file=>({scheme:'file',fsPath:file});
 const observers=new Set(),creations=new Set(),deletions=new Set(),hooks={};
 const subscribe=(pattern,set)=>fn=>{
  const item={base:pattern.base?.fsPath,fn};
  set.add(item);return {dispose(){set.delete(item);}};
 };
 const watcher=pattern=>({
  onDidChange:subscribe(pattern,observers),onDidCreate:subscribe(pattern,creations),
  onDidDelete:subscribe(pattern,deletions),dispose(){}
 });
 const fire=(set,name,base)=>{
  const targets=[...set].filter(w=>!base||w.base===base);
  if(base)assert.equal(targets.length,1,'one watcher for '+base);
  for(const w of targets)w.fn(uri(path.join(base??f.root,name)));
 };
 hooks.deleted=(base,name)=>fire(deletions,name,base);
 const notify=name=>fire(observers,name);
 hooks.created=(name,base)=>fire(creations,name,base);
 hooks.workspaceCreated=file=>{
  const global=[...creations].filter(w=>!w.base);
  assert.equal(global.length,1);global[0].fn(uri(file));
 };
 hooks.saved=doc=>{for(const fn of saves)fn(doc);};
 hooks.edited=document=>{for(const fn of active)fn({document,contentChanges:[{text:document.getText()}]});};
 const other=path.join(f.directory,'other'),output=path.join(other,'src','app');
 fs.mkdirSync(path.dirname(output),{recursive:true});
 const workspace={
  isTrusted:true,textDocuments:[],workspaceFolders:[{uri:uri(f.root)}],
  getConfiguration:()=>({inspect:()=>({globalValue:path.join(f.directory,'cli')})}),
  createFileSystemWatcher:watcher,
  onDidChangeTextDocument(fn){active.add(fn);return {dispose(){active.delete(fn);}};},
  onDidOpenTextDocument:disposable,onDidCloseTextDocument:disposable,onDidSaveTextDocument(fn){saves.add(fn);return {dispose(){saves.delete(fn);}};},
  onDidChangeWorkspaceFolders:disposable
 };
 const window={
  showQuickPick:async items=>hooks.pick?hooks.pick(items):items[0],
  showInputBox:async()=>hooks.input?hooks.input():output,
  showWarningMessage:async(title,opts,action)=>{
   confirmations.push(title);details.push(opts?.detail);
   return hooks.prompt?hooks.prompt(title,action):action;
  },
  showErrorMessage:async text=>{errors.push(text);},
  showInformationMessage:async text=>{hooks.information=text;},
  withProgress:async(_,fn)=>fn({report(){}},{onCancellationRequested:disposable}),
  createTerminal({pty}){return hooks.terminal={show(){pty.open({columns:100});},close(){pty.close();}};},
  registerTerminalLinkProvider(provider){hooks.provider=provider;return disposable();},onDidCloseTerminal:disposable
 };
 const vscode={workspace,window,env:{uiKind:1},UIKind:{Desktop:1},Uri:{file:uri},RelativePattern:class{constructor(base){this.base=base;}},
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
 const localFs={...fs,watch:(...args)=>(hooks.watch??fs.watch)(...args),lstatSync:(...args)=>(hooks.lstatSync??fs.lstatSync)(...args),
  promises:{...fs.promises,async realpath(file,...args){
  const resolved=await fs.promises.realpath(file,...args);
  await hooks.resolved?.(file);
  return resolved;
 },async lstat(file,...args){
  if(hooks.lstat)return hooks.lstat(file,...args);
  return fs.promises.lstat(file,...args);
 },async readdir(dir,...args){
  await hooks.enumerate?.(dir);
  return fs.promises.readdir(dir,...args);
 },async open(file,...args){
  const handle=await (hooks.open??fs.promises.open)(file,...args);
  if(hooks.read || hooks.afterRead || hooks.beforeRead){
   const read=handle.readFile.bind(handle);
   handle.readFile=async(...args)=>{
    hooks.beforeRead?.(file,args[0]);
    const value=await read(...args);
    if(file===path.join(f.root,'mognitio.toml'))await hooks.read?.(value);
    await hooks.afterRead?.(file);
    return value;
   };
  }
  return handle;
 },readFile:(file,...args)=>file==='/etc/os-release' ?
  Promise.resolve('ID=ubuntu\nVERSION_ID=26.04\n') : fs.promises.readFile(file,...args)}};
 mod.require=id=>id==='vscode'?vscode:id==='node:fs'?localFs:id==='node:fs/promises'?localFs.promises:require(id);
 mod._compile(bundle,__filename);
 const commands=new mod.exports.ProjectCommands(f.directory,()=>undefined);
 t.after(()=>commands.shutdown());
 const edit=(name,text,file=path.join(f.root,name))=>{
  const document={uri:uri(file),isDirty:true,isClosed:false,version:2,getText:()=>text,
   async save(){fs.writeFileSync(file,text);this.isDirty=false;hooks.saved(this);return true;}};
  workspace.textDocuments.push(document);
  hooks.edited(document);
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
  if(expectedError)assert.match(errors.join('')+messages.join(''),expectedError);
  else assert.deepEqual(errors,[]);
 };
 const alias=()=>{
  const folder=path.join(f.directory,'alias');
  fs.symlinkSync(f.root,folder);
  workspace.workspaceFolders[0]={uri:uri(folder)};
  return folder;
 };
 return {f,commands,pause,confirmations,details,messages,edit,output,staged,addFolder,removeFolder,
  alias,hooks,notify,errors,workspace};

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
  const nested=path.join(h.f.root,'src','nested');
  await h.pause('build',()=>{
   fs.mkdirSync(path.join(nested,'src'),{recursive:true});
   h.addFolder(nested);
  });
  assert.equal(fs.existsSync(h.output),false);
  assert.match(h.messages.join(''),/cancelled.*overlap/i);
  assert(h.messages.join('').includes(nested));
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

const manifestName='mognitio.toml';
const sourceName='src/demo.mgn';
function retarget(alias,target){
 fs.unlinkSync(alias);
 fs.symlinkSync(target,alias);
}
// Exercise independent observers even when the editor host misses a move.
function omitEntryEvents(h,entry){
 const parent=path.dirname(entry),name=path.basename(entry);
 h.hooks.watch=(dir,opts,notify)=>fs.watch(dir,opts,(kind,child)=>{
  if(dir!==parent||child!==name)notify(kind,child);
 });
}
async function priorBuild(h){
 await h.commands.run('build');
 assert.deepEqual(h.errors,[]);
 const state=[...h.commands.states.values()][0];
 state.history.args=['previous'];
 assert(state.history.previous(h.output));
 return state;
}

for(const phase of ['preflight','autosave','launch'])test('cancel before launch preserves the previous Build, '+phase,async t=>{
 const h=await commandFixture(t,phase),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino,doc=h.edit(sourceName,'saved once');
 h.messages.length=0;
 fs.unlinkSync(h.staged);
 await h.pause('build',()=>{
  assert(!doc.isDirty);
  // A concurrent set mismatch must not win over an accepted cancellation.
  if(phase==='autosave')fs.writeFileSync(path.join(h.f.root,'src/extra.mgn'),'extra');
  h.commands.active.get(state.project.key).cancel();
 });
 assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),'saved once');
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert(!fs.existsSync(h.staged));
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 const output=h.messages.join('');
 assert.match(output,/\[Mognitio\] cancelled/);
 assert.doesNotMatch(output,/failed|Exit code/);
 assert.match(output,/Saved: src\/demo\.mgn/);
 // Retain the candidate, but require a new one-time replacement decision.
 await h.commands.run('build');
 assert.match(h.details.at(-1),/Replace previous build/);
 assert.notEqual(fs.statSync(h.output).ino,before);
 assert.deepEqual(h.errors,[]);
});

for(const op of ['run','test','build'])for(const accept of [false,true]){
 test('supervisor first detects an edit at launch, '+op+' accept='+accept,async t=>{
  const h=await commandFixture(t,'autosave'),state=op==='build'&&await priorBuild(h);
  const before=state&&fs.statSync(h.output).ino;
  const added=path.join(h.f.root,'src/new.mgn'),removed=path.join(h.f.root,'src/old.mgn');
  if(op==='run')fs.writeFileSync(removed,'old');
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')&&!accept?undefined:action;
  h.messages.length=0;
  await h.pause(op,()=>{
   // No workspace change or host watcher notification forces a retry.
   if(op==='run'){
    fs.unlinkSync(removed);
    fs.writeFileSync(added,'new');
   }else fs.writeFileSync(path.join(h.f.root,sourceName),'external');
  });
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  const detail=h.details.at(-1);
  if(op==='run'){
   assert.match(detail,/Added: src\/new\.mgn/);
   assert.match(detail,/Removed: src\/old\.mgn/);
  }else assert.match(detail,/Modified: src\/demo\.mgn/);
  if(state){
   assert.equal(fs.statSync(h.output).ino!==before,accept);
   assert(state.history.previous(h.output));
  }else{
   const log=path.join(h.f.root,'started');
   if(accept)assert.equal(fs.readFileSync(log,'utf8'),op==='test'?'external':'source snapshot\n');
   else assert(!fs.existsSync(log));
  }
  assert.match(h.messages.join(''),accept?/Exit code 0/:/\[Mognitio\] cancelled/);
 });
}

for(const kind of ['write','replace','remove','comment'])test('Build input changed during compilation, '+kind,async t=>{
 const h=await commandFixture(t,'build'),state=await priorBuild(h);
 const original=fs.statSync(h.output).ino,bytes=fs.readFileSync(h.output);
 const file=path.join(h.f.root,sourceName);
 h.messages.length=0;
 await h.pause('build',()=>{
  if(kind==='replace'){
   fs.writeFileSync(file+'.tmp','new source');
   fs.renameSync(file+'.tmp',file);
  }else if(kind==='remove')fs.unlinkSync(file);
  else if(kind==='comment')fs.appendFileSync(path.join(h.f.root,manifestName),'\n# comment\n');
  else fs.writeFileSync(file,'new source');
  if(kind==='write')h.notify(sourceName);
 });
 assert.equal(fs.statSync(h.output).ino,original);
 assert.deepEqual(fs.readFileSync(h.output),bytes);
 assert(state.history.previous(h.output));
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert.match(h.messages.join(''),/cancelled.*inputs changed.*not published/i);
 assert.doesNotMatch(h.messages.join(''),/Built |failed/);
 if(kind==='remove')fs.writeFileSync(file,'restored');
 await h.commands.run('build');
 assert.match(h.details.at(-1),/Replace previous build/);
 assert.notEqual(fs.statSync(h.output).ino,original);
 assert.deepEqual(h.errors,[]);
});

test('changed output during compilation still prevents replacement',async t=>{
 const h=await commandFixture(t,'build');
 await priorBuild(h);
 await h.pause('build',()=>{
  fs.writeFileSync(path.join(h.f.root,sourceName),'external');
  fs.writeFileSync(h.output,'another program');
 });
 h.confirmations.length=0;
 await h.commands.run('build');
 assert(!h.confirmations.includes('Confirm Build Project'));
 assert.match(h.errors.join(''),/previously published output changed|not a previous build/i);
 assert.equal(fs.readFileSync(h.output,'utf8'),'another program');
});

function sourceLibrary(h){
 const dir=path.join(h.f.root,'src/lib');
 fs.mkdirSync(dir);
 fs.writeFileSync(path.join(dir,'helper.mgn'),'helper');
 return dir;
}

for(const phase of ['stat','read','supervisor'])for(const accept of [false,true]){
 test('directory moves during '+phase+', accept='+accept,async t=>{
  const h=await commandFixture(t,phase==='supervisor'?'walk':'validate'),dir=sourceLibrary(h);
  const state=await priorBuild(h),before=fs.statSync(h.output).ino;
  const move=()=>fs.renameSync(dir,path.join(h.f.root,'src/library'));
  fs.unlinkSync(h.staged);
  h.hooks.prompt=(title,action)=>{
   if(title==='Confirm Build Project'){
    if(phase==='stat')h.hooks.lstat=(name,...args)=>{
     if(name===dir)move();
     return fs.promises.lstat(name,...args);
    };
    if(phase==='read')h.hooks.enumerate=name=>{if(name===dir)move();};
   }
   if(title.startsWith('Project inputs changed')){
    assert(!fs.existsSync(h.staged));
    if(!accept)return;
   }
   return action;
  };
  if(phase==='supervisor')await h.pause('build',move);
  else await h.commands.run('build');
  assert.deepEqual(h.errors,[]);
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  assert.match(h.details.at(-1),/Removed: src\/lib\/helper\.mgn/);
  assert.match(h.details.at(-1),/Added: src\/library\/helper\.mgn/);
  assert.doesNotMatch(h.details.at(-1),/Temporary:/);
  assert.equal(fs.statSync(h.output).ino!==before,accept);
  assert.equal(fs.existsSync(h.staged),accept);
  assert(state.history.previous(h.output));
 });
}

for(const notify of [false,true])for(const accept of [false,true]){
 test('initial scan loses a listed file, notify='+notify+' accept='+accept,async t=>{
  const h=await commandFixture(t,'validate'),name='src/extra.mgn',file=path.join(h.f.root,name);
  fs.writeFileSync(file,'extra');
  h.hooks.lstat=(target,...args)=>{
   if(target===file){
    h.hooks.lstat=undefined;
    fs.unlinkSync(file);
    if(notify)h.hooks.deleted(h.f.root,name);
   }
   return fs.promises.lstat(target,...args);
  };
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')&&!accept?undefined:action;
  await h.commands.run('test');
  assert.deepEqual(h.errors,[]);
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  assert.match(h.details.at(-1),/Removed: src\/extra\.mgn/);
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),accept);
 });
}

for(const mode of ['file','directory','two retries','chain','chain with delete'])test('initial rename shows both paths, '+mode,async t=>{
 const h=await commandFixture(t,'validate'),directory=mode==='directory';
 const old=directory?sourceLibrary(h):path.join(h.f.root,'src/old.mgn');
 const second=path.join(h.f.root,'src/second.mgn');
 if(!directory)fs.writeFileSync(old,'old');
 if(mode==='two retries')fs.writeFileSync(second,'second');
 // A sibling that was listed but never visited is not a new source.
 const untouched=path.join(h.f.root,'src/untouched');
 fs.mkdirSync(untouched);fs.writeFileSync(path.join(untouched,'other.mgn'),'same');
 let pass=0;
 h.hooks.enumerate=name=>{if(name===path.join(h.f.root,'src'))pass++;};
 h.hooks.lstat=(file,...args)=>{
  const tmp=path.join(h.f.root,'src/tmp.mgn'),dest=path.join(h.f.root,directory?'src/new':'src/new.mgn');
  if(file===old)fs.renameSync(old,mode.startsWith('chain')?tmp:dest);
  if(file===tmp){
   fs.renameSync(tmp,dest);
   if(mode==='chain with delete')h.hooks.deleted(h.f.root,'src/tmp.mgn');
  }
  if(file===second&&pass===2)fs.unlinkSync(file);
  return fs.promises.lstat(file,...args);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 const detail=h.details.at(-1);
 assert.match(detail,directory?/Changed directories: src\/lib\//:/Removed: src\/old\.mgn/);
 assert.match(detail,directory?/Added: src\/new\/helper\.mgn/:/Added: src\/new\.mgn/);
 if(mode==='two retries')assert.match(detail,/second\.mgn/);
 if(mode.startsWith('chain'))assert.match(detail,/Temporary: src\/tmp\.mgn/);
 assert.doesNotMatch(detail,/demo\.mgn|untouched/);
});

function onScan(h,dir,action){
 fs.appendFileSync(path.join(h.f.directory,'runtime/artifacts.py'),`
scan = os.scandir
def move(directory):
    if isinstance(directory, str) and os.path.realpath(directory) == ${JSON.stringify(dir)}:
        ${action}
    return scan(directory)
os.scandir = move
`);
}

// The parent listing is complete, but the child walk never reaches the
// renamed subtree. Restore it before the retry, with no watcher events.
for(const phase of ['host','test','grant'])for(const file of [false,true]){
 test('partial listing remembers a missing input, '+phase+' file='+file,async t=>{
  const h=await commandFixture(t,phase==='grant'?'finalScan':'autosave');
  const dir=sourceLibrary(h),tmp=dir+'.tmp',extra=path.join(h.f.root,'src/extra.mgn');
  fs.writeFileSync(extra,'extra');
  const state=await priorBuild(h),before=fs.statSync(h.output).ino;
  const original=file?extra:dir,hidden=file?extra+'.away':tmp;
  const move=()=>{fs.renameSync(original,hidden);if(file)fs.mkdirSync(tmp);};
  const restore=()=>{fs.renameSync(hidden,original);if(file)fs.rmdirSync(tmp);};
  h.messages.length=0;
  h.hooks.prompt=(title,action)=>{
   if(phase==='host'&&title==='Confirm Test Project'){
    move();
    h.hooks.enumerate=name=>{if(name===tmp)restore();};
   }
   if(!title.startsWith('Project inputs changed'))return action;
  };
  if(phase==='host')await h.commands.run('test');
  else{
   onScan(h,tmp,`os.rename(${JSON.stringify(hidden)}, ${JSON.stringify(original)})`+
    (file?'\n        os.rmdir(directory)':''));
   await h.pause(phase==='test'?'test':'build',move);
  }
  assert(!fs.existsSync(tmp));
  assert.deepEqual(h.errors,[]);
  assert(!fs.existsSync(path.join(h.f.root,'started')));
  assert.equal(fs.statSync(h.output).ino,before);
  assert(state.history.previous(h.output));
  if(phase==='grant')assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
  else assert.deepEqual(h.details.at(-1).split('\n').filter(line=>line.startsWith('Modified:')),
   ['Modified: '+(file?'src/extra.mgn':'src/lib/helper.mgn')]);
 });
}

// Interrupt the walk after one new source was already seen. No workspace
// event reports its brief appearance and the next complete scan is unchanged.
for(const phase of ['host','host reversed','test','build','grant'])test('partial listing retains a temporary source, '+phase,async t=>{
 // Pause at the final walk itself. The live watcher can stop publication
 // as soon as it sees extra.mgn, before opening the child directory.
 const h=await commandFixture(t,phase==='grant'?'finalScan':'autosave');
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const dir=path.join(h.f.root,'src/generated'),child=path.join(dir,phase==='host reversed'?'child':'z'),away=path.join(h.f.root,'away');
 const add=()=>{
  fs.mkdirSync(child,{recursive:true});
  fs.writeFileSync(path.join(dir,'extra.mgn'),'temporary');
 };
 h.messages.length=0;
 h.hooks.prompt=(title,action)=>{
  if(phase.startsWith('host')&&title==='Confirm Test Project'){
   add();
   h.hooks.enumerate=name=>{if(name===child)fs.renameSync(dir,away);};
  }
  if(!title.startsWith('Project inputs changed'))return action;
 };
 if(phase.startsWith('host'))await h.commands.run('test');
 else{
  onScan(h,child,`os.rename(${JSON.stringify(dir)}, ${JSON.stringify(away)})`);
  await h.pause(phase==='test'?'test':'build',add);
 }
 assert(fs.existsSync(away));
 assert.deepEqual(h.errors,[]);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 if(phase==='grant')assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
 else assert.match(h.details.at(-1),/Temporary: src\/generated\/extra\.mgn/);
});

for(const phase of ['initial','host'])for(const accept of [true,false]){
 test('partial listing reports an earlier edit with a deletion, '+phase+' accept='+accept,async t=>{
  const h=await commandFixture(t,'validate'),file=path.join(h.f.root,sourceName);
  const removed=path.join(h.f.root,'src/helper.mgn'),last=path.join(h.f.root,'src/last.mgn');
  fs.writeFileSync(removed,'helper');
  fs.writeFileSync(last,'last');
  const watch=()=>{
   h.hooks.lstat=(target,...args)=>{
    if(target===removed){
     h.hooks.lstat=undefined;
     fs.writeFileSync(file,'revised');
     fs.unlinkSync(removed);
     fs.unlinkSync(last);
    }
    return fs.promises.lstat(target,...args);
   };
  };
  if(phase==='initial')watch();
  h.hooks.prompt=(title,action)=>{
   if(phase==='host'&&title==='Confirm Test Project')watch();
   if(accept||!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run('test');
  assert.deepEqual(h.errors,[]);
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  assert.match(h.details.at(-1),/Modified: src\/demo\.mgn/);
  assert.match(h.details.at(-1),/Removed: src\/helper\.mgn, src\/last\.mgn/);
  const log=path.join(h.f.root,'started');
  if(accept)assert.equal(fs.readFileSync(log,'utf8'),'revised');
  else assert(!fs.existsSync(log));
 });
}

async function consumeIntermediate(h){
 fs.writeFileSync(path.join(h.f.root,'input-ready'),'');
 const marker=path.join(h.f.root,'consumed');
 for(let n=0;n<200&&!fs.existsSync(marker);n++)await wait(10);
 assert.equal(fs.readFileSync(marker,'utf8'),'intermediate');
}

for(const mode of ['watcher','save','silent','first build','late','draft','unchanged','other file']){
 test('Build checks disk history, '+mode,async t=>{
  const cancelled=!['draft','unchanged','other file'].includes(mode);
  const h=await commandFixture(t,mode==='late'?'rename':cancelled?'consume':'build');
  const state=mode!=='first build'&&await priorBuild(h);
  const file=path.join(h.f.root,sourceName),original=fs.readFileSync(file);
  const before=state&&fs.statSync(h.output).ino;
  if(state)fs.unlinkSync(h.staged);
  h.messages.length=0;
  await h.pause('build',async()=>{
   if(mode==='draft'){h.edit(sourceName,'not saved');return;}
   if(mode==='other file'){h.notify('src/notes.txt');return;}
   if(mode==='unchanged'){h.notify(sourceName);return;}
   const write=contents=>{
    fs.writeFileSync(file,contents);
    if(mode==='save')h.hooks.saved({uri:{scheme:'file',fsPath:file},getText:()=>String(contents)});
    else if(mode!=='silent')h.notify(sourceName);
   };
   write('intermediate');
   if(mode!=='late')await consumeIntermediate(h);
   write(original);
  });
  assert.deepEqual(fs.readFileSync(file),original);
  if(!cancelled){
   assert.notEqual(fs.statSync(h.output).ino,before);
   assert.match(h.messages.join(''),/Built /);
   return;
  }
  if(state){
   assert.equal(fs.statSync(h.output).ino,before);
   assert(state.history.previous(h.output));
  }else assert(!fs.existsSync(h.output));
  // Native write notifications stop staging even if the editor is silent.
  assert.equal(fs.existsSync(h.staged),mode==='late');
  assert.match(h.messages.join(''),/cancelled.*Exit code 0.*inputs changed.*not published/i);
  assert.doesNotMatch(h.messages.join(''),/Built |failed/);
 });
}

function interruptScans(h,dir,marker,count,atStage=false){
 fs.appendFileSync(path.join(h.f.directory,'runtime/artifacts.py'),`
scan = os.scandir
def moving(directory):
    marker = Path(${JSON.stringify(marker)})
    if (not isinstance(directory, str) or os.path.realpath(directory) != ${JSON.stringify(dir)}
            or ${atStage?`not os.path.exists(${JSON.stringify(h.staged)}) or `:""}(marker.exists() and marker.stat().st_size >= ${count})):
        return scan(directory)
    with marker.open('a') as f:
        f.write('x')
    os.rename(directory, directory + '.away')
    try:
        return scan(directory)
    finally:
        os.rename(directory + '.away', directory)
os.scandir = moving
`);
}

for(const atStage of [false,true])test('scan limit keeps the previous Build, atStage='+atStage,async t=>{
 const h=await commandFixture(t,'validate'),dir=sourceLibrary(h);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const marker=path.join(h.f.root,'missed');
 fs.unlinkSync(h.staged);
 h.messages.length=0;
 interruptScans(h,dir,marker,8,atStage);
 await h.commands.run('build');
 assert.equal(fs.statSync(marker).size,4);
 assert.equal(fs.existsSync(h.staged),atStage);
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 assert.match(h.messages.join(''),/cancelled.*source tree keeps changing/i);
 assert.doesNotMatch(h.messages.join(''),/failed|Built /);
 assert.deepEqual(h.errors,[]);
 fs.appendFileSync(marker,'xxxx');
 await h.commands.run('build');
 assert.match(h.details.at(-1),/Replace previous build/);
 assert.notEqual(fs.statSync(h.output).ino,before);
});

for(const reader of ['initial','host','supervisor'])for(const repeat of [false,true]){
 test('unstable source directories, '+reader+' repeat='+repeat,async t=>{
  const h=await commandFixture(t,'validate'),dir=sourceLibrary(h);
  const marker=path.join(h.f.root,'missed');
  // Restore the old name before the next scan. No file stamp changes.
  const hook=()=>{
   h.hooks.enumerate=name=>{
    if(name!==dir || (fs.existsSync(marker) && fs.statSync(marker).size>=(repeat?8:1)))return;
    fs.appendFileSync(marker,'x');
    fs.renameSync(dir,dir+'.away');
    try{fs.readdirSync(dir);}finally{fs.renameSync(dir+'.away',dir);}
   };
  };
  if(reader==='supervisor')interruptScans(h,dir,marker,repeat?8:1);
  else if(reader==='initial')hook();
  h.hooks.prompt=(title,action)=>{
   if(title==='Confirm Test Project' && reader==='host')hook();
   return title.startsWith('Project inputs changed')?undefined:action;
  };
  await h.commands.run('test');
  assert(!fs.existsSync(path.join(h.f.root,'started')));
  if(repeat){
   assert.equal(fs.statSync(marker).size,4);
   if(reader==='supervisor')assert.match(h.messages.join(''),/cancelled.*source tree keeps changing/i);
   else assert.match(h.errors.join(''),/inputs changed/i);
  }else{
   assert.deepEqual(h.errors,[]);
   assert.match(h.confirmations.at(-1),/Project inputs changed/);
   assert.match(h.details.at(-1),reader==='initial'?/Changed directories: src\/lib\//:/Modified: src\/lib\/helper\.mgn/);
  }
 });
}

for(const reader of ['host','supervisor'])test('directory scan rejects links, '+reader,async t=>{
 const h=await commandFixture(t,reader==='supervisor'?'walk':'validate'),dir=sourceLibrary(h);
 const link=()=>{fs.renameSync(dir,dir+'.away');fs.symlinkSync(dir+'.away',dir);};
 if(reader==='supervisor')await h.pause('test',link,/links are not supported/i);
 else{
  h.hooks.lstat=(name,...args)=>{
   if(name===dir)link();
   return fs.promises.lstat(name,...args);
  };
  await h.commands.run('test');
  assert.match(h.errors.join(''),/unsafe source directory/i);
 }
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

// Hold the descriptor open in either reader while the directory entry changes.
async function duringSourceRead(h,phase,op,change,error){
 const file=path.join(h.f.root,sourceName);
 if(phase!=='snapshot')return h.pause(op,()=>change(file),error);
 h.hooks.afterRead=read=>{
  if(read!==file)return;
  h.hooks.afterRead=undefined;
  change(file);
 };
 await h.commands.run(op);
 assert(!h.hooks.afterRead);
 if(error)assert.match(h.errors.join(''),error);
 else assert.deepEqual(h.errors,[]);
}

for(const phase of ['snapshot','sourceOpen','sourceRead']){
 for(const replace of [false,true])test('source changes mid-read, '+phase+' replace='+replace,async t=>{
  const h=await commandFixture(t,phase==='snapshot'?'validate':phase),state=await priorBuild(h);
  const original=fs.statSync(h.output).ino;
  fs.unlinkSync(h.staged);
  h.messages.length=0;
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  await duringSourceRead(h,phase,'build',file=>{
   if(replace){
    fs.writeFileSync(file+'.tmp','new source');
    fs.renameSync(file+'.tmp',file);
   }else fs.unlinkSync(file);
   if(phase==='sourceRead'){
    if(replace)h.notify(sourceName);
    else h.hooks.deleted(h.f.root,sourceName);
   }
  });
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  assert(h.details.at(-1).includes((replace?'Modified: ':'Removed: ')+sourceName));
  assert.match(h.messages.join(''),/\[Mognitio\] cancelled/);
  assert(!fs.existsSync(h.staged));
  assert.equal(fs.statSync(h.output).ino,original);
  assert(state.history.previous(h.output));
  if(!replace)fs.writeFileSync(path.join(h.f.root,sourceName),'restored');
  await h.commands.run('build');
  assert.match(h.details.at(-1),/Replace previous build/);
  assert.notEqual(fs.statSync(h.output).ino,original);
  assert.deepEqual(h.errors,[]);
 });

 test('unsafe replacement mid-read, '+phase,async t=>{
  const h=await commandFixture(t,phase==='snapshot'?'validate':phase);
  await duringSourceRead(h,phase,'test',file=>{
   fs.unlinkSync(file);
   fs.writeFileSync(file+'.tmp','linked source');
   fs.linkSync(file+'.tmp',file);
  },/unsafe project input/i);
  assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
  assert(!fs.existsSync(path.join(h.f.root,'started')));
 });
}

for(const kind of ['edit','addition','replacement'])test('snapshot review uses fresh bytes, '+kind,async t=>{
 const phase=kind==='replacement'?'sourceRead':'snapshot',added=kind==='addition';
 const h=await commandFixture(t,phase==='snapshot'?'validate':phase),log=path.join(h.f.root,'started');
 const name=added?'src/extra.mgn':sourceName;
 h.hooks.prompt=(title,action)=>{
  if(title.startsWith('Project inputs changed'))assert(!fs.existsSync(log));
  return action;
 };
 await duringSourceRead(h,phase,'test',file=>{
  if(kind==='replacement'){
   fs.writeFileSync(file+'.tmp','updated');
   fs.renameSync(file+'.tmp',file);
  }else fs.writeFileSync(path.join(h.f.root,name),'updated');
 });
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
 assert(h.details.at(-1).includes((added?'Added: ':'Modified: ')+name));
 assert.equal(fs.readFileSync(log,'utf8'),added?'source snapshot\n':'updated');
});

for(const when of ['open','first stat','last scan'])test('snapshot review sees a disappearing source at '+when,async t=>{
 const h=await commandFixture(t,'validate'),file=path.join(h.f.root,sourceName);
 let scanned=false;
 h.hooks.open=async (name,...args)=>{
  if(name===file && when==='open')fs.unlinkSync(file);
  const fd=await fs.promises.open(name,...args);
  if(name===file && when==='first stat')fs.unlinkSync(file);
  return fd;
 };
 h.hooks.afterRead=name=>{
  if(name===file)h.hooks.enumerate=()=>{scanned=true;};
 };
 h.hooks.lstat=(name,...args)=>{
  if(scanned && name===file)fs.unlinkSync(file);
  return fs.promises.lstat(name,...args);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert.match(h.details.at(-1),/Removed: src\/demo\.mgn/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

test('snapshot rejects repeated disappearances that prevent a stable review',async t=>{
 const h=await commandFixture(t,'validate'),file=path.join(h.f.root,'src/temporary.mgn');
 let vanished=0;
 h.hooks.afterRead=name=>{
  if(name===path.join(h.f.root,sourceName))h.hooks.enumerate=()=>fs.writeFileSync(file,'temporary');
 };
 h.hooks.lstat=(name,...args)=>{
  if(name===file && ++vanished<10)fs.unlinkSync(file);
  return fs.promises.lstat(name,...args);
 };
 await h.commands.run('test');
 assert(vanished>1 && vanished<10);
 assert.match(h.errors.join(''),/Project inputs changed/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

test('snapshot rejects a source read error without offering to continue',async t=>{
 const h=await commandFixture(t,'validate');
 await duringSourceRead(h,'snapshot','test',()=>{
  throw Object.assign(new Error('input read failure'),{code:'EIO'});
 },/input read failure/);
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

test('source disappears between the supervisor listing and file read',async t=>{
 const h=await commandFixture(t,'compare'),file=path.join(h.f.root,'src/other.mgn');
 fs.writeFileSync(file,'original');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',()=>fs.unlinkSync(file));
 assert.match(h.details.at(-1),/Removed: src\/other\.mgn/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

test('unsafe input at launch remains a failure',async t=>{
 const h=await commandFixture(t,'compare'),file=path.join(h.f.root,sourceName);
 await h.pause('test',()=>fs.linkSync(file,path.join(h.f.root,'copy')),/unsafe project input/i);
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert.match(h.messages.join(''),/failed/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const [events,label] of [['create','Added'],['delete','Removed'],['create delete','Temporary'],
 ['delete create','Modified'],['create change','Added'],['change delete','Removed']]){
 test('initial scan retains the first input event, '+events,async t=>{
  const h=await commandFixture(t,'validate'),name='src/other.mgn',file=path.join(h.f.root,name);
  if(!events.startsWith('create'))fs.writeFileSync(file,'original');
  h.hooks.enumerate=()=>{
   h.hooks.enumerate=undefined;
   for(const kind of events.split(' ')){
    if(kind==='delete'){
     fs.unlinkSync(file);
     h.hooks.deleted(h.f.root,name);
    }else{
     fs.writeFileSync(file,kind);
     if(kind==='create')h.hooks.created(name);
     else h.notify(name);
    }
   }
  };
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  await h.commands.run('test');
  assert.match(h.confirmations.at(-1),/^Project inputs changed/);
  assert.deepEqual(h.details.at(-1).split('\n').filter(line=>line.includes(name)),[label+': '+name]);
  assert(!fs.existsSync(path.join(h.f.root,'started')));
  assert.deepEqual(h.errors,[]);
 });
}

for(const phase of ['grant','rename']){
 test('a pending namespace observation blocks replacement at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  const state=await priorBuild(h),original=fs.statSync(h.output).ino;
  const manifest=path.join(h.f.root,manifestName),text=fs.readFileSync(manifest,'utf8');
  let release,observed;
  const seen=new Promise(resolve=>{observed=resolve;});
  const hold=new Promise(resolve=>{release=resolve;});
  t.after(release);
  await h.pause('build',async()=>{
   h.hooks.read=async bytes=>{
    if(String(bytes).includes('Other')){observed();await hold;}
   };
   fs.writeFileSync(manifest,text.replace('Demo','Other'));h.notify(manifestName);
   let timer;
   try {
    await Promise.race([seen,new Promise((_,reject)=>{
     timer=setTimeout(()=>reject(Error('missing manifest observation')),1500);
    })]);
   }finally{clearTimeout(timer);}
   fs.writeFileSync(manifest,text);h.notify(manifestName);
   setTimeout(release,180);
  });
  assert.equal(fs.statSync(h.output).ino,original);
  assert.equal(state.history.retained,false);
 });
 test('a removed workspace alias cannot block publication at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  const sibling=path.join(h.f.directory,'sibling'),alias=sibling+'-alias';
  fs.mkdirSync(path.join(sibling,'src'),{recursive:true});fs.symlinkSync(sibling,alias);
  h.addFolder(alias);
  await h.pause('build',()=>{h.removeFolder(1);fs.renameSync(sibling,sibling+'-moved');});
  assert.equal(fs.existsSync(h.output),true,h.messages.join(''));
 });
 test('a protected output cancellation explains the reason at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.pause('build',h.addFolder);
  assert(!fs.existsSync(h.output));
  assert.match(h.messages.join(''),/protected/i);
 });
}
for(const dirty of [false,true])test('an existing alias becomes an overlapping source before '+(dirty?'save':'launch'),async t=>{
 const h=await commandFixture(t,'validate');
 const sibling=path.join(h.f.directory,'sibling'),alias=sibling+'-alias';
 const nested=path.join(h.f.root,'src','nested');
 for(const folder of [sibling,nested]){
  fs.mkdirSync(path.join(folder,'src'),{recursive:true});
  fs.copyFileSync(path.join(h.f.root,manifestName),path.join(folder,manifestName));
 }
 fs.symlinkSync(sibling,alias);h.addFolder(alias);
 if(dirty)h.edit(sourceName,'wrong project');
 await h.pause('test',()=>retarget(alias,nested),/overlap|workspace changed/i);
 assert.equal(fs.readFileSync(path.join(h.f.root,sourceName),'utf8'),'source snapshot\n');
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});
for(const cause of ['root','entry'])test('supervisor detection clears both histories after restoration of '+cause,async t=>{
 const h=await commandFixture(t,'validate');
 const state=await priorBuild(h);
 const root=h.f.root,old=root+'-old',manifest=path.join(root,manifestName),text=fs.readFileSync(manifest,'utf8');
 await h.pause('test',()=>{
  if(cause==='root'){fs.renameSync(root,old);fs.mkdirSync(root);}
  else fs.writeFileSync(manifest,text.replace('Demo','Other'));
 },/changed|cancelled/i);
 if(cause==='root'){fs.renameSync(root,root+'-replacement');fs.renameSync(old,root);}
 else fs.writeFileSync(manifest,text);
 assert.equal(state.history.retained,false);
 assert(!fs.existsSync(path.join(root,'started')));
});
for(const change of ['hidden input','new source','after Auto Save'])test('external edit during confirmation requires review for '+change,async t=>{
 const h=await commandFixture(t,'validate');
 const name=change==='new source'?'src/new.mgn':sourceName;
 if(change==='after Auto Save')h.edit(name,'saved by editor');
 h.hooks.prompt=async(title,action)=>{
  if(title==='Confirm Test Project'){
   if(change==='after Auto Save')await h.workspace.textDocuments[0].save();
   fs.writeFileSync(path.join(h.f.root,name),'external');h.notify(name);
  }
  return title.startsWith('Project inputs changed')?undefined:action;
 };
 await h.commands.run('test');
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.equal(fs.readFileSync(path.join(h.f.root,name),'utf8'),'external');
});
async function diagnosticLink(h,state,alias){
 const inputs=h.f.inputs,stamps=new Map(),terminal={};let text='';
 for(const name of inputs.keys()){
  const s=fs.statSync(path.join(h.f.root,name),{bigint:true});
  stamps.set(name,[s.dev+':'+s.ino,s.size,s.ctimeNs,s.mtimeNs,s.mode,s.nlink].join(':'));
 }
 h.commands.links.attach(terminal,h.f.root,'mgn: src/demo.mgn:1:1: type: invalid value [bytes 0,1)\n',inputs,
  s=>{text+=s;},100,()=>true,alias,{key:state.project.key,stamps});
 for(let i=0;i<200&&!text;i++)await wait(5);
 const line=text.split('\r\n').find(s=>s.startsWith('M')&&!s.startsWith('Mognitio'));
 assert(line,text);
 const [link]=await h.hooks.provider.provideTerminalLinks({terminal,line});
 assert(link);
 return link;
}
for(const phase of ['validate','rename'])test('a link detecting a root switch invalidates the active operation at '+phase,async t=>{
 const h=await commandFixture(t,phase),alias=h.alias();
 omitEntryEvents(h,alias);
 const state=await priorBuild(h),original=fs.statSync(h.output).ino;
 const link=await diagnosticLink(h,state,alias);
 await h.pause(phase==='rename'?'build':'test',async()=>{
  retarget(alias,h.f.directory);
  await h.hooks.provider.handleTerminalLink(link);
  retarget(alias,h.f.root);
 });
 assert.equal(fs.statSync(h.output).ino,original);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.equal(state.history.retained,false);
});

for(const order of ['watcher first','save first','external rewrite']){
 test('save confirmation distinguishes an editor save from another write, '+order,async t=>{
  const h=await commandFixture(t,'validate');
  const doc=h.edit(sourceName,'editor version');
  h.hooks.prompt=async(title,action)=>{
   if(title==='Save the selected project inputs?'){
    if(order==='watcher first'){
     fs.writeFileSync(doc.uri.fsPath,doc.getText());
     h.notify(sourceName);
     doc.isDirty=false;
     h.hooks.saved(doc);
    }else{
     await doc.save();
     h.notify(sourceName);
     if(order==='external rewrite'){
      fs.writeFileSync(doc.uri.fsPath,'external');
      h.notify(sourceName);
     }
    }
    doc.save=()=>assert.fail('the editor has already saved this document');
   }
   return title.startsWith('Project inputs changed')?undefined:action;
  };
  await h.commands.run('test');
  const review=h.confirmations.filter(m=>m.startsWith('Project inputs changed'));
  assert.equal(review.length,order==='external rewrite'?1:0);
  const log=path.join(h.f.root,'started');
  if(order==='external rewrite')assert(!fs.existsSync(log));
  else assert.equal(fs.readFileSync(log,'utf8'),'editor version');
 });
}

for(const notify of [false,true])test('reconfirmation identifies a rewrite after Auto Save, watcher='+notify,async t=>{
 const h=await commandFixture(t,'validate'),doc=h.edit(sourceName,'editor version');
 h.hooks.prompt=async(title,action)=>{
  if(title==='Save the selected project inputs?'){
   await doc.save();
   await [...h.commands.states.values()][0].review.settled();
   fs.writeFileSync(doc.uri.fsPath,'external contents');
   if(notify)h.notify(sourceName);
  }
  return action;
 };
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'external contents');
 assert.match(h.confirmations.at(-1),/^Project inputs changed/);
 const detail=h.details.at(-1);
 assert.match(detail,/Saved: src\/demo\.mgn\nUnsaved: none/);
 assert.match(detail,/Modified: src\/demo\.mgn/);
 assert.doesNotMatch(detail,/editor version|external contents/);
});

test('reconfirmation lists only changes since the last prompt, including unannounced additions and removals',async t=>{
 const h=await commandFixture(t,'validate');
 const file=name=>path.join(h.f.root,'src',name+'.mgn');
 fs.writeFileSync(file('old'),'old');
 const doc=h.edit(sourceName,'editor version');
 const reviews=[];
 h.hooks.prompt=async(title,action)=>{
  if(title==='Save the selected project inputs?'){
   await doc.save();
   fs.unlinkSync(file('old'));
   fs.writeFileSync(file('追加'),'first');
   fs.writeFileSync(file('z,\nRemoved: example'),'second addition');
  }else if(title.startsWith('Project inputs changed')){
   reviews.push(h.details.at(-1));
   if(reviews.length>1)return;
   fs.writeFileSync(file('追加'),'second');
  }
  return action;
 };
 await h.commands.run('test');
 assert.equal(reviews.length,2);
 assert(reviews[0].includes('Added: "src/z,\\nRemoved: example.mgn", src/追加.mgn'));
 assert.match(reviews[0],/Removed: src\/old\.mgn/);
 assert.doesNotMatch(reviews[0],/Modified:/);
 assert.match(reviews[1],/Modified: src\/追加\.mgn/);
 assert.doesNotMatch(reviews[1],/Added:|Removed:/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const mode of ['complete','partial','closed'])test('cancelling after formatting preserves the save report, '+mode,async t=>{
 const more=mode==='partial';
 const h=await commandFixture(t,'validate'),doc=h.edit(sourceName,'draft');
 if(more){
  fs.writeFileSync(path.join(h.f.root,'src/other.mgn'),'original');
  h.edit('src/other.mgn','later');
 }
 doc.save=async()=>{
  doc.version++;
  doc.getText=()=>'formatted';
  h.hooks.edited(doc);
  fs.writeFileSync(doc.uri.fsPath,doc.getText());
  doc.isDirty=false;
  h.hooks.saved(doc);
  return true;
 };
 h.hooks.prompt=(title,action)=>{
  if(!title.startsWith('Project inputs changed'))return action;
  if(mode==='closed')h.hooks.terminal.close();
 };
 await h.commands.run('test');
 assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),'formatted');
 if(more)assert.equal(fs.readFileSync(path.join(h.f.root,'src/other.mgn'),'utf8'),'original');
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 const output=mode==='closed'?h.hooks.information:h.messages.join('');
 assert.match(output,/cancelled/);
 assert.doesNotMatch(output,/failed|Error:|Exit code/);
 assert.match(output,/Saved: src\/demo\.mgn/);
 assert(output.includes('Unsaved: '+(more?'src/other.mgn':'none')));
 assert.deepEqual(h.errors,[]);
 assert.match(h.details.at(-1),/Modified: src\/demo\.mgn/);
});

test('a delayed unchanged manifest notification permits the approved replacement',async t=>{
 const h=await commandFixture(t,'rename');
 const state=await priorBuild(h),original=fs.statSync(h.output).ino;
 let read=false,released=false;
 await h.pause('build',async()=>{
  h.hooks.read=async()=>{
   read=true;
   await wait(100);
   released=true;
  };
  h.notify(manifestName);
 });
 assert(read&&released);
 assert.notEqual(fs.statSync(h.output).ino,original);
 assert.deepEqual(state.history.args,['previous']);
});
test('an existing source alias is checked at the actual launch checkpoint',async t=>{
 const h=await commandFixture(t,'launch');
 const sibling=path.join(h.f.directory,'sibling');
 fs.mkdirSync(path.join(sibling,'src'),{recursive:true});h.addFolder(sibling);
 await h.pause('test',()=>{
  fs.renameSync(path.join(sibling,'src'),path.join(sibling,'old'));
  fs.symlinkSync(path.join(h.f.root,'src'),path.join(sibling,'src'));
 },/overlap/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

function siblingProject(h,name){
 const directory=path.join(h.f.directory,name);
 fs.mkdirSync(path.join(directory,'src'),{recursive:true});
 for(const file of [manifestName,sourceName])fs.copyFileSync(path.join(h.f.root,file),path.join(directory,file));
 return directory;
}
function removableAlias(h,name){
 const folder=siblingProject(h,name),alias=folder+'-alias';
 fs.symlinkSync(folder,alias);
 h.addFolder(alias);
 return ()=>{
  h.removeFolder(h.workspace.workspaceFolders.findIndex(item=>item.uri.fsPath===alias));
  fs.renameSync(folder,folder+'-moved');
 };
}
for(const choice of ['cancel','independent'])test('project picker revokes an older replacement even on '+choice,async t=>{
 const h=await commandFixture(t,'rename'),alias=h.alias();
 const next=siblingProject(h,'next'),other=siblingProject(h,'independent');
 h.addFolder(other);
 const state=await priorBuild(h),original=fs.statSync(h.output).ino;
 let observed=false;
 await h.pause('build',async()=>{
  retarget(alias,next);
  h.hooks.pick=items=>{
   observed=items.some(item=>item.project?.root===next);
   return choice==='cancel'?undefined:items.find(item=>item.project?.root===other);
  };
  await h.commands.run('test');
  retarget(alias,h.f.root);
 });
 assert(observed);
 assert.equal(fs.existsSync(path.join(other,'started')),choice==='independent');
 assert.equal(fs.statSync(h.output).ino,original);
 assert.equal(state.history.retained,false);
});
test('a history-free diagnostic cannot revive after discovering another project at the same alias',async t=>{
 const h=await commandFixture(t,'launch'),alias=h.alias();
 const next=siblingProject(h,'next');
 fs.writeFileSync(path.join(h.f.root,'diagnose'),'');
 await h.commands.run('test');
 assert.equal(h.commands.states.size,0);
 const terminal=h.hooks.terminal;
 const row=()=>h.messages.join('').split('\r\n').find(s=>s.startsWith('M')&&!s.startsWith('Mognitio'));
 for(let i=0;i<200&&!row();i++)await wait(5);
 assert(row());
 const [link]=await h.hooks.provider.provideTerminalLinks({terminal,line:row()});
 assert(link);
 retarget(alias,next);
 await h.commands.run('test');
 assert(fs.existsSync(path.join(next,'started')));
 retarget(alias,h.f.root);
 let opened=false;
 h.workspace.openTextDocument=async()=>{opened=true;throw Error('stale navigation');};
 await h.hooks.provider.handleTerminalLink(link);
 assert.equal(opened,false);
 assert.match(h.confirmations.at(-1),/Run the command again/);
});
for(const event of ['none','before','after'])test('a late save notification cannot bless external contents, watcher '+event,async t=>{
 const h=await commandFixture(t,'validate');
 const doc=h.edit(sourceName,'editor version');
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?'){
   fs.writeFileSync(doc.uri.fsPath,doc.getText());doc.isDirty=false;
   fs.writeFileSync(doc.uri.fsPath,'external contents');
   if(event==='before')h.notify(sourceName);
   h.hooks.saved(doc);
   if(event==='after')h.notify(sourceName);
   doc.save=()=>assert.fail('the editor already saved this document');
  }
  return title.startsWith('Project inputs changed')?undefined:action;
 };
 await h.commands.run('test');
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),'external contents');
});
test('reselecting an output validates only the new path even if the first now exists',async t=>{
 const h=await commandFixture(t,'grant'),second=path.join(h.f.directory,'second');
 const choices=[h.output,second];
 h.hooks.input=()=>choices.shift();
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Build Project'&&choices.length){
   fs.writeFileSync(h.output,'other owner');
   return 'Choose Another Path';
  }
  return action;
 };
 await h.commands.run('build');
 assert.equal(fs.readFileSync(h.output,'utf8'),'other owner');
 assert.deepEqual(h.errors,[]);
 assert(fs.existsSync(second));
});
test('removing a folder during destination confirmation drops its dangling alias',async t=>{
 const h=await commandFixture(t,'grant'),remove=removableAlias(h,'sibling');
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Build Project')remove();
  return action;
 };
 await h.commands.run('build');
 assert.deepEqual(h.errors,[]);
 assert(fs.existsSync(h.output));
});
for(const phase of ['stage','grant','rename']){
 test('successive folder removals preserve an independent build at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  const first=removableAlias(h,'first'),second=removableAlias(h,'second');
  await h.pause('build',()=>{first();second();});
  assert(fs.existsSync(h.output),h.messages.join(''));
  assert.doesNotMatch(h.messages.join(''),/cancelled/);
 });
 test('a protected addition survives a subsequent removal at '+phase,async t=>{
  const h=await commandFixture(t,phase);
  await h.pause('build',()=>{h.addFolder();h.removeFolder(1);});
  assert(!fs.existsSync(h.output));
  assert.match(h.messages.join(''),/protected/i);
 });
}
test('a source overlap during compilation names the conflicting project in the terminal',async t=>{
 const h=await commandFixture(t,'build');
 const nested=path.join(h.f.root,'src','nested');
 await h.pause('build',()=>{
  fs.mkdirSync(path.join(nested,'src'),{recursive:true});
  fs.copyFileSync(path.join(h.f.root,manifestName),path.join(nested,manifestName));
  h.addFolder(nested);
 });
 assert(!fs.existsSync(h.output));assert(!fs.existsSync(h.staged));
 const result=h.messages.join('');
 assert.match(result,/cancelled/);assert.match(result,/overlap/i);
 assert(result.includes(nested),result);
});

test('a project picker cannot restore a stale selection after a second picker observes an alias change',async t=>{
 const h=await commandFixture(t,'validate'),alias=h.alias();
 const next=siblingProject(h,'next');
 h.hooks.pick=async items=>{
  h.hooks.pick=()=>undefined;
  retarget(alias,next);
  try{await h.commands.run('test');}finally{retarget(alias,h.f.root);}
  return items[0];
 };
 await h.commands.run('test');
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.match(h.errors.join(''),/Workspace changed/);
});
test('a project picker invalidates history even when the changed folder has no manifest',async t=>{
 const h=await commandFixture(t,'validate'),alias=h.alias();
 const state=await priorBuild(h);
 const next=path.join(h.f.directory,'empty');fs.mkdirSync(next);
 retarget(alias,next);
 await h.commands.run('test');
 retarget(alias,h.f.root);
 assert.match(h.errors.join(''),/mognitio.toml/);
 assert(!state.history.retained);
});
test('reselecting an output still rejects a newly chosen protected destination',async t=>{
 const h=await commandFixture(t,'grant'),protectedPath=path.join(h.f.root,'src','app');
 const choices=[h.output,protectedPath];
 h.hooks.input=()=>choices.shift();
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Build Project'&&choices.length){
   fs.writeFileSync(h.output,'other owner');
   return 'Choose Another Path';
  }
  return action;
 };
 await h.commands.run('build');
 assert.equal(fs.readFileSync(h.output,'utf8'),'other owner');
 assert(!fs.existsSync(protectedPath));
 assert.match(h.errors.join(''),/protected/);
});
test('successive folder removals do not ignore an unresolved folder that is still open',async t=>{
 const h=await commandFixture(t,'rename');
 const remove=removableAlias(h,'first');
 removableAlias(h,'second');
 await h.pause('build',()=>{
  remove();
  fs.renameSync(path.join(h.f.directory,'second'),path.join(h.f.directory,'second-moved'));
 });
 assert(!fs.existsSync(h.output));
 assert.match(h.messages.join(''),/protected.*resolve/i);
});

for(const change of ['namespace','comment'])test('observed entry in delayed save verification, '+change,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h);
 const original=fs.statSync(h.output).ino,generation=state.history.generation;
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 const doc=h.edit(manifestName,text);
 let checked=false;
 h.hooks.prompt=async(title,action)=>{
  if(title==='Save the selected project inputs?'){
   doc.isDirty=false;
   fs.writeFileSync(file,change==='namespace'?text.replace('Demo','Other'):text+'# note\n');
   h.hooks.saved(doc);
   await state.review.settled();
   fs.writeFileSync(file,text);
   checked=true;
  }
  return action;
 };
 await h.commands.run('build');
 assert(checked);
 assert.equal(fs.statSync(h.output).ino===original,change==='namespace');
 assert.equal(state.history.generation!==generation,change==='namespace');
 assert.deepEqual(state.history.args,change==='namespace'?[]:['previous']);
 assert.equal(!!state.history.previous(h.output),change==='comment');
});

for(const change of ['namespace','name','comment'])test('observed entry from an old diagnostic before rename, '+change,async t=>{
 const h=await commandFixture(t,'rename'),state=await priorBuild(h);
 const original=fs.statSync(h.output).ino;
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 const link=await diagnosticLink(h,state,h.f.root);
 await h.pause('build',async()=>{
  fs.writeFileSync(file,change==='namespace'?text.replace('Demo','Other'):
    change==='name'?text.replace('demo','other'):text+'# note\n');
  await h.hooks.provider.handleTerminalLink(link);
  fs.writeFileSync(file,text);
  assert.match(h.confirmations.at(-1),/Run the command again/);
 });
 assert.equal(fs.statSync(h.output).ino===original,change!=='comment');
 assert.deepEqual(state.history.args,change==='comment'?['previous']:[]);
 assert.equal(!!state.history.previous(h.output),change==='comment');
});

function temporaryExclusion(h,kind){
 const manifest=path.join(h.f.root,manifestName);
 if(kind==='missing')return async during=>{
  fs.renameSync(manifest,manifest+'.old');
  try{await during();}finally{fs.renameSync(manifest+'.old',manifest);}
 };
 const other=siblingProject(h,'independent'),alias=other+'-alias';
 const nested=path.join(h.f.root,'src','nested');
 fs.mkdirSync(path.join(nested,'src'),{recursive:true});
 fs.copyFileSync(manifest,path.join(nested,manifestName));
 fs.symlinkSync(other,alias);h.addFolder(alias);
 return async during=>{
  retarget(alias,nested);
  try{await during();}finally{retarget(alias,other);}
 };
}
for(const kind of ['missing','overlap'])for(const op of ['run','build']){
 test('picker exclusion blocks '+op+' after the project becomes eligible again, '+kind,async t=>{
  const h=await commandFixture(t,'rename'),exclude=temporaryExclusion(h,kind);
  const state=await priorBuild(h),original=fs.statSync(h.output).ino;
  const inspect=()=>exclude(async()=>{
   await h.commands.run('test');
   assert.match(h.errors.pop()??'',kind==='missing'?/Missing or unsafe/:/Overlapping source/);
  });
  if(op==='run'){
   const doc=h.edit(sourceName,'not approved after exclusion');
   let inspected=false;
   h.hooks.prompt=async(title,action)=>{
    if(title==='Confirm Run Project'){await inspect();inspected=true;}
    return action;
   };
   await h.commands.run('run');
   assert(inspected);
   assert(!fs.existsSync(path.join(h.f.root,'started')));
   assert(doc.isDirty);
  }else{
   await h.pause('build',inspect);
   assert.equal(fs.statSync(h.output).ino,original);
   assert.match(h.messages.join(''),kind==='missing'?/missing|unsafe/i:/overlap/i);
  }
  assert.equal(state.history.retained,false);
 });
}

for(const conflict of [true,false])test('auto-save verification precedes final output validation, conflict='+conflict,async t=>{
 const h=await commandFixture(t,'validate');
 const pending=h.edit(sourceName,'pending source');
 const second='src/other.mgn',file=path.join(h.f.root,second);
 fs.writeFileSync(file,'before');
 const saved=h.edit(second,'saved automatically');
 let verified=false;
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?'){
   fs.writeFileSync(file,saved.getText());saved.isDirty=false;
   // Auto Save completed. Its editor notification has not yet arrived.
   h.hooks.afterRead=read=>{
    if(read!==file||verified)return;
    verified=true;
    if(conflict)fs.writeFileSync(h.output,'existing file');
   };
  }
  return action;
 };
 await h.commands.run('build');
 assert(verified);
 assert.equal(pending.isDirty,conflict);
 assert.equal(fs.readFileSync(pending.uri.fsPath,'utf8'),conflict?'source snapshot\n':'pending source');
 assert.equal(fs.readFileSync(file,'utf8'),'saved automatically');
 if(conflict){
  assert.match(h.errors.join(''),/already exists/);
  assert.equal(fs.readFileSync(h.output,'utf8'),'existing file');
 }else assert(fs.existsSync(h.output));
});

for(const dirty of [false,true])test('validation after folder removal rechecks the workspace before '+(dirty?'save':'launch'),async t=>{
 const h=await commandFixture(t,'validate'),remove=removableAlias(h,'unrelated');
 const doc=dirty?h.edit(sourceName,'approved'):undefined;
 await h.pause('build',remove);
 assert(fs.existsSync(h.output));
 if(doc)assert(!doc.isDirty);
});
test('validation after folder removal still rejects a real output conflict',async t=>{
 const h=await commandFixture(t,'validate'),remove=removableAlias(h,'unrelated');
 const doc=h.edit(sourceName,'pending');
 await h.pause('build',()=>{remove();fs.writeFileSync(h.output,'other');},/already exists/);
 assert(doc.isDirty);
 assert.equal(fs.readFileSync(h.output,'utf8'),'other');
});

test('observed entry during the supervisor byte comparison also clears both candidates',async t=>{
 const h=await commandFixture(t,'compare'),state=await priorBuild(h);
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 await h.pause('test',()=>fs.writeFileSync(file,text.replace('Demo','Other')),/changed|cancelled/i);
 fs.writeFileSync(file,text);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert(!state.history.retained);
});

test('observed entry during a snapshot still counts when the final stamp check fails',async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h);
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 let changed=false;
 h.hooks.beforeRead=(name,encoding)=>{
  if(name===file&&!encoding){fs.writeFileSync(file,text.replace('Demo','Other'));changed=true;}
 };
 h.hooks.afterRead=name=>{if(changed&&name===file)fs.writeFileSync(file,text);};
 await h.commands.run('test');
 assert(changed);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert(!state.history.retained);
});

test('an observed entry read by a diagnostic holds the pending replacement until it settles',async t=>{
 const h=await commandFixture(t,'rename'),state=await priorBuild(h),original=fs.statSync(h.output).ino;
 const link=await diagnosticLink(h,state,h.f.root);
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 let follow,release,read;
 const barrier=new Promise(resolve=>{release=resolve;});
 t.after(release);
 await h.pause('build',async()=>{
  h.hooks.read=async value=>{if(String(value).includes('Other')){read=true;await barrier;}};
  fs.writeFileSync(file,text.replace('Demo','Other'));
  follow=h.hooks.provider.handleTerminalLink(link);
  for(let i=0;i<200&&!read;i++)await wait(5);
  assert(read);
  fs.writeFileSync(file,text);
  setTimeout(release,120);
 });
 await follow;
 assert.equal(fs.statSync(h.output).ino,original);
 assert(!state.history.retained);
});

for(const kind of ['missing','overlap'])test('eligibility loss during diagnostic navigation prevents replacement, '+kind,async t=>{
 const h=await commandFixture(t,'rename'),exclude=temporaryExclusion(h,kind);
 const state=await priorBuild(h),original=fs.statSync(h.output).ino;
 const link=await diagnosticLink(h,state,h.f.root);
 await h.pause('build',()=>exclude(()=>h.hooks.provider.handleTerminalLink(link)));
 assert.equal(fs.statSync(h.output).ino,original);
 assert(!state.history.retained);
});

test('validation after folder removal fails closed on a second unresolved folder still in the workspace',async t=>{
 const h=await commandFixture(t,'validate'),remove=removableAlias(h,'removed');
 removableAlias(h,'staying');
 const doc=h.edit(sourceName,'not saved');
 await h.pause('build',()=>{
  remove();fs.renameSync(path.join(h.f.directory,'staying'),path.join(h.f.directory,'moved'));
 },/resolve/i);
 assert(doc.isDirty);
 assert(!fs.existsSync(h.output));
});

for(const removed of [true,false])test('validation after folder removal at the final launch check, removed='+removed,async t=>{
 const h=await commandFixture(t,'preflight'),remove=removableAlias(h,'unrelated');
 await h.pause('build',()=>{
  if(removed)remove();
  else fs.renameSync(path.join(h.f.directory,'unrelated'),path.join(h.f.directory,'moved'));
 },removed?undefined:/resolve/i);
 assert.equal(fs.existsSync(h.output),removed);
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,0);
});

for(const mode of ['delete','create','silent swap','alias','real','real without link','unrelated']){
 test('Build shares source events across paths, '+mode,async t=>{
  const directory=['delete','create','silent swap'].includes(mode),relative=directory?'src/lib/helper.mgn':'src/extra.mgn';
  const h=await commandFixture(t,mode==='unrelated'?'build':'consume',relative);
  const folder=directory?h.f.root:h.alias(),dir=directory&&sourceLibrary(h);
  const state=await priorBuild(h),before=fs.statSync(h.output).ino;
  const link=!directory&&mode!=='real without link'&&await diagnosticLink(h,state,folder);
  h.messages.length=0;
  await h.pause('build',async()=>{
   if(mode==='unrelated'){
    fs.writeFileSync(path.join(h.f.root,'src/notes.txt'),'notes');
    h.hooks.deleted(h.f.root,'src/unrelated');
    return;
   }
   if(dir){fs.renameSync(dir,dir+'.old');fs.mkdirSync(dir);}
   const file=path.join(h.f.root,relative);
   fs.writeFileSync(file,'intermediate');
   if(mode==='delete')h.hooks.deleted(h.f.root,'src/lib');
   else if(mode!=='silent swap')h.hooks.created(dir?'src/lib':relative,mode==='alias'?folder:h.f.root);
   assert.equal(state.executing.changed,mode!=='silent swap');
   await consumeIntermediate(h);
   fs.unlinkSync(file);
   if(dir){fs.rmdirSync(dir);fs.renameSync(dir+'.old',dir);}
  });
  assert.equal(fs.statSync(h.output).ino===before,mode!=='unrelated');
  assert(state.history.previous(h.output));
  assert.match(h.messages.join(''),mode==='unrelated'?/Built /:/cancelled.*inputs changed/i);
  if(link&&mode!=='unrelated'){
   await h.hooks.provider.handleTerminalLink(link);
   assert.match(h.confirmations.at(-1),/Run the command again/);
  }
 });
}

// A workspace-wide protection watcher can be the only observer. An entire
// directory can also arrive as one event, without child notifications.
for(const phase of ['saveCheck','consume'])for(const via of ['directory','workspace','notes']){
 test('temporary subtree during '+phase+' via '+via,async t=>{
  const single=via==='workspace',notes=via==='notes';
  const name=single?'src/temp.mgn':'src/new/nested/'+(notes?'note.txt':'temp.mgn');
  const h=await commandFixture(t,phase,name),state=await priorBuild(h);
  const draft=phase==='saveCheck'&&h.edit(sourceName,'draft');
  const before=fs.statSync(h.output).ino,dir=path.join(h.f.root,'src/new');
  const file=path.join(h.f.root,name),temporary=path.join(h.f.directory,'temporary');
  h.messages.length=0;
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  await h.pause('build',async()=>{
   if(!single)fs.mkdirSync(path.dirname(file),{recursive:true});
   fs.writeFileSync(file,'intermediate');
   if(single)h.hooks.workspaceCreated(file);
   else h.hooks.created('src/new',h.f.root);
   if(!draft)await consumeIntermediate(h);
   else await state.review.settled();
   fs.renameSync(single?file:dir,temporary);
  });
  assert.equal(fs.statSync(h.output).ino===before,!notes);
  assert(state.history.previous(h.output));
  if(notes)assert.match(h.messages.join(''),/Built /);
  else if(draft){
   assert(draft.isDirty);
   assert.match(h.details.at(-1),/Temporary: src\/(new\/nested\/)?temp\.mgn/);
  }else assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
 });
}

// VS Code may deliver nothing before the compiler exits. A directory
// that had no inputs at launch can still receive a populated subtree.
for(const mode of ['folder','source','note'])test('Build observes silent arrival, '+mode,async t=>{
 const folder=mode==='folder',name=folder?'src/empty/new/extra.mgn':'src/empty/extra.'+(mode==='note'?'txt':'mgn');
 const h=await commandFixture(t,'consume',name),outside=path.join(h.f.directory,'incoming');
 fs.mkdirSync(path.join(h.f.root,'src/empty'));
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const target=path.join(h.f.root,name),at=folder?path.dirname(target):target;
 if(folder)fs.mkdirSync(outside);
 fs.writeFileSync(folder?path.join(outside,'extra.mgn'):outside,'intermediate');
 h.messages.length=0;
 await h.pause('build',async()=>{
  fs.renameSync(outside,at);
  await consumeIntermediate(h);
  fs.renameSync(at,outside);
 });
 assert.equal(fs.statSync(h.output).ino===before,mode!=='note');
 assert.match(h.messages.join(''),mode==='note'?/Built /:/cancelled.*inputs changed/i);
 assert(state.history.previous(h.output));
});

// The editor can report the empty directory before its first file exists.
for(const mode of ['editor','silent','nested','note','review'])test('new directory after inspection, '+mode,async t=>{
 const review=mode==='review',note=mode==='note';
 const name='src/generated/'+(mode==='nested'?'child/':'')+(note?'notes.txt':'helper.mgn');
 const h=await commandFixture(t,review?'saveCheck':'consume',name);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const draft=review&&h.edit(sourceName,'draft'),file=path.join(h.f.root,name);
 // During compilation only the native monitor scans new directories.
 // Wait for its first listing, independently of any editor notification.
 const inspected=path.join(h.f.root,'inspected');
 if(!review){
  const script=path.join(h.f.directory,'runtime/supervisor.py');
  const code=fs.readFileSync(script,'utf8'),point='if initial or subtree:';
  assert(code.includes(point));
  fs.writeFileSync(script,code.replace(point,"if subtree == "+JSON.stringify(path.dirname(name))+": open(os.path.join(root,'inspected'),'w').close()\n        "+point));
 }
 const active=new Set();
 let watching=false;
 h.hooks.watch=(...args)=>{
  const watcher=fs.watch(...args);
  active.add(watcher);
  return watcher.on('close',()=>active.delete(watcher));
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 h.messages.length=0;
 await h.pause(review?'test':'build',async()=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  if(mode!=='silent')h.hooks.created('src/generated',h.f.root);
  await state.settled();
  if(!review){
   for(let i=0;i<300&&!fs.existsSync(inspected);i++)await wait(5);
   assert(fs.existsSync(inspected));
  }
  watching=active.size>0;
  fs.writeFileSync(file,'intermediate');
  if(!review)await consumeIntermediate(h);
  fs.unlinkSync(file);
 });
 assert.equal(fs.statSync(h.output).ino===before,!note);
 assert(state.history.previous(h.output));
 if(review){
  assert(draft.isDirty);
  await new Promise(resolve=>setImmediate(resolve));
  assert(watching);
  assert.equal(active.size,0);
  assert.match(h.details.at(-1),/Temporary: src\/generated\/helper\.mgn/);
  assert(!fs.existsSync(path.join(h.f.root,'started')));
 }else assert.match(h.messages.join(''),note?/Built /:/cancelled.*inputs changed/i);
});

// A link from an earlier run may be the only observer. Compare the disk
// listing to the active operation, not to the older terminal's inputs.
for(const mode of ['added','removed','unchanged'])test('diagnostic scan shares current inputs, '+mode,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h);
 const draft=h.edit(sourceName,h.f.inputs.get(sourceName).toString());
 const link=await diagnosticLink(h,state,h.f.root),extra=path.join(h.f.root,'src/extra.mgn');
 if(mode!=='added')fs.writeFileSync(extra,'extra');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',async()=>{
  if(mode==='added')fs.writeFileSync(extra,'extra');
  if(mode==='removed')fs.unlinkSync(extra);
  let scanned=false;
  h.hooks.enumerate=()=>{scanned=true;};
  await h.hooks.provider.handleTerminalLink(link);
  h.hooks.enumerate=undefined;
  assert(scanned);
  if(mode==='added')fs.unlinkSync(extra);
  if(mode==='removed')fs.writeFileSync(extra,'extra');
 });
 assert.equal(draft.isDirty,mode!=='unchanged');
 assert.equal(fs.existsSync(path.join(h.f.root,'started')),mode==='unchanged');
 if(mode!=='unchanged')assert.match(h.details.at(-1),/src\/extra\.mgn/);
});

for(const phase of ['monitor','approved'])test('prelaunch source arrival, '+phase,async t=>{
 const h=await commandFixture(t,phase),dir=sourceLibrary(h);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 fs.appendFileSync(path.join(h.f.directory,'cli'),"\nwith open(target,'ab') as out: out.write(open('src/lib/extra.mgn','rb').read())\nos.unlink('src/lib/extra.mgn')\n");
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 h.messages.length=0;
 await h.pause('build',()=>fs.writeFileSync(path.join(dir,'extra.mgn'),'intermediate'));
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 assert.doesNotMatch(h.messages.join(''),/Exit code/);
 assert.match(h.details.at(-1),/Added: src\/lib\/extra\.mgn/);
});

for(const command of ['test','run'])for(const mode of ['swap','unchanged','unavailable'])test('compiler source swap, '+command+' '+mode,async t=>{
 const f=await fixture(t,[
  "if sys.argv[1]!='build' and "+(mode==='swap'?'True':'False')+":",
  " os.rename('src','away');os.mkdir('src')",
  " open('src/demo.mgn','w').write('intermediate')",
  " assert open('src/demo.mgn').read()=='intermediate'",
  " os.unlink('src/demo.mgn');os.rmdir('src');os.rename('away','src')",
  "print('mgn: src/demo.mgn:1:1: type: invalid value [bytes 0,1)',file=sys.stderr);sys.exit(1)"
 ].join('\n'),mode==='unavailable'?disableSourceWatch:undefined);
 let text='';
 const result=await f.supervisor.execute({...f.options,command},{stream(_,data){text+=data.toString();}});
 if(mode==='unavailable'){
  assert.equal(result.status,'cancelled');
  assert.match(result.error,/Cannot monitor/);
  assert.equal(text,'');assert.equal(result.confirmedStderr,undefined);
 }else{
  assert.equal(result.exitCode,1);
  assert.match(text,/invalid value/);
  assert.equal(result.confirmedStderr,mode==='unchanged'?text:undefined);
 }
});

for(const phase of ['saveCheck','build'])test('delayed note notification, '+phase,async t=>{
 const h=await commandFixture(t,phase);
 if(phase==='saveCheck')h.edit(sourceName,'draft');
 await h.pause('build',()=>{
  const file=path.join(h.f.root,'src/notes.txt');
  fs.writeFileSync(file,'notes');fs.unlinkSync(file);
  h.hooks.created('src/notes.txt',h.f.root);
 });
 assert.match(h.messages.join(''),/Built /);
 assert(!h.confirmations.some(title=>title.startsWith('Project inputs changed')));
});

// A parent event may be the only notification for a whole new tree.
// Arrange for the grandchild to exist by the time its parent is watched.
function pauseNestedWatch(directory){
 const script=path.join(directory,'runtime/supervisor.py');
 const code=fs.readFileSync(script,'utf8'),point='before = os.lstat(path)';
 assert.equal(code.split(point).length,2);
 fs.writeFileSync(script,code.replace(point,[
  "if path.endswith('/new'): os.makedirs(os.path.join(path,'nested'),exist_ok=True)",
  "if path.endswith('/new/nested') and not os.path.exists(os.path.join(self.root,'consumed')):",
  "    open(os.path.join(self.root,'subscribing'),'w').close()",
  "    until = time.monotonic() + 4",
  "    while not os.path.exists(os.path.join(self.root,'consumed')) and time.monotonic()<until: time.sleep(.005)",point
 ].join('\n            ')));
}

for(const op of ['build','test'])test('nested watch handoff, '+op,async t=>{
 const h=await commandFixture(t,'build'),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 const cli=path.join(h.f.directory,'cli');
 pauseNestedWatch(h.f.directory);
 const script=fs.readFileSync(cli,'utf8');
 const point="if os.path.exists('diagnose'):";
 assert(script.includes(point));
 fs.writeFileSync(cli,script.replace(point,[
  "if os.path.exists('pause'):",
  " os.mkdir('src/new')",
  " until = time.monotonic() + 4",
  " while not os.path.exists('subscribing') and time.monotonic()<until: time.sleep(.005)",
  " name = 'src/new/nested/temp.mgn'",
  " open(name,'w').write('intermediate')",
  " assert 'temp.mgn' in os.listdir('src/new/nested')",
  " data = open(name).read()",
  " os.unlink(name)",
  " open('consumed','w').write(data)",
  " if sys.argv[1]=='test': open('diagnose','w').close()",
  point
 ].join('\n')).replace('os.chmod(target,0o755)',"open(target,'a').write(data);os.chmod(target,0o755)"));
 h.messages.length=0;
 fs.writeFileSync(path.join(h.f.root,'pause'),'');
 fs.writeFileSync(path.join(h.f.root,'resume'),'');
 await h.commands.run(op);
 assert.equal(fs.readFileSync(path.join(h.f.root,'consumed'),'utf8'),'intermediate');
 assert.equal(fs.statSync(h.output).ino,before);
 if(op==='build'){
  assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
  assert(state.history.previous(h.output));
 }else{
  assert.match(h.messages.join(''),/invalid value/);
  assert.match(h.messages.join(''),/Exit code 1/);
  assert.equal(h.commands.links.results.size,0);
 }
});

// A late publication veto alone cannot prove that compilation never ran.
function nextChild(h,command){
 const marker=command==='build'?path.join(h.f.directory,'build-output'):path.join(h.f.root,'started');
 if(command==='build')fs.unlinkSync(marker);
 return ()=>fs.existsSync(marker);
}

for(const [command,phase] of [['run','approved'],['test','approved'],['build','approved'],['build','rename']])
 test('ancestor replacement, '+command+' '+phase,async t=>{
 const h=await commandFixture(t,phase,undefined,true),root=h.f.root,state=await priorBuild(h);
 const before=fs.statSync(h.output).ino,parent=path.dirname(root),started=nextChild(h,command);
 h.messages.length=0;
 fs.unlinkSync(h.staged);
 await h.pause(command,()=>{
  // No MOVE_SELF event for the project itself. Even identical inputs
  // cannot transfer an approval to a different working directory.
  fs.renameSync(parent,parent+'.old');
  fs.cpSync(parent+'.old',parent,{recursive:true});
 });
 assert.equal(started(),phase==='rename');
 if(phase==='approved')assert(!fs.existsSync(h.staged));
 assert.equal(fs.statSync(h.output).ino,before);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

// Exchange only the ancestor while the supervisor subscribes. There is
// no move event for the project itself or its existing source directory.
for(const name of ['src','src/lib'])test('pinned input monitor, '+name,async t=>{
 const extra=name+'/extra.mgn',h=await commandFixture(t,'consume',extra,true);
 if(name!=='src')sourceLibrary(h);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const workspace=path.dirname(h.f.root);
 omitEntryEvents(h,workspace);
 fs.cpSync(workspace,workspace+'.other',{recursive:true});
 const script=path.join(h.f.directory,'runtime/supervisor.py');
 const code=fs.readFileSync(script,'utf8'),call='wd = self.libc.inotify_add_watch(fd, os.fsencode(path), mask)';
 assert(code.includes(call));
 fs.writeFileSync(script,code.replace(call,[
  'workspace = '+JSON.stringify(workspace),
  'swap = initial and path.endswith("/'+name+'")',
  'if swap:',
  '    os.rename(workspace,workspace+".away")',
  '    os.rename(workspace+".other",workspace)',
  call,
  'if swap:',
  '    os.rename(workspace,workspace+".other")',
  '    os.rename(workspace+".away",workspace)',
  '    open(workspace+".swapped","w").close()'
 ].join('\n        ')));
 await h.pause('build',async()=>{
  assert(fs.existsSync(workspace+'.swapped'));
  const file=path.join(h.f.root,extra);
  fs.writeFileSync(file,'intermediate');
  await consumeIntermediate(h);
  fs.unlinkSync(file);
 });
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 assert.match(h.messages.join(''),/inputs changed/i);
});

for(const cmd of ['run','test','build'])test('diagnostic exit survives ancestor replacement, '+cmd,async t=>{
 const h=await commandFixture(t,'diagnosis',undefined,true),state=await priorBuild(h);
 const root=h.f.root,parent=path.dirname(root);
 h.messages.length=0;
 fs.writeFileSync(path.join(root,'diagnose'),'');
 await h.pause(cmd,()=>{
  fs.renameSync(parent,parent+'.old');
  fs.cpSync(parent+'.old',parent,{recursive:true});
 });
 assert.match(h.messages.join(''),/failed.*Exit code 1/);
 assert(!h.commands.links.results.has(h.hooks.terminal));
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const cmd of ['run','test','build'])for(const earlier of [false,true])
 test('monitor close remembers late input, '+cmd+' earlier='+earlier,async t=>{
 const h=await commandFixture(t,'launch'),state=await priorBuild(h);
 const started=nextChild(h,cmd),before=fs.statSync(h.output).ino;
 const script=path.join(h.f.directory,'runtime/supervisor.py'),code=fs.readFileSync(script,'utf8');
 const poll='changes = monitor.poll()';
 assert(code.includes(poll));
 fs.writeFileSync(script,code.replace(poll,[
  'late = os.path.join(self.root,"src/late.mgn")',
  'open(late,"w").close()',
  'os.unlink(late)',poll
 ].join('\n            ')));
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause(cmd,()=>{
  if(earlier)fs.writeFileSync(path.join(h.f.root,sourceName),'external');
  h.addFolder(siblingProject(h,'independent'));
 });
 assert(!started());
 const detail=h.details.at(-1);
 assert.match(detail,/Temporary: src\/late\.mgn/);
 assert.equal(detail.includes('Modified: src/demo.mgn'),earlier);
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
});

for(const kind of ['cli','output','unchanged'])test('pending launch revalidates '+kind,async t=>{
 const h=await commandFixture(t,'approved'),state=await priorBuild(h);
 const cmd=kind==='cli'?'run':'build',started=nextChild(h,cmd);
 let release;
 const pending=new Promise(resolve=>{release=resolve;});
 t.after(release);
 await h.pause(cmd,()=>{
  state.track(pending);
  setTimeout(()=>{
   if(kind==='cli')h.workspace.getConfiguration=()=>({inspect:()=>({globalValue:'/other/mgn'})});
   if(kind==='output')fs.writeFileSync(h.output,'user edit');
   release();
  },80);
 },kind==='cli'?/CLI setting changed/i:kind==='output'?/output changed/i:undefined);
 assert.equal(started(),kind==='unchanged');
 if(kind==='output')assert.equal(fs.readFileSync(h.output,'utf8'),'user edit');
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
});

for(const cmd of ['run','build'])test('obsolete save proof cannot revoke '+cmd,{timeout:10000},async t=>{
 const h=await commandFixture(t,'approved'),state=await priorBuild(h);
 const draft=h.edit(sourceName,'saved'),started=nextChild(h,cmd);
 let release,hit,previous;
 const pending=new Promise(resolve=>{release=resolve;});
 const reading=new Promise(resolve=>{hit=resolve;});
 t.after(release);
 h.hooks.prompt=async(title,action)=>{
  if(title!=='Confirm Test Project')return action;
  previous=state.review;
  h.hooks.afterRead=async file=>{
   if(file===draft.uri.fsPath){h.hooks.afterRead=undefined;hit();await pending;}
  };
  await draft.save();
  await reading;
  fs.writeFileSync(draft.uri.fsPath,'external');
 };
 await h.commands.run('test');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause(cmd,async()=>{
  assert.notEqual(previous,state.review);
  release();
  await previous.settled();
 });
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert(started());
});

test('pinned launch cannot enter a replacement during process creation',async t=>{
 const f=await fixture(t,"print(open('src/demo.mgn').read())",directory=>{
  const script=path.join(directory,'runtime/supervisor.py');
  const code=fs.readFileSync(script,'utf8'),point='process = subprocess.Popen(';
  assert(code.includes(point));
  fs.writeFileSync(script,code.replace(point,[
   "if phase == 'run':",
   "    os.rename(self.root,self.root+'.old')",
   "    shutil.copytree(self.root+'.old',self.root)",
   "    with open(os.path.join(self.root,'src/demo.mgn'),'w') as target: target.write('different project')",point
  ].join('\n        ')));
 });
 let text='';
 await f.supervisor.execute(f.options,{stream:(_,bytes)=>{text+=bytes;}});
 assert.doesNotMatch(text,/different project/);
});

for(const cmd of ['run','test','build'])for(const kind of ['entry','source','lookup','accept','other'])
 test('post-approval editor change, '+cmd+' '+kind,async t=>{
 const h=await commandFixture(t,kind==='lookup'?'lookup':'approved'),root=h.f.root,state=await priorBuild(h);
 const before=fs.statSync(h.output).ino,started=nextChild(h,cmd);
 const proceed=kind==='accept'||kind==='other';
 h.messages.length=0;
 h.hooks.prompt=(title,action)=>!proceed&&title.startsWith('Project inputs changed')?undefined:action;
 let doc;
 await h.pause(cmd,()=>{
  doc=kind==='entry'?h.edit(manifestName,h.f.inputs.get(manifestName).toString().replace('Demo','Other')):
   h.edit(kind==='other'?'notes.txt':sourceName,'late draft');
 },kind==='entry'?/entry changed|cancelled/i:undefined);
 assert.equal(started(),proceed);
 assert.equal(fs.statSync(h.output).ino!==before,cmd==='build'&&proceed);
 assert.equal(doc.isDirty,kind!=='accept');
 if(kind==='entry'){
  assert.deepEqual(state.history.args,[]);
  assert(!state.history.previous(h.output));
 }else{
  assert(state.history.previous(h.output));
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,kind==='other'?0:1);
  if(kind==='accept'&&cmd!=='build')assert.equal(fs.readFileSync(path.join(root,'started'),'utf8'),'late draft');
 }
});

for(const command of ['run','test','build'])for(const kind of ['alias','observer','equivalent','cancel'])
 test('post-approval observation, '+command+' '+kind,async t=>{
 const h=await commandFixture(t,'approved'),alias=h.alias(),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino,text=h.f.inputs.get(manifestName).toString(),started=nextChild(h,command);
 h.messages.length=0;
 await h.pause(command,async()=>{
  if(kind==='alias')retarget(alias,h.f.directory);
  else if(kind==='cancel')h.commands.active.get(state.project.key).cancel();
  else{
   state.observeManifest(Promise.resolve(kind==='observer'?text.replace('Demo','Other'):text+'# same entry\n'));
   state.observeManifest(Promise.resolve(text));
   await state.settled();
  }
 },kind==='observer'?/entry changed|cancelled/i:undefined);
 const valid=kind==='equivalent',retain=valid||kind==='cancel';
 assert.equal(started(),valid);
 assert.equal(fs.statSync(h.output).ino!==before,command==='build'&&valid);
 assert.equal(!!state.history.args.length,retain);
 assert.equal(!!state.history.previous(h.output),retain);
});

for(const method of ['open','lstat'])for(const closed of [false,true])
 test('pending manifest identity, '+method+' closed='+closed,async t=>{
 const h=await commandFixture(t,'rename'),root=h.f.root,state=await priorBuild(h);
 const link=await diagnosticLink(h,state,root),before=fs.statSync(h.output).ino;
 const result=h.commands.links.results.get(link.terminal),manifest=path.join(root,manifestName);
 let release,ready,seen=0;
 const gate=new Promise(resolve=>{release=resolve;});
 const hit=new Promise(resolve=>{ready=resolve;});
 t.after(release);
 await h.pause('build',async()=>{
  h.hooks[method]=async(file,...args)=>{
   if(file===manifest&&++seen===(method==='lstat'?2:1)){
    h.hooks[method]=undefined;
    // Only this diagnostic read sees the lookup failure.
    try{await fs.promises[method](file+'.missing',...args);}
    catch(e){assert.equal(e.code,'ENOENT');ready();await gate;throw e;}
   }
   return fs.promises[method](file,...args);
  };
  h.notify(sourceName);
  await hit;
  if(closed)h.commands.links.close(link.terminal);
  setTimeout(release,160);
 });
 await result.pending;
 assert.equal(fs.statSync(h.output).ino,before);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const command of ['run','test','build'])for(const code of ['ENOTDIR','ENOSPC','ENOENT','EMFILE'])
 test('initial native watch failure, '+command+' '+code,async t=>{
 const h=await commandFixture(t,'launch'),state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const script=path.join(h.f.directory,'runtime/supervisor.py'),src=fs.readFileSync(script,'utf8');
 const call=code==='EMFILE'?'self.libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)':
  'self.libc.inotify_add_watch(fd, os.fsencode(path), mask)';
 const started=nextChild(h,command);
 assert(src.includes(call));
 fs.writeFileSync(script,src.replace(call,"(ctypes.set_errno(__import__('errno')."+code+"), -1)[1]"));
 h.messages.length=0;
 await h.commands.run(command);
 assert(!started());
 assert.equal(fs.statSync(h.output).ino,before);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
 assert.match(h.messages.join('')+h.errors.join(''),/monitor|root|cancelled/i);
});

for(const mode of ['ENOENT','ENOSPC','move','parent','parent namesake','alias','namesake'])
for(const early of mode.startsWith('E')?[false]:[true,false])
 test('review root event, '+mode+' early='+early,async t=>{
 const h=await commandFixture(t,'saveCheck',undefined,true),root=h.f.root,alias=mode==='alias'&&h.alias();
 const state=await priorBuild(h),before=fs.statSync(h.output).ino,draft=h.edit(sourceName,'draft');
 let registered=false;
 h.hooks.watch=(dir,...args)=>{
  if(dir===root){
   registered=true;
   if(mode.startsWith('E'))throw Object.assign(Error('Watch failed'),{code:mode});
  }
  return fs.watch(dir,...args);
 };
 await h.pause('build',async()=>{
  if(!early){
   fs.mkdirSync(path.join(root,'src/generated'));
   h.hooks.created('src/generated',root);
   await state.settled();
   assert(registered);
  }
  if(mode==='move'||mode==='parent'||alias){
   const target=mode==='parent'?path.dirname(root):alias||root;
   fs.renameSync(target,target+'.away');fs.renameSync(target+'.away',target);
  }
  if(mode.endsWith('namesake')){
   const dir=mode==='namesake'?root:path.dirname(root);
   fs.writeFileSync(path.join(dir,path.basename(dir)),'note');
  }
  await wait(60);
 },mode.startsWith('E')?/entry changed|cancelled|monitor/i:undefined);
 const valid=mode.endsWith('namesake');
 assert.equal(draft.isDirty,!valid);
 assert.equal(fs.statSync(h.output).ino!==before,valid);
 assert.equal(!!state.history.args.length,valid);
 assert.equal(!!state.history.previous(h.output),valid);
});

for(const kind of ['root','entry','comment','source'])test('published result drains '+kind,async t=>{
 const h=await commandFixture(t,'fsync'),root=h.f.root,state=await priorBuild(h),before=fs.statSync(h.output).ino;
 h.messages.length=0;
 await h.pause('build',()=>{
  assert.notEqual(fs.statSync(h.output).ino,before);
  if(kind==='root'){fs.renameSync(root,root+'.away');fs.renameSync(root+'.away',root);}
  else if(kind==='source')fs.writeFileSync(path.join(root,sourceName),'edit');
  else{
   const text=h.f.inputs.get(manifestName).toString();
   fs.writeFileSync(path.join(root,manifestName),kind==='entry'?text.replace('Demo','Other'):text+'# comment\n');
  }
 });
 assert.match(h.messages.join(''),/Built /);
 const valid=kind==='source'||kind==='comment';
 assert.equal(!!state.history.args.length,valid);
 assert.equal(!!state.history.previous(h.output),valid);
});

test('retired diagnostic traversal stays out of a rejoined project',async t=>{
 const h=await commandFixture(t,'build'),root=h.f.root,state=await priorBuild(h);
 const link=await diagnosticLink(h,state,root),result=h.commands.links.results.get(link.terminal);
 let resume,ready,visited=false;
 const gate=new Promise(resolve=>{resume=resolve;});
 const hit=new Promise(resolve=>{ready=resolve;});
 t.after(resume);
 h.hooks.enumerate=async dir=>{
  if(dir===path.join(root,'src')){h.hooks.enumerate=undefined;ready();await gate;}
 };
 h.notify(sourceName);await hit;
 h.removeFolder(0);h.addFolder(root);
 fs.renameSync(h.output,h.output+'.old');
 h.messages.length=0;
 await h.pause('build',async()=>{
  const added=path.join(root,'src/new');
  fs.mkdirSync(added);fs.writeFileSync(path.join(added,'note.txt'),'note');
  h.hooks.enumerate=dir=>{if(dir===added)visited=true;};
  resume();await result.pending;
 });
 assert(!visited);
 assert.match(h.messages.join(''),/Built /);
});

for(const lost of ['file','folder'])test('subtree evidence from a partial scan, '+lost,async t=>{
 const h=await commandFixture(t,'saveCheck'),root=h.f.root,state=await priorBuild(h);
 const draft=h.edit(sourceName,'draft'),dir=path.join(root,'src/generated'),extra=path.join(dir,'extra.mgn');
 const missing=path.join(dir,lost==='file'?'missing.mgn':'child');
 // Isolate the directory listing from supplementary child notifications.
 h.hooks.watch=()=>({on(){},close(){}});
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',async()=>{
  fs.mkdirSync(dir);fs.writeFileSync(extra,'temporary');
  if(lost==='file')fs.writeFileSync(missing,'lost');else fs.mkdirSync(missing);
  h.hooks.lstat=async(file,...args)=>{
   if(file===missing){h.hooks.lstat=undefined;fs.rmSync(missing,{recursive:true});}
   return fs.promises.lstat(file,...args);
  };
  h.hooks.created('src/generated',root);
  await state.settled();
  fs.unlinkSync(extra);
 });
 assert(draft.isDirty);
 assert.match(h.details.at(-1),/Temporary: .*src\/generated\/extra\.mgn/);
 if(lost==='file')assert.match(h.details.at(-1),/Temporary: .*src\/generated\/missing\.mgn/);
 assert.doesNotMatch(h.details.at(-1),/src\/demo\.mgn,|Modified: src\/demo\.mgn/);
});

for(const mode of ['replaced','alias','register','error'])test('subscription verifies root, '+mode,async t=>{
 const h=await commandFixture(t,'saveCheck'),root=h.f.root;
 const alias=mode==='alias'?h.alias():undefined,state=await priorBuild(h);
 const draft=h.edit(sourceName,'draft'),original=fs.statSync(h.output).ino;
 const away=path.join(h.f.directory,'original'),other=path.join(h.f.directory,'replacement');
 for(const folder of [root,other])fs.mkdirSync(path.join(folder,'src/generated'),{recursive:true});
 const replace=()=>{fs.renameSync(root,away);fs.renameSync(other,root);};
 let watcher;
 h.hooks.watch=(dir,...args)=>{
  const current=fs.watch(dir,...args);
  if(dir===root){
   watcher=current;
   if(mode==='register')replace();
  }
  return current;
 };
 await h.pause('build',async()=>{
  if(mode==='replaced')replace();
  if(alias)retarget(alias,other);
  try{
   h.hooks.created('src/generated',root);
   await state.settled();
   if(mode==='error')watcher.emit('error',Error('Watch failed'));
  }finally{
   if(alias)retarget(alias,root);
   if(fs.existsSync(away)){fs.renameSync(root,other);fs.renameSync(away,root);}
  }
 },mode==='error'?/entry changed/:undefined);
 assert(draft.isDirty);
 assert.equal(fs.statSync(h.output).ino,original);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const mode of ['closed','open','rejoined','unchanged','launch','saveCheck'])test('pending root identity, '+mode,async t=>{
 const phase=mode==='launch'||mode==='saveCheck'?mode:'rename';
 const h=await commandFixture(t,phase),alias=h.alias(),root=h.f.root;
 omitEntryEvents(h,alias);
 const state=await priorBuild(h),link=await diagnosticLink(h,state,alias);
 const result=h.commands.links.results.get(link.terminal),original=fs.statSync(h.output).ino;
 let ready,resume;
 const started=new Promise(resolve=>{ready=resolve;});
 const gate=new Promise(resolve=>{resume=resolve;});
 t.after(resume);
 const inspect=async()=>{
  if(mode!=='unchanged')retarget(alias,h.f.directory);
  h.hooks.resolved=async name=>{
   if(name===alias){h.hooks.resolved=undefined;ready();await gate;}
  };
  h.notify(sourceName);
  await started;
  retarget(alias,root);
  if(mode==='closed')h.commands.links.close(link.terminal);
 };
 if(mode==='rejoined'){
  await inspect();
  h.removeFolder(0);h.addFolder(alias);
  fs.renameSync(h.output,h.output+'.old');
  h.messages.length=0;
  h.hooks.prompt=async(title,action)=>{
   if(title.startsWith('Confirm ')){resume();await result.pending;}
   return action;
  };
  await h.commands.run('build');
  assert(fs.existsSync(h.output));
  assert.match(h.messages.join(''),/Built /);
 }else{
  let released=false;
  // Only the real path is dirty. Do not send the edit to the old terminal.
  if(phase==='saveCheck')h.workspace.textDocuments.push({
   uri:{scheme:'file',fsPath:path.join(root,sourceName)},isDirty:true,isClosed:false,version:2,
   getText:()=>'draft',async save(){this.isDirty=false;fs.writeFileSync(this.uri.fsPath,'draft');return true;}
  });
  await h.pause('build',async()=>{
   await inspect();
   setTimeout(()=>{released=true;resume();},150);
  });
  assert(released,'operation finished before the root observation');
  if(phase==='saveCheck')assert(h.workspace.textDocuments[0].isDirty);
  await result.pending;
  assert.equal(fs.statSync(h.output).ino===original,mode!=='unchanged');
  if(mode!=='unchanged')assert.deepEqual(state.history.args,[]);
 }
});

for(const phase of ['preflight','monitor'])test('diagnostic scan before native handoff, '+phase,async t=>{
 const h=await commandFixture(t,phase),root=h.f.root,state=await priorBuild(h);
 const link=await diagnosticLink(h,state,root),before=fs.statSync(h.output).ino;
 const dir=path.join(root,'src/generated'),file=path.join(dir,'extra.mgn');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('build',async()=>{
  fs.mkdirSync(dir);fs.writeFileSync(file,'temporary');
  h.notify(sourceName);
  await h.commands.links.results.get(link.terminal).pending;
  fs.unlinkSync(file);fs.rmdirSync(dir);
 });
 assert.equal(fs.statSync(h.output).ino,before);
 assert.match(h.details.at(-1),/Temporary: src\/generated\/extra\.mgn/);
 assert(state.history.previous(h.output));
});

for(const [op,phase] of [['run','approved'],['build','approved'],['build','rename'],['build','build']])
 test('native root move, '+op+' '+phase,async t=>{
 const h=await commandFixture(t,phase),root=h.f.root,state=await priorBuild(h);
 const before=fs.statSync(h.output).ino,other=path.join(h.f.directory,'aside');
 await h.pause(op,async()=>{
  if(phase==='build'){
   const extra=path.join(root,'src/temporary.mgn');
   fs.writeFileSync(extra,'transient');fs.unlinkSync(extra);
   for(let i=0;i<100&&!state.executing.changed;i++)await wait(5);
   assert(state.executing.changed);
  }
  fs.renameSync(root,other);fs.mkdirSync(root);fs.rmdirSync(root);fs.renameSync(other,root);
 });
 assert(!fs.existsSync(path.join(root,'started')));
 assert.equal(fs.statSync(h.output).ino,before);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const overflow of [false,true])test('native registration loss during launch, overflow='+overflow,async t=>{
 const h=await commandFixture(t,'launch'),root=h.f.root,state=await priorBuild(h);
 const script=path.join(h.f.directory,'runtime/supervisor.py');
 const call='self.libc.inotify_add_watch(fd, os.fsencode(path), mask)';
 const code=fs.readFileSync(script,'utf8');
 assert(code.includes(call));
 fs.writeFileSync(script,code.replace(call,"-1 if path.endswith('/fail') else "+call));
 const limit=Number(fs.readFileSync('/proc/sys/fs/inotify/max_queued_events','utf8'));
 const files=['left','right'].map(name=>path.join(root,name));
 for(const file of files)fs.writeFileSync(file,'');
 await h.pause('run',()=>{
  fs.mkdirSync(path.join(root,'src/fail'));
  if(overflow)for(let i=0;i<=limit;i++)fs.closeSync(fs.openSync(files[i%2],'r'));
 },overflow?/overflow/i:/monitor/i);
 assert(!fs.existsSync(path.join(root,'started')));
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const when of ['before','after'])test('diagnostic missing sibling cutoff, '+when,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const link=await diagnosticLink(h,state,root),file=path.join(root,sourceName);
 const missing=path.join(root,'src',when==='before'?'aaa.mgn':'zzz.mgn');
 fs.writeFileSync(missing,'temporary');
 let resume,ready;
 const gate=new Promise(resolve=>{resume=resolve;});
 const started=new Promise(resolve=>{ready=resolve;});
 t.after(resume);
 h.hooks.lstat=async(name,...args)=>{
  if(name===missing)fs.unlinkSync(missing);
  if(name===file){h.hooks.lstat=undefined;ready();await gate;}
  return fs.promises.lstat(name,...args);
 };
 const click=h.hooks.provider.handleTerminalLink(link);
 await started;
 if(when==='after')fs.unlinkSync(missing);
 h.hooks.resolved=async name=>{
  if(name!==file)return;
  h.hooks.resolved=undefined;
  resume();await click;
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!h.hooks.resolved);
 assert.equal(fs.existsSync(path.join(root,'started')),when==='before');
 if(when==='after')assert.match(h.details.at(-1),/Temporary: src\/zzz\.mgn/);
});

for(const depth of ['','one/','one/two/'])for(const keep of [false,true])
 test('initial subtree change, '+depth+'keep='+keep,async t=>{
 const h=await commandFixture(t,'validate'),root=h.f.root;
 const name='src/generated/'+depth+'child.mgn',file=path.join(root,name);
 h.hooks.enumerate=dir=>{
  if(dir!==path.join(root,'src'))return;
  h.hooks.enumerate=undefined;
  fs.mkdirSync(path.dirname(file),{recursive:true});
  h.hooks.created('src/generated',root);
  fs.writeFileSync(file,'content');
  h.notify(name);
  if(!keep)fs.unlinkSync(file);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!fs.existsSync(path.join(root,'started')));
 assert(h.details.at(-1).includes((keep?'Added':'Temporary')+': '+name),h.details.at(-1));
});

// Closing the terminal retires navigation, not the already started check.
for(const mode of ['alias','missing','same'])test('retired terminal root check, '+mode,async t=>{
 const h=await commandFixture(t,'validate'),alias=h.alias(),root=h.f.root;
 omitEntryEvents(h,alias);
 const state=await priorBuild(h),link=await diagnosticLink(h,state,alias);
 const output=fs.statSync(h.output).ino;
 let observed=false;
 h.hooks.prompt=async(title,action)=>{
  if(!title.startsWith('Confirm '))return action;
  const result=h.commands.links.results.get(link.terminal);
  h.hooks.resolved=file=>{
   if(file!==alias)return;
   observed=true;
   h.commands.links.close(link.terminal);
   retarget(alias,root);
  };
  if(mode==='alias')retarget(alias,h.f.directory);
  if(mode==='missing')h.hooks.lstat=async(file,...args)=>{
   if(file===root){
    h.hooks.lstat=undefined;
    observed=true;h.commands.links.close(link.terminal);
    throw Object.assign(Error('Missing project'),{code:'ENOENT'});
   }
   return fs.promises.lstat(file,...args);
  };
  h.notify(sourceName);
  await result.pending;
  h.hooks.resolved=undefined;
  return action;
 };
 await h.commands.run('build');
 assert(observed);
 assert.equal(fs.statSync(h.output).ino===output,mode!=='same');
 if(mode!=='same'){
  assert.deepEqual(state.history.args,[]);
  assert(!state.history.previous(h.output));
 }
});

for(const mode of ['tree','file','recreated','note'])test('review parent notification, '+mode,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const src=path.join(root,'src'),dir=path.join(src,'generated'),away=path.join(h.f.directory,'away');
 const before=fs.statSync(h.output).ino,draft=h.edit(sourceName,'draft');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('build',async()=>{
  fs.mkdirSync(dir);h.hooks.created('src/generated',root);
  await state.settled();
  if(mode==='tree'){
   fs.renameSync(src,away);await wait(40);fs.renameSync(away,src);
  }else{
   if(mode==='recreated'){
    fs.renameSync(dir,away);fs.mkdirSync(dir);
    await wait(40);await state.settled();
   }
   const file=path.join(mode==='recreated'?dir:src,mode==='note'?'note.txt':'extra.mgn');
   fs.writeFileSync(file,'intermediate');fs.unlinkSync(file);
  }
  await wait(40);
 });
 const changed=mode!=='note';
 assert.equal(draft.isDirty,changed);
 assert.equal(fs.statSync(h.output).ino===before,changed);
 if(changed)assert.match(h.details.at(-1),mode==='tree'?/src\/demo\.mgn/:/Temporary: src\/(generated\/)?extra\.mgn/);
});

for(const first of ['opens','source','manifest'])test('shared queue loss after '+first,async t=>{
 const h=await commandFixture(t,'launch'),state=await priorBuild(h),root=h.f.root;
 const before=fs.statSync(h.output).ino,generation=state.history.generation;
 const link=await diagnosticLink(h,state,root),result=h.commands.links.results.get(link.terminal);
 // Use the kernel's queue with alternating opens. Neither name is an input.
 const limit=Number(fs.readFileSync('/proc/sys/fs/inotify/max_queued_events','utf8'));
 const files=['left','right'].map(name=>path.join(root,name));
 for(const file of files)fs.writeFileSync(file,'');
 await h.pause('build',()=>{
  if(first==='source'){
   const file=path.join(root,'src/extra.mgn');
   fs.writeFileSync(file,'temporary');fs.unlinkSync(file);
  }
  if(first==='manifest')fs.appendFileSync(path.join(root,manifestName),'# same entry\n');
  for(let i=0;i<=limit;i++)fs.closeSync(fs.openSync(files[i%2],'r'));
 },/entry|monitor|overflow/i);
 assert(result.reason);
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.generation>generation);
 assert.deepEqual(state.history.args,[]);
 assert(!state.history.previous(h.output));
});

for(const mode of ['source','note'])test('Run verification history, '+mode,async t=>{
 const h=await commandFixture(t,'validate'),root=h.f.root;
 const cli=path.join(h.f.directory,'cli');
 const program=fs.readFileSync(cli,'utf8');
 fs.writeFileSync(cli,program.replace("if os.path.exists('diagnose'):",[
  "if sys.argv[1]=='build':",
  " file="+JSON.stringify(path.join(root,'src',mode==='source'?'extra.mgn':'note.txt')),
  " open(file,'w').close();os.unlink(file)",
  " open("+JSON.stringify(path.join(root,'verified'))+",'w').close()",
  "if True:"
 ].join('\n')));
 await h.commands.run('run');
 assert.deepEqual(h.errors,[]);
 assert(fs.existsSync(path.join(root,'verified')));
 assert.match(h.messages.join(''),/invalid value/);
 const result=h.commands.links.results.get(h.hooks.terminal);
 if(result)for(let i=0;i<100&&!result.reason&&!result.rows.size;i++)await wait(5);
 assert.equal(!!result?.rows.size,mode==='note');
});

for(const depth of ['','nested/','nested/deeper/'])for(const restored of [false,true])test('initial missing child, '+depth+'restored='+restored,async t=>{
 const h=await commandFixture(t,'validate'),root=h.f.root,src=path.join(root,'src');
 const dir=path.join(src,'generated'),file=path.join(dir,depth,'extra.mgn');
 let changed=false,release,paused=false;
 const gate=new Promise(resolve=>{release=resolve;});
 t.after(release);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 h.hooks.enumerate=async name=>{
  if(name!==src)return;
  h.hooks.enumerate=undefined;
  fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'temporary');
  // Let the initial listing overtake the new folder's own watcher.
  h.hooks.lstat=async (target,...args)=>{
   if(target===dir&&!paused){paused=true;await gate;}
   if(target===file){
    h.hooks.lstat=undefined;
    fs.unlinkSync(file);changed=true;
    try{return await fs.promises.lstat(file,...args);}
    finally{if(restored)fs.writeFileSync(file,'created');release();}
   }
   return fs.promises.lstat(target,...args);
  };
  h.hooks.created('src/generated',root);
 };
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(changed);
 assert(!fs.existsSync(path.join(root,'started')));
 assert(h.details.at(-1).includes((restored?'Added':'Temporary')+': src/generated/'+depth+'extra.mgn'),h.details.at(-1));
});

for(const mode of ['realpath','failed close'])test('diagnostic observation boundary, '+mode,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const link=await diagnosticLink(h,state,root),file=path.join(root,sourceName);
 let resume,ready;
 const gate=new Promise(resolve=>{resume=resolve;});
 const started=new Promise(resolve=>{ready=resolve;});
 t.after(resume);
 if(mode==='realpath'){
  h.hooks.resolved=async name=>{
   if(name===file){h.hooks.resolved=undefined;ready();await gate;}
  };
 }else h.hooks.open=async(name,...args)=>{
  const fd=await fs.promises.open(name,...args);
  if(name===file){
   h.hooks.open=undefined;
   const close=fd.close.bind(fd);
   fd.readFile=async()=>{throw Error('read failed before selection');};
   fd.close=async()=>{await close();ready();await gate;};
  }
  return fd;
 };
 const click=h.hooks.provider.handleTerminalLink(link);
 await started;
 fs.writeFileSync(file,'current');
 h.hooks.resolved=async name=>{
  if(name===file){h.hooks.resolved=undefined;resume();await click;}
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!h.hooks.resolved);
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')),h.details.at(-1));
 assert.equal(fs.readFileSync(path.join(root,'started'),'utf8'),'current');
});

for(const op of ['run','build','comment'])test('retired terminal entry read, '+op,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const before=fs.statSync(h.output).ino,link=await diagnosticLink(h,state,root);
 const file=path.join(root,manifestName),original=fs.readFileSync(file,'utf8');
 const next=op==='comment'?original+'# comment\n':original.replace('Demo','Other');
 let observed=false;
 h.hooks.prompt=async(title,action)=>{
  if(!title.startsWith('Confirm '))return action;
  let count=0;
  h.hooks.lstat=async(name,...args)=>{
   if(name===file&&++count===2){
    h.hooks.lstat=undefined;
    h.commands.links.close(link.terminal);
    fs.writeFileSync(file,next);
   }
   return fs.promises.lstat(name,...args);
  };
  h.hooks.read=value=>{if(value.toString()===next)observed=true;};
  await h.hooks.provider.handleTerminalLink(link);
  fs.writeFileSync(file,original);
  return action;
 };
 await h.commands.run(op==='build'?'build':'run');
 assert(observed);
 assert.equal(fs.statSync(h.output).ino,before);
 assert.equal(fs.existsSync(path.join(root,'started')),op==='comment');
 if(op!=='comment'){
  assert.match(h.errors.join('')+h.messages.join(''),/entry changed/i);
  assert(!state.history.previous(h.output));
  assert.deepEqual(state.history.args,[]);
 }
});

for(const change of ['replace','same name','outside','sibling'])test('directory event order, '+change,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const before=fs.statSync(h.output).ino,draft=h.edit(sourceName,'edited');
 const parent=path.join(root,'src/existing'),dir=path.join(parent,'generated'),away=path.join(h.f.directory,'away');
 fs.mkdirSync(parent);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause(change==='replace'?'build':'test',async()=>{
  fs.mkdirSync(dir);
  h.hooks.created('src/existing/generated',root);
  await state.settled();
  if(change==='replace'){
   h.hooks.resolved=name=>{
    if(name!==dir)return;
    h.hooks.resolved=undefined;
    fs.renameSync(dir,away);fs.mkdirSync(dir);
   };
   h.hooks.workspaceCreated(dir);
   await state.settled();
   assert(!h.hooks.resolved);
   await wait(35);
  }
  if(change==='outside')fs.renameSync(parent,away);
  if(change==='same name'||change==='sibling')fs.writeFileSync(path.join(parent,change==='same name'?'existing':'sibling'),'');
  const tmp=path.join(change==='outside'?away:parent,'generated/extra.mgn');
  fs.writeFileSync(tmp,'transient');fs.unlinkSync(tmp);
  if(change==='same name'||change==='sibling')fs.renameSync(parent,away);
  await wait(40);
 });
 assert.equal(draft.isDirty,change!=='outside');
 assert.equal(fs.existsSync(path.join(root,'started')),change==='outside');
 assert.equal(fs.statSync(h.output).ino,before);
 if(change!=='outside')assert.match(h.details.at(-1),/Temporary: src\/existing\/generated\/extra\.mgn/);
});

for(const mode of ['source','silent','note'])test('native input history reaches previous link, '+mode,async t=>{
 const h=await commandFixture(t,'build'),state=await priorBuild(h),root=h.f.root;
 const before=fs.statSync(h.output).ino,link=await diagnosticLink(h,state,root);
 const result=h.commands.links.results.get(link.terminal),note=mode==='note';
 const dir=path.join(root,'src/temp'),file=path.join(dir,note?'note.txt':'sub.mgn');
 h.messages.length=0;
 await h.pause('build',async()=>{
  fs.mkdirSync(dir);fs.writeFileSync(file,'temporary');
  if(mode!=='silent')h.hooks.created('src/temp',root);
  if(!note){
   for(let i=0;i<200&&!result.reason;i++)await wait(5);
   fs.unlinkSync(file);fs.rmdirSync(dir);
   assert(result.reason,'the old link should expire before the compiler exits');
  }
 });
 assert.equal(fs.statSync(h.output).ino===before,!note);
 assert.match(h.messages.join(''),note?/Built /:/cancelled.*inputs changed/i);
 assert(state.history.previous(h.output));
 assert.equal(!!result.reason,!note);
 if(!note){
  assert.equal(result.inputs,undefined);
  let opened=false;
  h.workspace.openTextDocument=()=>{opened=true;throw Error('should not open');};
  await h.hooks.provider.handleTerminalLink(link);
  assert(!opened);
 }
});

for(const phase of ['scan first','notification first','already listed'])test('initial folder membership, '+phase,async t=>{
 const h=await commandFixture(t,'validate'),root=h.f.root,src=path.join(root,'src');
 const dir=path.join(src,'generated'),file=path.join(dir,'new.mgn');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 let release,first=false;
 const resumed=new Promise(resolve=>{release=resolve;});
 if(phase==='already listed'){fs.mkdirSync(dir);fs.writeFileSync(file,'original');}
 h.hooks.enumerate=async name=>{
  if(name===src&&!first&&phase!=='already listed'){
   fs.mkdirSync(dir);fs.writeFileSync(file,'new');
   h.hooks.created('src/generated',root);
   if(phase==='notification first')await resumed;
  }
  if(name===dir&&!first){
   first=true;
   if(phase==='scan first')await resumed;
  }
 };
 h.hooks.resolved=name=>{
  if(name!==file)return;
  h.hooks.resolved=undefined;
  if(phase==='already listed')h.hooks.created('src/generated',root);
  release();
 };
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(first&&!h.hooks.resolved);
 assert(!fs.existsSync(path.join(root,'started')));
 assert.match(h.details.at(-1),phase==='already listed'?/Modified: src\/generated\/new\.mgn/:/Added: src\/generated\/new\.mgn/);
});

for(const change of ['edited','added','removed','later','interrupted'])test('diagnostic listing cutoff, '+change,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const dir=path.join(root,'src/last'),file=path.join(root,sourceName);
 fs.mkdirSync(dir);
 const link=await diagnosticLink(h,state,root);
 const extra=path.join(root,'src/extra.mgn'),late=path.join(dir,'late.mgn');
 const changed=change==='later'||change==='interrupted';
 if(change==='removed')fs.writeFileSync(extra,'old');
 let resume,ready;
 const gate=new Promise(resolve=>{resume=resolve;});
 const started=new Promise(resolve=>{ready=resolve;});
 h.hooks.enumerate=async name=>{
  if(name===dir){h.hooks.enumerate=undefined;ready();await gate;}
 };
 const click=h.hooks.provider.handleTerminalLink(link);
 await started;
 if(change==='added')fs.writeFileSync(extra,'added before selection');
 else if(change==='removed')fs.unlinkSync(extra);
 else fs.writeFileSync(file,'before selection');
 h.hooks.resolved=async name=>{
  if(name!==file)return;
  h.hooks.resolved=undefined;
  if(changed)fs.writeFileSync(late,'temporary');
  if(change==='interrupted')h.hooks.lstat=async (name,...args)=>{
   if(name===late){h.hooks.lstat=undefined;fs.unlinkSync(late);}
   return fs.promises.lstat(name,...args);
  };
  resume();await click;
  if(change==='later')fs.unlinkSync(late);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!h.hooks.resolved);
 assert.equal(fs.existsSync(path.join(root,'started')),!changed);
 if(changed){
  assert.match(h.details.at(-1),/src\/last\/late\.mgn/);
  assert.doesNotMatch(h.details.at(-1),/Modified: src\/demo\.mgn/);
 }
});

// The parent is already watched, but its first listing has not happened.
// The child may disappear entirely before we can subscribe to it.
for(const mode of ['build','test','notes','linked notes','resized notes','clicked notes','delayed notes','closed notes'])test('unlisted child directory, '+mode,async t=>{
 const h=await commandFixture(t,'build'),state=await priorBuild(h);
 const root=h.f.root,before=fs.statSync(h.output).ino;
 const script=path.join(h.f.directory,'runtime/supervisor.py'),cli=path.join(h.f.directory,'cli');
 const point="source = os.path.join(root, subtree or 'src')";
 const code=fs.readFileSync(script,'utf8');
 assert(code.includes(point));
 fs.writeFileSync(script,code.replace('before = os.lstat(path)',
  "if path.endswith('/new'): os.makedirs(os.path.join(path,'nested'),exist_ok=True)\n            before = os.lstat(path)")
  .replace(point,[
   "if subtree == 'src/new':",
   "    open(os.path.join(root,'listing'),'w').close()",
   "    until = time.monotonic() + 5",
   "    while not os.path.exists(os.path.join(root,'listed')) and time.monotonic()<until: time.sleep(.005)",point
  ].join('\n    ')));
 const notes=mode.endsWith('notes');
 let click,opened=false;
 const link=mode.includes(' notes')?await diagnosticLink(h,state,root):undefined;
 if(!notes)fs.writeFileSync(cli,fs.readFileSync(cli,'utf8').replace("if os.path.exists('diagnose'):",[
  "os.mkdir('src/new')",
  "until = time.monotonic() + 4",
  "while not os.path.exists('listing') and time.monotonic()<until: time.sleep(.005)",
  "name='src/new/nested/temp.mgn'",
  "open(name,'w').write('intermediate')",
  "assert 'temp.mgn' in os.listdir('src/new/nested')",
  "data=open(name).read()",
  "os.unlink(name);os.rmdir('src/new/nested')",
  "open('listed','w').write(data)",
  "if sys.argv[1]=='test':"
 ].join('\n')).replace('os.chmod(target,0o755)',"open(target,'a').write(data);os.chmod(target,0o755)"));
 h.messages.length=0;
 if(notes)await h.pause('build',async()=>{
  fs.mkdirSync(path.join(root,'src/new'));
  for(let i=0;i<300&&!fs.existsSync(path.join(root,'listing'));i++)await wait(5);
  assert(fs.existsSync(path.join(root,'listing')));
  fs.writeFileSync(path.join(root,'src/new/nested/note.txt'),'notes');
  h.hooks.created('src/new',root);
  if(mode==='resized notes'){
   h.commands.links.resize(link.terminal,20);
   await wait(100);
  }
  if(mode==='clicked notes'){
   h.workspace.openTextDocument=()=>{opened=true;throw Error('stop after the open request');};
   click=h.hooks.provider.handleTerminalLink(link);
   await wait(80);
  }
  if(mode==='closed notes')h.hooks.resolved=name=>{
   if(name===path.join(root,'src/new')){
    h.hooks.resolved=undefined;
    h.commands.links.close(link.terminal);
   }
  };
  if(mode==='delayed notes'||mode==='closed notes')h.notify(sourceName);
  for(const result of h.commands.links.results.values())await result.pending;
  await state.settled();
  if(mode==='closed notes')assert(!h.hooks.resolved);
  fs.writeFileSync(path.join(root,'listed'),'');
 });
 else{
  await h.commands.run(mode);
  assert.equal(fs.readFileSync(path.join(root,'listed'),'utf8'),'intermediate');
 }
 if(click){await click;assert(opened);}
 if(mode==='delayed notes')assert(!h.commands.links.results.get(link.terminal).reason);
 if(mode==='resized notes'){
  const result=h.commands.links.results.get(link.terminal);
  for(let i=0;i<100&&result.generation<3;i++)await wait(5);
  assert(!result.reason&&result.generation>=3);
 }
 if(mode==='test'){
  assert.match(h.messages.join(''),/invalid value/);
  assert.equal(h.commands.links.results.size,0);
 }else{
  assert.equal(fs.statSync(h.output).ino===before,!notes);
  assert.match(h.messages.join(''),notes?/Built /:/cancelled.*inputs changed/i);
  assert(state.history.previous(h.output));
 }
});

for(const mode of ['duplicate','ancestor','before move'])test('review watch lifetime, '+mode,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const draft=h.edit(sourceName,'edited'),before=fs.statSync(h.output).ino;
 const parent=path.join(root,'src/lib'),dir=path.join(parent,'new'),away=path.join(h.f.directory,'outside');
 fs.mkdirSync(parent);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('build',async()=>{
  fs.mkdirSync(dir);
  h.hooks.created('src/lib/new',root);
  await state.settled();
  if(mode==='ancestor')fs.renameSync(parent,away);
  const file=path.join(mode==='ancestor'?away:parent,'new/temp.mgn');
  const change=()=>{fs.writeFileSync(file,'transient');fs.unlinkSync(file);};
  if(mode==='duplicate'){
   h.hooks.resolved=target=>{
    if(target!==dir)return;
    h.hooks.resolved=undefined;
    change();
   };
   h.hooks.workspaceCreated(dir);
  }else{
   change();
   if(mode==='before move')fs.renameSync(parent,away);
  }
  await state.settled();
  assert(!h.hooks.resolved);
  await wait(40);
 });
 const review=mode!=='ancestor';
 assert.equal(draft.isDirty,review);
 assert.equal(fs.statSync(h.output).ino===before,review);
 if(review)assert.match(h.details.at(-1),/Temporary: src\/lib\/new\/temp\.mgn/);
 else assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
});

// Start a check on a terminal whose operation has released the project.
for(const phase of ['entry','comment','closed'])test('diagnostic evidence lifetime, '+phase,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const link=await diagnosticLink(h,state,root),closed=phase==='closed';
 const file=path.join(root,closed?sourceName:manifestName),original=fs.readFileSync(file,'utf8');
 h.commands.drop(state);
 let resume,ready;
 const gate=new Promise(resolve=>{resume=resolve;});
 const started=new Promise(resolve=>{ready=resolve;});
 if(closed)h.hooks.open=async(name,...args)=>{
  const fd=await fs.promises.open(name,...args);
  if(name===file){
   h.hooks.open=undefined;
   const close=fd.close.bind(fd);
   fd.close=async()=>{await close();ready();await gate;};
  }
  return fd;
 };
 else{
  let count=0;
  h.hooks.lstat=async(name,...args)=>{
   if(name===file&&++count===2){
    h.hooks.lstat=undefined;
    ready();await gate;
   }
   return fs.promises.lstat(name,...args);
  };
 }
 const click=h.hooks.provider.handleTerminalLink(link);
 await started;
 if(closed){
  fs.writeFileSync(file,'before selection');
  h.hooks.resolved=async name=>{
   if(name!==file)return;
   h.hooks.resolved=undefined;
   resume();
   await click;
  };
 }
 let chosen=false;
 h.hooks.pick=items=>{
  if(!chosen&&items.some(i=>i.id==='add')){
   chosen=true;
   // A pending identity check now settles before argument selection.
   // Restore the entry during selection to exercise the second transition.
   if(!closed)fs.writeFileSync(file,original);
   return items.find(i=>i.id==='add');
  }
  return items[0];
 };
 h.hooks.input=()=> 'selected';
 const operation=h.commands.run('run');
 if(!closed){
  const current=()=>h.commands.states.get(state.project.key);
  try{
   for(let i=0;i<300&&!current()?.history.entry;i++)await wait(5);
   assert.equal(current()?.history.entry?.root_namespace,'Demo');
   assert(current().observing);
   assert(!chosen);
   fs.writeFileSync(file,phase==='entry'?original.replace('Demo','Other'):original+'# comment\n');
  }finally{resume();await click;}
 }
 await operation;
 assert(chosen);
 if(closed)assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert.equal(fs.existsSync(path.join(root,'started')),phase!=='entry',h.errors.join(''));
 if(phase==='entry'){
  assert.match(h.errors.join('')+h.messages.join(''),/entry changed/i);
  assert(!h.commands.states.get(state.project.key)?.history.args.length);
 }
});

for(const change of ['added','removed','subtree'])test('first completed diagnostic listing, '+change,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const file=path.join(root,change==='subtree'?'src/new/extra.mgn':'src/extra.mgn'),link=await diagnosticLink(h,state,root);
 const added=change!=='removed';
 if(!added)fs.writeFileSync(file,'extra');
 h.hooks.enumerate=async dir=>{
  if(dir!==path.join(root,'src'))return;
  h.hooks.enumerate=undefined;
  await h.hooks.provider.handleTerminalLink(link);
  if(change==='subtree')fs.mkdirSync(path.dirname(file));
  if(added)fs.writeFileSync(file,'extra');
  else fs.unlinkSync(file);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert(!fs.existsSync(path.join(root,'started')));
 assert.match(h.details.at(-1),added?/Added: src\/(new\/)?extra\.mgn/:/Removed: src\/extra\.mgn/);
});

for(const mode of ['verified','delayed','replacement','external','intermediate'])test('diagnostic final stat during save, '+mode,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const draft=h.edit(sourceName,h.f.inputs.get(sourceName).toString());
 const link=await diagnosticLink(h,state,root);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 let verified=false;
 await h.pause('test',async()=>{
  if(mode==='intermediate')h.hooks.beforeRead=file=>{
   if(file===draft.uri.fsPath){h.hooks.beforeRead=undefined;fs.writeFileSync(file,'intermediate');}
  };
  let resume;
  const gate=new Promise(resolve=>{resume=resolve;});
  h.hooks.afterRead=async file=>{
   if(file!==draft.uri.fsPath)return;
   h.hooks.afterRead=undefined;
   if(mode==='delayed')h.hooks.open=async(...args)=>{
    h.hooks.open=undefined;
    await gate;
    return fs.promises.open(...args);
   };
   if(mode==='replacement'){
    fs.writeFileSync(file+'.new',draft.getText());
    fs.renameSync(file+'.new',file);
    draft.isDirty=false;
    h.hooks.saved(draft);
   }else await draft.save();
   if(mode==='delayed')return;
   for(let i=0;i<100&&!state.review.proofs.has(sourceName);i++)await wait(5);
   if(mode==='external')fs.writeFileSync(file,'external');
  };
  try{await h.hooks.provider.handleTerminalLink(link);}finally{resume();}
  await state.review.settled();
  verified=state.review.proofs.has(sourceName);
 });
 assert(verified);
 const allowed=['verified','delayed','replacement'].includes(mode);
 assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),!allowed);
 assert.equal(fs.existsSync(path.join(root,'started')),allowed);
});

test('unlisted child directory, verification after compile',async t=>{
 const h=await commandFixture(t,'finalScan');
 await priorBuild(h);
 h.messages.length=0;
 await h.pause('build',()=>{
  const dir=path.join(h.f.root,'src/new/nested');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'note.txt'),'notes');
 });
 assert.match(h.messages.join(''),/Built /);
});

test('large unchanged project drains its own open notifications',async t=>{
 const f=await fixture(t,"print('mgn: src/demo.mgn:1:1: type: invalid value [bytes 0,1)',file=sys.stderr);sys.exit(1)");
 for(let i=0;i<16400;i++){
  const file='src/a'+i+'.mgn';
  fs.writeFileSync(path.join(f.root,file),'');
  f.inputs.set(file,Buffer.alloc(0));
 }
 const result=await f.supervisor.execute({...f.options,command:'test'});
 assert.equal(result.status,'finished');
 assert.equal(result.exitCode,1);
 assert.match(result.confirmedStderr,/invalid value/);
});

for(const manifest of ['','project = 17','[project]\nname="demo"'])test('invalid manifest during diagnosis, '+JSON.stringify(manifest),async t=>{
 const f=await fixture(t,[
  "open('mognitio.toml','w').write("+JSON.stringify(manifest)+")",
  "print('mgn: src/demo.mgn:1:1: type: invalid value [bytes 0,1)',file=sys.stderr);sys.exit(1)"
 ].join('\n'));
 let message='';
 const result=await f.supervisor.execute({...f.options,command:'test'},{stream(_,data){message+=data.toString();}});
 assert.match(message,/invalid value/);
 assert.equal(result.exitCode,1);
 assert.equal(result.status,'finished');
 assert.equal(result.confirmedStderr,undefined);
});

// Hold the first native subscription until the CLI has read and lost a file.
// The post-registration listing alone will see an empty directory.
for(const phase of ['queued','registering'])test('watch handoff covers a transient input, '+phase,async t=>{
 const name='src/generated/helper.mgn',h=await commandFixture(t,'consume',name);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 const script=path.join(h.f.directory,'runtime/supervisor.py');
 const marker=path.join(h.f.root,'subscribing');
 const queued=phase==='queued';
 if(queued){
  // Traverse the new directory as mgn does, while its creation is still queued.
  const cli=path.join(h.f.directory,'cli');
  fs.writeFileSync(cli,fs.readFileSync(cli,'utf8').replace('data = open(', "os.listdir('src/generated');data = open("));
 }
 const point=queued?'offset = 0':'wd = self.libc.inotify_add_watch(';
 const code=fs.readFileSync(script,'utf8');
 assert(code.includes(point));
 fs.writeFileSync(script,code.replace(point,[
  queued?"if os.path.isdir(os.path.join(self.root,'src/generated')) and not os.path.exists(os.path.join(self.root,'consumed')):":"if path.endswith('/generated'):",
  "    gate = os.path.join(self.root,'subscribing')",
  "    open(gate,'w').close()",
  "    until = time.monotonic() + 4",
  "    while os.path.exists(gate) and time.monotonic()<until: time.sleep(.005)",point
 ].join('\n        ')));
 h.messages.length=0;
 await h.pause('build',async()=>{
  const file=path.join(h.f.root,name);
  fs.mkdirSync(path.dirname(file));
  for(let i=0;i<300&&!fs.existsSync(marker);i++)await wait(5);
  assert(fs.existsSync(marker));
  fs.writeFileSync(file,'intermediate');
  await consumeIntermediate(h);
  fs.unlinkSync(file);
  fs.unlinkSync(marker);
 });
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
});

for(const phase of ['launch','approved','rename'])for(const kind of ['source','manifest','entry','other']){
 test('source event at '+phase+', '+kind,async t=>{
  const h=await commandFixture(t,phase),state=await priorBuild(h),before=fs.statSync(h.output).ino;
  const file=path.join(h.f.root,kind==='source'?sourceName:kind==='other'?'notes.mgn':manifestName);
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  h.messages.length=0;
  await h.pause('build',()=>{
   if(kind==='manifest'){
    fs.writeFileSync(file+'.new',fs.readFileSync(file,'utf8')+'# changed\n');
    fs.renameSync(file+'.new',file);
   }else if(kind==='entry')fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('Demo','Other'));
   else fs.writeFileSync(file,'changed');
  },kind==='entry'?/changed|cancelled/i:undefined);
  assert.equal(fs.statSync(h.output).ino===before,kind!=='other');
  assert.equal(!!state.history.previous(h.output),kind!=='entry');
  if(kind==='other')assert.match(h.messages.join(''),/Built /);
  else if(phase==='rename')assert.doesNotMatch(h.messages.join(''),/Built /);
  else if(kind!=='entry'){
   assert.match(h.details.at(-1),/Modified: (src\/demo.mgn|mognitio.toml)/);
   assert.doesNotMatch(h.messages.join(''),/Exit code/);
  }
 });
}

for(const timing of ['initial','read','unchanged'])test('diagnostic evidence reaches save review, '+timing,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const draft=h.edit(sourceName,h.f.inputs.get(sourceName).toString());
 const link=await diagnosticLink(h,state,root),src=path.join(root,'src'),away=src+'.away';
 let seen=false;
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 const click=()=>h.hooks.provider.handleTerminalLink(link);
 if(timing==='initial'){
  h.hooks.enumerate=async dir=>{
   if(dir!==src)return;
   h.hooks.enumerate=undefined;
   const file=path.join(src,'transient.mgn');
   fs.writeFileSync(file,'intermediate');
   await click();
   fs.unlinkSync(file);
   seen=true;
  };
  await h.commands.run('test');
 }else await h.pause('test',async()=>{
  h.hooks.afterRead=file=>{
   if(path.basename(file)!==manifestName)return;
   h.hooks.afterRead=undefined;
   seen=true;
   if(timing==='read'){
    fs.renameSync(src,away);fs.mkdirSync(src);
    fs.writeFileSync(path.join(root,sourceName),'intermediate');
   }
  };
  await click();
  if(timing==='read'){
   fs.renameSync(src,src+'.intermediate');
   fs.renameSync(away,src);
  }
 });
 assert(seen);
 assert.equal(draft.isDirty,timing!=='unchanged');
 assert.equal(fs.existsSync(path.join(root,'started')),timing==='unchanged');
 if(draft.isDirty)assert.match(h.details.at(-1),/src\/(transient|demo)\.mgn/);
});

for(const phase of ['saveCheck','build'])test('detached directory stops reporting children, '+phase,async t=>{
 const h=await commandFixture(t,phase),state=await priorBuild(h);
 if(phase==='saveCheck')h.edit(sourceName,h.f.inputs.get(sourceName).toString());
 const dir=path.join(h.f.root,'src/generated'),outside=path.join(h.f.directory,'outside');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 h.messages.length=0;
 await h.pause('build',async()=>{
  fs.mkdirSync(path.join(dir,'nested'),{recursive:true});
  h.hooks.created('src/generated',h.f.root);
  await state.settled();
  await wait(40);
  fs.renameSync(dir,outside);
  fs.writeFileSync(path.join(outside,'nested/helper.mgn'),'unrelated');
  await wait(30);
 });
 assert(!h.confirmations.some(title=>title.startsWith('Project inputs changed')));
 assert.match(h.messages.join(''),/Built /);
});

for(const end of ['delete','move','outside'])test('child evidence before detach, '+end,async t=>{
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h);
 const draft=h.edit(sourceName,'edited');
 const dir=path.join(h.f.root,'src/later'),outside=path.join(h.f.directory,'outside');
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',async()=>{
  fs.mkdirSync(dir);
  h.hooks.created('src/later',h.f.root);
  await state.settled();
  // Leave every event queued until the entire sequence is complete.
  if(end==='outside')fs.renameSync(dir,outside);
  const file=path.join(end==='outside'?outside:dir,'extra.mgn');
  fs.writeFileSync(file,'transient');fs.unlinkSync(file);
  if(end==='delete')fs.rmdirSync(dir);
  if(end==='move')fs.renameSync(dir,outside);
  await wait(30);
 });
 assert.equal(draft.isDirty,end!=='outside');
 assert.equal(fs.existsSync(path.join(h.f.root,'started')),end==='outside');
 if(end!=='outside')assert.match(h.details.at(-1),/Temporary: src\/later\/extra\.mgn/);
});

for(const phase of ['listing','read','no history','unchanged'])test('diagnostic crossing selection, '+phase,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const link=await diagnosticLink(h,state,root);
 if(phase==='no history')h.commands.drop(state);
 const src=path.join(root,'src'),tmp=path.join(src,'extra.mgn'),away=src+'.away';
 const read=phase==='read';
 let resume,ready;
 const gate=new Promise(resolve=>{resume=resolve;});
 const started=new Promise(resolve=>{ready=resolve;});
 if(read){
  h.hooks.afterRead=file=>{
   if(file!==path.join(root,manifestName))return;
   h.hooks.afterRead=undefined;
   h.hooks.lstat=async(file,...args)=>{
    if(file===path.join(root,sourceName)){
     h.hooks.lstat=undefined;
     ready();await gate;
    }
    return fs.promises.lstat(file,...args);
   };
  };
 }else h.hooks.enumerate=async()=>{
  h.hooks.enumerate=undefined;
  ready();await gate;
 };
 const click=h.hooks.provider.handleTerminalLink(link);
 await started;
 let crossed=false;
 h.hooks.resolved=async file=>{
  if(file!==path.join(root,sourceName))return;
  h.hooks.resolved=undefined;
  crossed=true;
  if(read){
   fs.renameSync(src,away);fs.mkdirSync(src);
   fs.writeFileSync(path.join(root,sourceName),'temporary');
  }else if(phase!=='unchanged')fs.writeFileSync(tmp,'temporary');
  resume();
  await click;
  if(read){fs.renameSync(src,src+'.discard');fs.renameSync(away,src);}
  else if(phase!=='unchanged')fs.unlinkSync(tmp);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert(crossed);
 assert.deepEqual(h.errors,[]);
 assert.equal(fs.existsSync(path.join(root,'started')),phase==='unchanged');
 if(phase!=='unchanged')assert.match(h.details.at(-1),/src\/(extra|demo)\.mgn/);
});

for(const phase of ['initial','save','external'])test('late diagnostic across verified save, '+phase,async t=>{
 const external=phase==='external';
 const h=await commandFixture(t,'saveCheck'),state=await priorBuild(h),root=h.f.root;
 const draft=h.edit(sourceName,h.f.inputs.get(sourceName).toString());
 const link=await diagnosticLink(h,state,root);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 let verified=false;
 const check=async()=>{
  h.hooks.open=async(file,...args)=>{
   const fd=await fs.promises.open(file,...args);
   if(file===draft.uri.fsPath){
    h.hooks.open=undefined;
    const close=fd.close.bind(fd);
    fd.close=async()=>{
     await close();
     await draft.save();
     for(let i=0;i<100&&!state.review.proofs.has(sourceName);i++)await wait(5);
     verified=state.review.proofs.has(sourceName);
     if(external)fs.writeFileSync(file,'external');
    };
   }
   return fd;
  };
  await h.hooks.provider.handleTerminalLink(link);
 };
 if(phase==='initial'){
  h.hooks.enumerate=async()=>{h.hooks.enumerate=undefined;await check();};
  await h.commands.run('test');
 }else await h.pause('test',check);
 assert(verified);
 assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),external);
 assert.equal(fs.existsSync(path.join(root,'started')),!external);
});

for(const temporary of [false,true])test('initial diagnostic addition, temporary='+temporary,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h),root=h.f.root;
 const link=await diagnosticLink(h,state,root),file=path.join(root,'src/extra.mgn');
 h.hooks.resolved=async input=>{
  if(input!==path.join(root,sourceName))return;
  h.hooks.resolved=undefined;
  fs.writeFileSync(file,'extra');
  await h.hooks.provider.handleTerminalLink(link);
  if(temporary)fs.unlinkSync(file);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert(!fs.existsSync(path.join(root,'started')));
 assert.match(h.details.at(-1),temporary?/Temporary: src\/extra\.mgn/:/Added: src\/extra\.mgn/);
});

test('unsettled diagnostic check does not produce an empty review',async t=>{
 const h=await commandFixture(t,'launch'),state=await priorBuild(h);
 await diagnosticLink(h,state,h.f.root);
 let release;
 const blocked=new Promise(resolve=>{release=resolve;});
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',async()=>{
  let pending=false;
  h.hooks.enumerate=async()=>{
   h.hooks.enumerate=undefined;
   pending=true;
   await blocked;
  };
  h.notify('src/notes.txt');
  for(let i=0;i<100&&!pending;i++)await wait(5);
  assert(pending);
  setTimeout(release,80);
 });
 assert(!h.confirmations.some(title=>title.startsWith('Project inputs changed')));
 assert(fs.existsSync(path.join(h.f.root,'started')));
});

for(const hook of ['enumerate','resolved'])test('already listed input in a replaced directory is modified, '+hook,async t=>{
 const h=await commandFixture(t,'validate'),dir=sourceLibrary(h);
 fs.mkdirSync(path.join(dir,'z'));
 h.hooks[hook]=async name=>{
  if(name!==path.join(dir,hook==='enumerate'?'z':'helper.mgn'))return;
  h.hooks[hook]=undefined;
  fs.renameSync(dir,path.join(h.f.directory,'old'));
  fs.mkdirSync(path.join(dir,'z'),{recursive:true});
  fs.writeFileSync(path.join(dir,'helper.mgn'),'replacement');
  h.hooks.created('src/lib',h.f.root);
  await [...h.commands.states.values()][0].settled();
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.match(h.details.at(-1),/Modified: .*src\/lib\/helper\.mgn/);
 assert.doesNotMatch(h.details.at(-1),/Added: .*src\/lib\/helper\.mgn/);
});

test('Build rechecks a silent addition queued during launch preparation',async t=>{
 const h=await commandFixture(t,'launch'),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 h.messages.length=0;
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('build',()=>{
  const source=path.join(h.f.root,'src/temp.mgn');
  fs.writeFileSync(source,'temporary');
  fs.unlinkSync(source);
 });
 assert.match(h.details.at(-1),/Temporary: src\/temp\.mgn/);
 assert.doesNotMatch(h.messages.join(''),/Exit code/);
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
});

for(const accept of [true,false])test('Build registration precedes final approval, accept='+accept,async t=>{
 const h=await commandFixture(t,'monitor'),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')&&!accept?undefined:action;
 h.messages.length=0;
 await h.pause('build',()=>h.edit(sourceName,'edited while registering'));
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
 assert.equal(fs.statSync(h.output).ino!==before,accept);
 assert.equal(fs.readFileSync(path.join(h.f.root,sourceName),'utf8'),accept?'edited while registering':'source snapshot\n');
 if(!accept)assert.doesNotMatch(h.messages.join(''),/Exit code/);
 assert(state.history.previous(h.output));
});

for(const swap of [false,true])test('Build diagnostics require a stable source tree, swap='+swap,async t=>{
 const h=await commandFixture(t,'consume','src/lib/helper.mgn'),dir=sourceLibrary(h);
 const script=path.join(h.f.directory,'cli');
 fs.appendFileSync(script,"\nprint('mgn: src/lib/helper.mgn:1:1: type: invalid value [bytes 0,1)',file=sys.stderr);sys.exit(1)\n");
 const helper=path.join(dir,'helper.mgn');
 fs.writeFileSync(helper,swap?'original':'intermediate');
 await h.pause('build',async()=>{
  if(swap){fs.renameSync(dir,dir+'.away');fs.mkdirSync(dir);fs.writeFileSync(helper,'intermediate');}
  await consumeIntermediate(h);
  if(swap){fs.unlinkSync(helper);fs.rmdirSync(dir);fs.renameSync(dir+'.away',dir);}
 });
 assert.match(h.messages.join(''),/invalid value/);
 assert.match(h.messages.join(''),/Exit code 1/);
 assert.equal(h.commands.links.results.size,swap?0:1);
});

for(const kind of ['create','delete'])test('initial directory event survives enumeration, '+kind,async t=>{
 const h=await commandFixture(t,'validate'),dir=sourceLibrary(h);
 h.hooks.enumerate=name=>{
  if(name!==dir)return;
  h.hooks.enumerate=undefined;
  fs.renameSync(dir,path.join(h.f.directory,'old'));
  if(kind==='delete')h.hooks.deleted(h.f.root,'src/lib');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'helper.mgn'),'different');
  if(kind==='create')h.hooks.created('src/lib',h.f.root);
 };
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.commands.run('test');
 assert.deepEqual(h.errors,[]);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.match(h.details.at(-1),/src\/lib\//);
});

test('Build checks source moves at the last rename even without editor events',async t=>{
 const h=await commandFixture(t,'rename'),dir=sourceLibrary(h);
 const state=await priorBuild(h),before=fs.statSync(h.output).ino;
 h.messages.length=0;
 await h.pause('build',()=>{fs.renameSync(dir,dir+'.away');fs.renameSync(dir+'.away',dir);});
 assert.equal(fs.statSync(h.output).ino,before);
 assert(state.history.previous(h.output));
 assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
});

test('Build cancels before launch if a source directory cannot be monitored',async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 disableSourceWatch(h.f.directory);
 h.messages.length=0;
 await h.commands.run('build');
 assert.match(h.messages.join(''),/cancelled.*Cannot monitor source directory/i);
 assert.doesNotMatch(h.messages.join(''),/Exit code/);
 assert.equal(fs.statSync(h.output).ino,before);
 assert(!state.history.previous(h.output));
 assert.deepEqual(state.history.args,[]);
});

// Only the real path receives the deletion, never the workspace alias.
for(const name of [manifestName,sourceName])for(const when of ['immediate','delayed']){
 test('isolated deletion notification before replacement, '+name+' '+when,async t=>{
  const h=await commandFixture(t,'rename'),alias=h.alias();
  const state=await priorBuild(h),original=fs.statSync(h.output).ino;
  const link=await diagnosticLink(h,state,alias),file=path.join(h.f.root,name);
  await h.pause('build',()=>{
   fs.renameSync(file,file+'.away');
   if(when==='immediate')h.hooks.deleted(h.f.root,name);
   fs.renameSync(file+'.away',file);
   if(when==='delayed')h.hooks.deleted(h.f.root,name);
  });
  assert.equal(fs.statSync(h.output).ino,original);
  if(name===manifestName)assert.match(h.messages.join(''),/manifest was removed/);
  assert.equal(state.history.retained,name!==manifestName);
  assert.deepEqual(state.history.args,name===manifestName?[]:['previous']);
  await h.hooks.provider.handleTerminalLink(link);
  assert.match(h.confirmations.at(-1),/Run the command again/);
 });
}

for(const op of ['run','build'])for(const overlap of [true,false]){
 test('transient workspace addition without an open editor, '+op+' overlap='+overlap,async t=>{
  const h=await commandFixture(t,'build');
  const nested=path.join(h.f.root,'src','nested');
  fs.mkdirSync(path.join(nested,'src'),{recursive:true});
  fs.copyFileSync(path.join(h.f.root,manifestName),path.join(nested,manifestName));
  const other=overlap?nested:siblingProject(h,'independent');
  const state=await priorBuild(h),original=fs.statSync(h.output).ino;
  let inspected=false;
  const change=()=>{
   assert.equal(h.workspace.textDocuments.length,0);
   h.addFolder(other);h.removeFolder(1);
   inspected=true;
  };
  if(op==='build'){
   await h.pause('build',change);
   assert.equal(fs.statSync(h.output).ino===original,overlap);
  }else{
   h.hooks.prompt=(title,action)=>{if(title==='Confirm Run Project')change();return action;};
   await h.commands.run('run');
   assert.equal(fs.existsSync(path.join(h.f.root,'started')),!overlap);
  }
  assert(inspected);
  assert.equal(state.history.retained,!overlap);
  if(overlap)assert.match(h.errors.join('')+h.messages.join(''),/overlap/i);
 });
}

for(const change of ['comment','none'])test('input read at final save validation, '+change,async t=>{
 const h=await commandFixture(t,'validate'),pending=h.edit(sourceName,'draft source');
 const file=path.join(h.f.root,manifestName);
 let reads=0,observed=false;
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?'){
   h.hooks.beforeRead=(name,encoding)=>{
    if(name===file&&encoding==='utf8'&&++reads===2&&change==='comment')fs.appendFileSync(file,'# external\n');
   };
   h.hooks.read=text=>{if(reads===2)observed=String(text).includes('external');};
  }
  return title.startsWith('Project inputs changed')?undefined:action;
 };
 await h.commands.run('test');
 assert(reads>=2);
 assert.equal(observed,change==='comment');
 assert.equal(pending.isDirty,change==='comment');
 assert.equal(fs.readFileSync(pending.uri.fsPath,'utf8'),change==='comment'?'source snapshot\n':'draft source');
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,change==='comment'?1:0);
 assert.equal(fs.existsSync(path.join(h.f.root,'started')),change==='none');
});

for(const input of [manifestName,'src/other.mgn','src/new.mgn']){
 test('final save validation checks fresh stamps for '+input,async t=>{
  const h=await commandFixture(t,'saveCheck'),doc=h.edit(sourceName,'unapproved draft');
  const file=path.join(h.f.root,input);
  if(input==='src/other.mgn')fs.writeFileSync(file,'before');
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  await h.pause('test',()=>fs.appendFileSync(file,'# changed\n'));
  assert(doc.isDirty);
  assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),'source snapshot\n');
  assert(h.confirmations.some(m=>m.startsWith('Project inputs changed')));
  assert(!fs.existsSync(path.join(h.f.root,'started')));
 });
}

for(const change of ['remove','unrelated','approve again']){
 test('final save validation checks directory edits, '+change,async t=>{
  const h=await commandFixture(t,'saveCheck'),doc=h.edit(sourceName,'draft');
  const file=path.join(h.f.root,'src',change==='unrelated'?'notes.txt':'other.mgn');
  if(change==='remove')fs.writeFileSync(file,'existing');
  let reviews=0;
  h.hooks.prompt=(title,action)=>{
   if(title.startsWith('Project inputs changed')){
    reviews++;
    assert(doc.isDirty);
    assert.equal(fs.readFileSync(doc.uri.fsPath,'utf8'),'source snapshot\n');
    if(change!=='approve again')return;
   }
   return action;
  };
  await h.pause('test',()=>{if(change==='remove')fs.unlinkSync(file);else fs.writeFileSync(file,'new');});
  assert.equal(reviews,change==='unrelated'?0:1);
  assert.equal(doc.isDirty,change==='remove');
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),change!=='remove');
 });
}

async function emptyDiagnostics(h,doc,folder=h.workspace.workspaceFolders[0]){
 const source=buildSync({entryPoints:['src/session.ts'],bundle:true,platform:'node',format:'cjs',
  external:['vscode','vscode-languageclient/node'],write:false}).outputFiles[0].text;
 const mod=new Module(__filename);
 mod.require=id=>id==='vscode'?{workspace:h.workspace}:id==='vscode-languageclient/node'?{LanguageClient:class{}}:require(id);
 mod._compile(source,__filename);
 const session=new mod.exports.Session('fixture',folder,[],{},undefined,
  name=>h.commands.manifestFor(name),h.commands.observeInput);
 await session.publishManifest(doc.uri,()=>true,async()=>[]);
}
for(const mode of ['none','empty diagnostics','external change','edit restored']){
 test('dirty entry and disk baseline during Run, '+mode,async t=>{
  const h=await commandFixture(t,'validate'),file=path.join(h.f.root,manifestName);
  const disk=fs.readFileSync(file,'utf8'),draft=disk.replace('Demo','Other'),doc=h.edit(manifestName,draft);
  let state,initial;
  h.hooks.prompt=async(title,action)=>{
   if(title==='Confirm Run Project'){
    state=[...h.commands.states.values()][0];initial=state.history.generation;
    assert.equal(state.history.entry.root_namespace,'Other');
    if(mode!=='none'){
     if(mode==='external change')fs.writeFileSync(file,disk.replace('Demo','Third'));
     await emptyDiagnostics(h,doc);
     if(mode==='external change')fs.writeFileSync(file,disk);
     if(mode==='edit restored'){
      state.observeManifest(disk);
      state.observeManifest(draft);
     }
    }
   }
   return action;
  };
  await h.commands.run('run');
  const invalid=mode==='external change'||mode==='edit restored';
  assert(state);
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),!invalid,h.errors.join(''));
  assert.equal(doc.isDirty,invalid);
  assert.equal(fs.readFileSync(file,'utf8'),invalid?disk:draft);
  if(!invalid)assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
  else assert.match(h.errors.join(''),/entry changed/i);
  // Releasing a state with no remaining history advances its generation once.
  assert.equal(state.history.generation>initial+1,invalid);
 });
}

for(const phase of ['validate','preflight','stage','grant'])for(const removed of [true,false]){
 test('retargeted output alias at '+phase+', removed='+removed,async t=>{
  const h=await commandFixture(t,phase),alias=path.join(h.f.directory,'alias');
  fs.symlinkSync(siblingProject(h,'other-project'),alias);h.addFolder(alias);
  const state=await priorBuild(h),old=fs.statSync(h.output).ino;
  await h.pause('build',()=>{
   if(removed)h.removeFolder(1);
   retarget(alias,path.dirname(path.dirname(h.output)));
  },removed?undefined:/protected/i);
  assert.equal(fs.statSync(h.output).ino!==old,removed);
  if(removed)assert(state.history.previous(h.output));
 });
}

for(const other of [true,false])test('auto save during input enumeration, still dirty='+other,async t=>{
 const h=await commandFixture(t,'validate');
 const doc=h.edit(sourceName,'automatically saved');
 if(other){fs.writeFileSync(path.join(h.f.root,'src','other.mgn'),'old');h.edit('src/other.mgn','new');}
 let saved=false;
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Test Project'){
   h.hooks.enumerate=async()=>{
    h.hooks.enumerate=undefined;
    await doc.save();saved=true;
    doc.save=()=>assert.fail('already clean');
   };
  }
  return action;
 };
 await h.commands.run('test');
 assert(saved);
 const details=h.details.filter(s=>s?.includes('Unsaved:'));
 if(other){
  assert.equal(details.length,1);
  assert.match(details[0],/Saved: src\/demo\.mgn\nUnsaved: src\/other\.mgn/);
 }else assert.deepEqual(details,[]);
 assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'automatically saved');
});

for(const add of [true,false])test('unrelated manifest change preserves input approval, added='+add,async t=>{
 const h=await commandFixture(t,'launch');
 const other=siblingProject(h,'independent'),file=path.join(other,manifestName);
 if(add)fs.unlinkSync(file);
 h.addFolder(other);
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',()=>{if(add)fs.copyFileSync(path.join(h.f.root,manifestName),file);else fs.unlinkSync(file);});
 assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 assert(fs.existsSync(path.join(h.f.root,'started')));
});

for(const initial of ['empty','partial','valid'])for(const changed of [true,false]){
 test('entry after initial disk observation, '+initial+' changed='+changed,async t=>{
  const h=await commandFixture(t,'validate'),file=path.join(h.f.root,manifestName);
  const original=fs.readFileSync(file,'utf8');
  fs.writeFileSync(file,initial==='empty'?'':initial==='partial'?'[project]\nname="':original);
  const doc=h.edit(manifestName,original.replace('Demo','Other'));
  let chosen=false;
  h.hooks.pick=items=>{
   if(!chosen&&items.some(i=>i.id==='add')){chosen=true;return items.find(i=>i.id==='add');}
   return items[0];
  };
  h.hooks.input=()=> 'selected';
  h.hooks.prompt=async(title,action)=>{
   if(title==='Confirm Run Project'){
    if(changed)fs.writeFileSync(file,original.replace('Demo','Third'));
    await emptyDiagnostics(h,doc);
    await doc.save();
   }
   return action;
  };
  await h.commands.run('run');
  assert(chosen);
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),!changed,h.errors.join(''));
  if(changed)assert.match(h.errors.join(''),/entry changed/i);
 });
}

for(const method of ['lstat','open'])for(const name of [manifestName,sourceName]){
 test('transient unavailable input during diagnostic '+method+' '+name,async t=>{
  const h=await commandFixture(t,'rename'),state=await priorBuild(h);
  const original=fs.statSync(h.output).ino,link=await diagnosticLink(h,state,h.f.root);
  let missed=false;
  await h.pause('build',async()=>{
   h.hooks[method]=async(file,...args)=>{
    if(file!==path.join(h.f.root,name)||missed)return fs.promises[method](file,...args);
    fs.renameSync(file,file+'.away');
    try{return await fs.promises[method](file,...args);}
    catch(e){assert.equal(e.code,'ENOENT');missed=true;throw e;}
    finally{fs.renameSync(file+'.away',file);}
   };
   await h.hooks.provider.handleTerminalLink(link);
  });
  assert(missed);
  // Restoring a source queues a move even without an editor notification.
  // Both moves stop publication, but only the manifest invalidates history.
  assert.equal(fs.statSync(h.output).ino,original);
  if(name===sourceName)assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
  assert.equal(!!state.history.previous(h.output),name!==manifestName);
  assert.equal(state.history.retained,name!==manifestName);
 });
}

for(const op of ['run','build'])for(const read of [1,2]){
 test('transient unavailable input before supervisor launch, '+op+' read='+read,async t=>{
  const h=await commandFixture(t,'autosave'),state=await priorBuild(h);
  const original=fs.statSync(h.output).ino,marker=path.join(h.f.root,'miss');
  await h.pause(op,()=>{
   fs.writeFileSync(marker,String(read));
   h.edit(sourceName,'unrelated pending edit');
  },/manifest|ENOENT|no such file/i);
  assert(!fs.existsSync(marker));
  assert(!state.history.retained);
  assert.equal(fs.statSync(h.output).ino,original);
  assert(!fs.existsSync(path.join(h.f.root,'started')));
  assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 });
}

for(const via of ['directory','inside','file','duplicate','independent']){
 test('alternate input spelling at save, '+via,async t=>{
  const h=await commandFixture(t,'validate');
  const alias=path.join(via==='inside'?h.f.root:h.f.directory,'shortcut');
  const actual=path.join(h.f.root,sourceName);
  fs.symlinkSync(via==='file'?actual:via==='independent'?siblingProject(h,'sibling'):h.f.root,alias);
  if(via==='duplicate')h.edit(sourceName,'conflicting');
  const doc=h.edit(sourceName,'draft',via==='file'?alias:path.join(alias,sourceName));
  await h.commands.run('test');
  const started=path.join(h.f.root,'started');
  if(via==='duplicate'||via==='file'){
   assert(!fs.existsSync(started));
   assert.match(h.errors.join(''),/duplicate|destination|link/i);
  }else{
   assert.equal(fs.readFileSync(started,'utf8'),via==='independent'?'source snapshot\n':'draft');
   assert.equal(doc.isDirty,via==='independent');
   assert.equal(h.confirmations.includes('Save the selected project inputs?'),via!=='independent');
  }
 });
}
for(const via of ['directory','file','inside']){
 test('alternate input spelling during replacement, '+via,async t=>{
  const h=await commandFixture(t,'rename'),state=await priorBuild(h),old=fs.statSync(h.output).ino;
  const alias=path.join(via==='inside'?h.f.root:h.f.directory,'shortcut');
  const file=path.join(h.f.root,manifestName);
  fs.symlinkSync(via==='file'?file:h.f.root,alias);
  await h.pause('build',()=>h.edit(manifestName,fs.readFileSync(file,'utf8').replace('Demo','Other'),
   via==='file'?alias:path.join(alias,manifestName)));
  assert.equal(fs.statSync(h.output).ino,old);
  assert(!state.history.retained);
 });
}

for(const phase of ['build','stage','grant','rename'])for(const blocked of [true,false]){
 test('capture added alias at notification, '+phase+' protected='+blocked,async t=>{
  const h=await commandFixture(t,phase),alias=path.join(h.f.directory,'added');
  const outputRoot=path.dirname(path.dirname(h.output)),other=siblingProject(h,'independent');
  fs.symlinkSync(blocked?outputRoot:other,alias);
  const state=await priorBuild(h),old=fs.statSync(h.output).ino;
  await h.pause('build',()=>{h.addFolder(alias);h.removeFolder(1);retarget(alias,blocked?other:outputRoot);});
  assert.equal(fs.statSync(h.output).ino===old,blocked,h.messages.join(''));
  if(blocked)assert.match(h.messages.join(''),/protected/i);
  else assert(state.history.previous(h.output));
 });
}

test('transient unavailable input during editor save verification',async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h);
 const file=path.join(h.f.root,manifestName),original=fs.statSync(h.output).ino;
 const doc=h.edit(manifestName,fs.readFileSync(file,'utf8'));
 let missed=false;
 h.hooks.prompt=async(title,action)=>{
  if(title==='Save the selected project inputs?'){
   h.hooks.open=async(name,...args)=>{
    if(name!==file||missed)return fs.promises.open(name,...args);
    fs.renameSync(file,file+'.away');
    try{return await fs.promises.open(name,...args);}
    catch(e){assert.equal(e.code,'ENOENT');missed=true;throw e;}
    finally{fs.renameSync(file+'.away',file);}
   };
   await doc.save();
   await state.review.settled();
  }
  return action;
 };
 await h.commands.run('build');
 assert(missed);
 assert.equal(fs.statSync(h.output).ino,original);
 assert(!state.history.retained);
});

test('alternate input spelling retargeted before save cannot redirect a draft',async t=>{
 const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
 const other=siblingProject(h,'independent');
 fs.symlinkSync(h.f.root,alias);
 const doc=h.edit(sourceName,'draft',path.join(alias,sourceName));
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?')retarget(alias,other);
  return action;
 };
 await h.commands.run('test');
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.match(h.errors.join(''),/destination|changed/i);
 assert(doc.isDirty);
 for(const root of [h.f.root,other])assert.equal(fs.readFileSync(path.join(root,sourceName),'utf8'),'source snapshot\n');
});

test('bound directory churn before requesting a save',async t=>{
 const h=await commandFixture(t,'validate'),doc=h.edit(sourceName,'draft');
 const note=path.join(h.f.root,'src','.notes.tmp');
 let reads=0;
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?')h.hooks.beforeRead=(file,encoding)=>{
   if(file!==path.join(h.f.root,manifestName)||encoding!=='utf8')return;
   if(++reads<=25){fs.writeFileSync(note,'note');fs.unlinkSync(note);}
  };
  return action;
 };
 await h.commands.run('test');
 assert(reads>=2&&reads<25,'manifest reads: '+reads);
 assert(doc.isDirty);
 assert.match(h.errors.join(''),/changing|unstable/i);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const which of ['current','next','external','edited']){
 test('late Auto Save at final validation, '+which,async t=>{
  const h=await commandFixture(t,'saveCheck'),pending=h.edit(sourceName,'current text');
  const second='src/other.mgn';fs.writeFileSync(path.join(h.f.root,second),'old');
  const other=h.edit(second,'other text');
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  const saved=which==='current'?pending:other;
  await h.pause('test',async()=>{
   await saved.save();
   saved.save=()=>assert.fail('already saved');
   if(which==='external')fs.writeFileSync(saved.uri.fsPath,'external contents');
   if(which==='edited')h.edit('src/late.mgn','new');
  },which==='external'||which==='edited'?/cancel|missing/i:undefined);
  const mismatch=which==='external'||which==='edited';
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),!mismatch,h.errors.join(''));
  assert.equal(pending.isDirty,mismatch);
  if(!mismatch)assert(!h.confirmations.some(m=>m.startsWith('Project inputs changed')));
 });
}

for(const change of ['add folder','remove folder','add src','remove src','edit as well']){
 test('independent workspace retry at launch, '+change,async t=>{
  const h=await commandFixture(t,'launch'),other=siblingProject(h,'independent'),src=path.join(other,'src');
  if(change==='add src')fs.renameSync(src,src+'-moved');
  if(change!=='add folder')h.addFolder(other);
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
  await h.pause('test',()=>{
   if(change==='add folder')h.addFolder(other);
   else if(change==='remove src')fs.renameSync(src,src+'-moved');
   else if(change==='add src')fs.renameSync(src+'-moved',src);
   else h.removeFolder(1);
   if(change==='edit as well')h.edit(sourceName,'new text');
  });
  assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),change==='edit as well');
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),change!=='edit as well');
 });
}

for(const extra of [0,1])test('diagnostic size boundary during Run, extra='+extra,async t=>{
 const h=await commandFixture(t,'validate'),file=path.join(h.f.root,manifestName);
 const text=fs.readFileSync(file,'utf8')+'#';
 fs.writeFileSync(file,text.padEnd(4*1024*1024+extra,'x'));
 let published=false;
 h.hooks.prompt=async(title,action)=>{
  if(title==='Confirm Run Project'){
   await emptyDiagnostics(h,{uri:{scheme:'file',fsPath:file}});
   published=true;
  }
  return action;
 };
 await h.commands.run('run');
 assert(published);
 assert(fs.existsSync(path.join(h.f.root,'started')),h.errors.join(''));
});

for(const phase of ['validate','saveCheck','preflight','launch'])for(const blocked of [true,false]){
 test('protect approved output before compilation, '+phase+' protected='+blocked,async t=>{
  const h=await commandFixture(t,phase),alias=path.join(h.f.directory,'added');
  const outputRoot=path.dirname(path.dirname(h.output)),other=siblingProject(h,'independent');
  fs.symlinkSync(blocked?outputRoot:other,alias);
  await priorBuild(h);
  const old=fs.statSync(h.output).ino;
  fs.unlinkSync(h.staged);
  const doc=phase==='saveCheck'?h.edit(sourceName,'approved'):undefined;
  await h.pause('build',()=>{
   h.addFolder(alias);h.removeFolder(1);retarget(alias,blocked?other:outputRoot);
  },blocked?/protect/i:undefined);
  assert.equal(fs.statSync(h.output).ino===old,blocked);
  assert.equal(fs.existsSync(h.staged),!blocked);
  if(doc)assert.equal(doc.isDirty,blocked);
 });
}

test('protect approved output when a folder is still present at confirmation',async t=>{
 const h=await commandFixture(t,'validate');
 let removed=false;
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Build Project'){
   h.addFolder();
   h.hooks.enumerate=()=>{
    h.hooks.enumerate=undefined;
    h.removeFolder(1);
    removed=true;
   };
  }
  return action;
 };
 await h.commands.run('build');
 assert(removed);
 assert(!fs.existsSync(h.output));
 assert(!fs.existsSync(h.staged));
 assert.match(h.errors.join('')+h.messages.join(''),/protect/i);
});

for(const op of ['run','test','build'])for(const accept of [false,true]){
 test('supervisor evidence on retry, '+op+' accept='+accept,async t=>{
  const h=await commandFixture(t,'launch'),other=siblingProject(h,'independent');
  if(op==='build')await priorBuild(h);
  const old=op==='build'&&fs.statSync(h.output).ino;
  // The supervisor alone observes this input. Remove it before the
  // launch checkpoint and force an independent workspace revalidation.
  const script=path.join(h.f.directory,'runtime/supervisor.py');
  const transient=path.join(h.f.root,'src','extra.mgn');
  const code=fs.readFileSync(script,'utf8'),check='changed_paths = []';
  assert(code.includes(check));
  fs.writeFileSync(script,code.replace(check,
   "if os.path.exists(os.path.join(self.root, 'pause')): open("+JSON.stringify(transient)+", 'w').close()\n        "+check));
  h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')&&!accept?undefined:action;
  await h.pause(op,()=>{fs.unlinkSync(transient);h.addFolder(other);});
  const approvals=h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length;
  const executed=op==='build'?fs.statSync(h.output).ino!==old:fs.existsSync(path.join(h.f.root,'started'));
  assert.deepEqual({approvals,executed},{approvals:1,executed:accept});
  assert.match(h.details.at(-1),/Temporary: src\/extra\.mgn/);
 });
}

// Restore the original path before the next filesystem call. The returned
// stat alone proves the manifest was not usable during the observation.
function observeUnsafe(h,file,kind,at){
 let count=0,observed=false;
 h.hooks.lstat=async(name,...args)=>{
  if(name!==file||++count!==at)return fs.promises.lstat(name,...args);
  const other=file+'.original';
  fs.renameSync(file,other);
  try{
   if(kind==='directory')fs.mkdirSync(file);
   else if(kind==='hardlink')fs.linkSync(other,file);
   else fs.symlinkSync(other,file);
   const stat=await fs.promises.lstat(file,...args);
   observed=true;return stat;
  }finally{
   if(kind==='directory')fs.rmdirSync(file);else fs.unlinkSync(file);
   fs.renameSync(other,file);
  }
 };
 return ()=>observed;
}

for(const kind of ['directory','symlink','hardlink'])for(const at of [2,3]){
 test('observed unsafe manifest during navigation, '+kind+' stat='+at,async t=>{
  const h=await commandFixture(t,'rename'),state=await priorBuild(h);
  const old=fs.statSync(h.output).ino,link=await diagnosticLink(h,state,h.f.root);
  await h.pause('build',async()=>{
   // Input enumeration comes first, then the pre-read and post-read checks.
   const seen=observeUnsafe(h,path.join(h.f.root,manifestName),kind,at);
   await h.hooks.provider.handleTerminalLink(link);
   assert(seen());
  });
  assert.equal(fs.statSync(h.output).ino,old);
  assert(!state.history.retained);
 });
}

for(const kind of ['directory','symlink','hardlink']){
 test('observed unsafe manifest during save verification, '+kind,async t=>{
  const h=await commandFixture(t,'validate'),state=await priorBuild(h);
  const file=path.join(h.f.root,manifestName),old=fs.statSync(h.output).ino;
  const doc=h.edit(manifestName,fs.readFileSync(file,'utf8'));
  let seen;
  h.hooks.prompt=async(title,action)=>{
   if(title==='Save the selected project inputs?'){
    seen=observeUnsafe(h,file,kind,1);
    await doc.save();
    await state.review.settled();
   }
   return action;
  };
  await h.commands.run('build');
  assert(seen());
  assert.equal(fs.statSync(h.output).ino,old);
  assert(!state.history.retained);
 });
}

for(const missing of ['file','parent','independent']){
 test('missing alternate input under a directory alias, '+missing,async t=>{
  const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
  const root=missing==='independent'?siblingProject(h,'sibling'):h.f.root;
  fs.symlinkSync(root,alias);
  const doc=h.edit(sourceName,'draft',path.join(alias,sourceName));
  fs.unlinkSync(path.join(root,sourceName));
  if(missing==='parent')fs.rmdirSync(path.join(root,'src'));
  await h.commands.run('test');
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),missing==='independent');
  assert(doc.isDirty);
  if(missing!=='independent')assert.match(h.errors.join(''),/missing|deleted/i);
 });
}

for(const change of ['moved','failed save','concurrent edit']){
 test('pending alternate input after '+change,async t=>{
  const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
  const other=siblingProject(h,'sibling'),later='src/later.mgn';
  fs.symlinkSync(h.f.root,alias);
  for(const root of [h.f.root,other])fs.writeFileSync(path.join(root,later),'original');
  const first=h.edit(sourceName,'first'),pending=h.edit(later,'do not redirect',path.join(alias,later));
  const save=first.save.bind(first);
  first.save=async()=>{
   if(change!=='failed save')await save();
   retarget(alias,other);
   if(change==='concurrent edit')h.edit('src/new.mgn','new');
   return change!=='failed save';
  };
  await h.commands.run('test');
  assert(pending.isDirty);
  assert(!fs.existsSync(path.join(h.f.root,'started')));
  assert.match(h.errors.join(''),/Unsaved: .*src\/later\.mgn/);
  for(const root of [h.f.root,other])assert.equal(fs.readFileSync(path.join(root,later),'utf8'),'original');
 });
}

test('observed unsafe manifest in the supervisor post-read check',async t=>{
 const h=await commandFixture(t,'autosave'),state=await priorBuild(h);
 const file=path.join(h.f.root,manifestName),marker=file+'.observe';
 fs.appendFileSync(path.join(h.f.directory,'runtime/artifacts.py'),`
original_lstat = os.lstat
def observe_lstat(name, *args, **kw):
    if isinstance(name, str) and name.endswith('/mognitio.toml') and os.path.exists(name + '.observe'):
        os.unlink(name + '.observe')
        os.rename(name, name + '.away')
        os.symlink(name + '.away', name)
        try:
            return original_lstat(name, *args, **kw)
        finally:
            os.unlink(name)
            os.rename(name + '.away', name)
    return original_lstat(name, *args, **kw)
os.lstat = observe_lstat
`);
 await h.pause('run',()=>fs.writeFileSync(marker,''),/manifest|inputs changed/i);
 assert(!fs.existsSync(marker));
 assert(!state.history.retained);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

test('pending alternate input moved while confirming the command',async t=>{
 const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
 const other=siblingProject(h,'sibling');
 fs.symlinkSync(h.f.root,alias);
 const draft=h.edit(sourceName,'draft',path.join(alias,sourceName));
 h.hooks.prompt=(title,action)=>{
  if(title==='Confirm Test Project')retarget(alias,other);
  return action;
 };
 await h.commands.run('test');
 assert(draft.isDirty);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
 assert.match(h.errors.join(''),/Unsaved: src\/demo\.mgn/);
});

for(const phase of ['validate','rename'])test('observed unsafe manifest on a watcher stat at '+phase,async t=>{
 const h=await commandFixture(t,phase),state=await priorBuild(h),original=fs.statSync(h.output).ino;
 const file=path.join(h.f.root,manifestName);
 let observed=false;
 await h.pause('build',async()=>{
  // Only the stat sees the symlink. The independently scheduled manifest
  // read sees the restored regular file, without a delete notification.
  const stat=(name,...args)=>{
   if(name!==file||observed)return fs.lstatSync(name,...args);
   fs.renameSync(file,file+'.away');
   fs.symlinkSync(file+'.away',file);
   try{observed=true;return fs.lstatSync(name,...args);}
   finally{fs.unlinkSync(file);fs.renameSync(file+'.away',file);}
  };
  h.hooks.lstatSync=stat;
  h.hooks.lstat=async(...args)=>stat(...args);
  h.notify(manifestName);
  await state.settled();
 },phase==='validate'?/manifest|entry/i:undefined);
 assert(observed);
 assert.equal(fs.statSync(h.output).ino,original);
 assert(!state.history.retained);
});

// Keep a confirmed conflict separate from an unresolvable folder.
// Delay delivery to the host, leaving the actual Python decision intact.
for(const step of ['validate','execute'])for(const remove of [true,false]){
 test('output conflict during '+step+', remove='+remove,async t=>{
  const h=await commandFixture(t,'validate');
  const alias=path.join(h.f.directory,'secondary'),outputRoot=path.dirname(path.dirname(h.output));
  fs.copyFileSync(path.join(h.f.root,manifestName),path.join(outputRoot,manifestName));
  fs.symlinkSync(siblingProject(h,'sibling'),alias);
  h.addFolder(alias);
  const state=await priorBuild(h),before=fs.statSync(h.output).ino;
  const doc=step==='validate'?h.edit(sourceName,'new draft'):undefined;
  let observed;
  h.hooks.prompt=(title,action)=>{
   if(title==='Confirm Build Project'){
    const supervisor=h.commands.active.get(state.project.key).supervisor;
    const original=supervisor[step].bind(supervisor);
    supervisor[step]=async (...args)=>{
     supervisor[step]=original;
     retarget(alias,outputRoot);
     try{
      const result=await original(...args);
      observed=result?.error;
      return result;
     }catch(error){
      observed=error.message;
      throw error;
     }finally{
      if(remove)h.removeFolder(1);
     }
    };
   }
   return action;
  };
  await h.commands.run('build');
  assert.match(observed,/protected workspace input area/i);
  assert.equal(fs.statSync(h.output).ino,before,'the previous build must remain in place');
  if(doc)assert(doc.isDirty,'the draft must not be saved after a known conflict');
 });
}

// A transient file was present in a real enumeration. No watcher is delivered
// before the next attempt. The two restart paths must retain that observation.
for(const trigger of ['folder','auto','neither'])for(const temporary of [true,false]){
 test('retain enumerated inputs on '+trigger+', temporary='+temporary,async t=>{
  const h=await commandFixture(t,'validate'),other=siblingProject(h,'independent');
  await priorBuild(h);
  const before=fs.statSync(h.output).ino,doc=h.edit(sourceName,'new draft');
  const file=path.join(h.f.root,temporary?'src/temporary.mgn':sourceName);
  let observed=false;
  h.hooks.prompt=(title,action)=>{
   if(title.startsWith('Project inputs changed'))return;
   if(title===(trigger==='auto'?'Confirm Build Project':'Save the selected project inputs?')){
    if(temporary)fs.writeFileSync(file,'temporary');
    h.hooks.resolved=async name=>{
     if(name!==file||observed)return;
     observed=true;
     if(temporary)fs.unlinkSync(file);
     if(trigger==='folder')h.addFolder(other);
     if(trigger==='auto')await doc.save();
    };
   }
   return action;
  };
  await h.commands.run('build');
  assert(observed);
  assert.equal(fs.statSync(h.output).ino===before,temporary,'replacement after an input change requires consent');
  assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),temporary);
  if(temporary)assert.match(h.details.at(-1),/Temporary: src\/temporary\.mgn/);
  assert.equal(doc.isDirty,temporary&&trigger!=='auto');
 });
}

for(const moved of [true,false])test('draft location at Auto Save, moved='+moved,async t=>{
 const h=await commandFixture(t,'validate');
 const alias=path.join(h.f.directory,'shortcut'),nested=path.join(h.f.root,'src','nested');
 fs.mkdirSync(path.join(nested,'src'),{recursive:true});
 fs.copyFileSync(path.join(h.f.root,sourceName),path.join(nested,sourceName));
 fs.symlinkSync(h.f.root,alias);
 const doc=h.edit(sourceName,'new draft',path.join(alias,sourceName));
 h.hooks.prompt=async(title,action)=>{
  if(title==='Confirm Test Project'){
   if(moved)retarget(alias,nested);
   await doc.save();
   h.notify(moved?'src/nested/'+sourceName:sourceName);
  }
  if(!title.startsWith('Project inputs changed'))return action;
 };
 await h.commands.run('test');
 const started=path.join(h.f.root,'started');
 assert.equal(fs.readFileSync(path.join(moved?nested:h.f.root,sourceName),'utf8'),'new draft');
 if(moved)assert(!fs.existsSync(started),'CLI read the old entry after the draft moved');
 else assert.equal(fs.readFileSync(started,'utf8'),'new draft');
});

for(const direct of [true,false])test('deleted directory behind editor alias, direct='+direct,async t=>{
 const h=await commandFixture(t,'validate');
 const sub=path.join(h.f.root,'src','sub'),alias=path.join(h.f.directory,'shortcut');
 fs.mkdirSync(sub);
 fs.symlinkSync(sub,alias);
 const file=path.join(sub,'extra.mgn');
 fs.writeFileSync(file,'original');
 const doc=h.edit('src/sub/extra.mgn','draft',direct?file:path.join(alias,'extra.mgn'));
 assert.equal(fs.realpathSync(doc.uri.fsPath),file);
 fs.unlinkSync(file);
 fs.rmdirSync(sub);
 await h.commands.run('test');
 assert(doc.isDirty);
 assert(!fs.existsSync(path.join(h.f.root,'started')),'a deleted input still has a draft');
});

for(const timing of ['before stat','after stat','external change','duplicate']){
 test('saves during the post-save scan, '+timing,async t=>{
  const h=await commandFixture(t,'validate'),file=path.join(h.f.root,'src','extra.mgn');
  fs.writeFileSync(file,'old extra');
  const first=h.edit(sourceName,'new entry'),second=h.edit('src/extra.mgn','new extra');
  let seen=false;
  h.hooks.prompt=(title,action)=>{
   if(title==='Save the selected project inputs?'){
    h.hooks.lstat=async (name,...args)=>{
     const before=await fs.promises.lstat(name,...args);
     if(first.isDirty||seen||name!==file)return before;
     seen=true;
     if(timing==='duplicate'){
      const alias=path.join(h.f.directory,'shortcut');
      fs.symlinkSync(h.f.root,alias);
      h.edit('src/extra.mgn','second draft',path.join(alias,'src','extra.mgn'));
     }else{
      await second.save();
      if(timing==='external change')fs.writeFileSync(file,'external');
      if(timing==='before stat')return fs.promises.lstat(name,...args);
     }
     return before;
    };
   }
   if(!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run('test');
  assert(seen);
  const started=fs.existsSync(path.join(h.f.root,'started'));
  if(timing==='duplicate'){
   assert(!started);
   assert.match(h.errors.join(' '),/duplicate aliases/);
   assert.match(h.errors.join(' '),/Saved: src\/demo.mgn/);
   assert.match(h.errors.join(' '),/Unsaved: .*extra.mgn/);
  }else{
   assert.equal(started,timing!=='external change');
   assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),timing==='external change');
  }
 });
}

// The host rescans every root when a different folder joins the workspace.
for(const moved of [true,false])test('existing folder at final placement, moved='+moved,async t=>{
 const h=await commandFixture(t,'rename'),alias=path.join(h.f.directory,'secondary');
 const outputRoot=path.dirname(path.dirname(h.output)),other=siblingProject(h,'independent');
 fs.copyFileSync(path.join(h.f.root,manifestName),path.join(outputRoot,manifestName));
 fs.symlinkSync(siblingProject(h,'sibling'),alias);
 h.addFolder(alias);
 await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 let conflict;
 await h.pause('build',()=>{
  if(moved)retarget(alias,outputRoot);
  h.addFolder(other);
  conflict=h.commands.roots.get(alias)?.source===path.dirname(h.output);
  h.removeFolder(1);
 });
 assert.equal(conflict,moved);
 assert.equal(fs.statSync(h.output).ino===before,moved);
});

for(const command of ['run','test'])for(const accept of [true,false]){
 test('observed input survives a workspace rescan, '+command+' accept='+accept,async t=>{
  const h=await commandFixture(t,'validate'),other=siblingProject(h,'independent');
  const doc=h.edit(sourceName,'approved'),extra=path.join(h.f.root,'src/extra.mgn');
  h.hooks.prompt=(title,action)=>{
   if(title==='Save the selected project inputs?'){
    fs.writeFileSync(extra,'temporary input');
    h.hooks.resolved=file=>{
     if(file!==extra)return;
     h.hooks.resolved=undefined;
     fs.unlinkSync(extra);
     h.addFolder(other);
    };
   }
   if(accept||!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run(command);
  assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
  assert.equal(doc.isDirty,!accept);
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),accept);
 });
}

for(const outside of [true,false])test('draft restored after an intervening Auto Save, outside='+outside,async t=>{
 const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
 const target=outside?siblingProject(h,'independent'):path.join(h.f.root,'src/nested');
 fs.mkdirSync(path.join(target,'src'),{recursive:true});
 fs.symlinkSync(h.f.root,alias);
 const doc=h.edit(sourceName,'new draft',path.join(alias,sourceName));
 h.hooks.prompt=async(title,action)=>{
  if(title==='Confirm Test Project'){
   retarget(alias,target);
   await doc.save();
   retarget(alias,h.f.root);
  }
  return action;
 };
 await h.commands.run('test');
 assert(!doc.isDirty);
 assert.equal(fs.readFileSync(path.join(target,sourceName),'utf8'),'new draft');
 assert.match(h.errors.join(''),/destination changed/);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const part of ['folder','source','manifest'])test('a rescan observes a temporary protected '+part+' without a folder event',async t=>{
 const h=await commandFixture(t,'rename');
 const outputRoot=path.dirname(path.dirname(h.output)),other=siblingProject(h,'sibling');
 const alias=path.join(h.f.directory,'secondary');
 fs.symlinkSync(other,alias);
 h.addFolder(alias);
 await priorBuild(h);
 const before=fs.statSync(h.output).ino;
 const entry=part==='folder'?alias:path.join(other,part==='source'?'src':manifestName);
 const target=part==='folder'?outputRoot:part==='source'?path.dirname(h.output):h.output;
 await h.pause('build',()=>{
  fs.renameSync(entry,entry+'.original');
  fs.symlinkSync(target,entry);
  h.commands.inspectWorkspace();
  fs.unlinkSync(entry);
  fs.renameSync(entry+'.original',entry);
  h.commands.inspectWorkspace();
 });
 assert.equal(fs.statSync(h.output).ino,before);
 assert.match(h.messages.join(''),/protected/i);
});

test('a final file check remembers a changed stamp even when the next scan is stable',async t=>{
 const h=await commandFixture(t,'saveCheck'),draft=h.edit(sourceName,'draft');
 let observed=false;
 h.hooks.prompt=(title,action)=>title.startsWith('Project inputs changed')?undefined:action;
 await h.pause('test',()=>{
  h.hooks.lstatSync=(file,...args)=>{
   if(!observed&&file===draft.uri.fsPath){
    observed=true;
    return fs.lstatSync(path.join(h.f.root,manifestName),...args);
   }
   return fs.lstatSync(file,...args);
  };
 });
 assert(observed);
 assert.equal(h.confirmations.filter(m=>m.startsWith('Project inputs changed')).length,1);
 assert(draft.isDirty);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const mode of ['selected','other','unchanged']){
 test('output parent observed as src during placement, '+mode,async t=>{
  const h=await commandFixture(t,'rename'),other=siblingProject(h,'independent');
  h.addFolder(other);
  await priorBuild(h);
  const before=fs.statSync(h.output).ino,parent=path.dirname(h.output);
  const {dev,ino}=fs.statSync(parent,{bigint:true});
  const src=path.join(mode==='other'?other:h.f.root,'src');
  let observed=false;
  await h.pause('build',async()=>{
   if(mode!=='unchanged'){
    fs.renameSync(src,src+'.original');
    fs.renameSync(parent,src);
   }
   h.hooks.pick=items=>{
    observed=items.some(item=>item.project.sourceKey===dev+':'+ino);
    return undefined;
   };
   try{await h.commands.run('test');}
   finally{
    h.hooks.pick=undefined;
    if(mode!=='unchanged'){
     fs.renameSync(src,parent);
     fs.renameSync(src+'.original',src);
    }
   }
  });
  assert.equal(observed,mode!=='unchanged');
  assert.equal(fs.statSync(h.output).ino===before,observed);
 });
}

// The same physical addition must require review on both sides of beginScan.
for(const mode of ['before','during','existing','missing','before-run','before-build','during-build','accepted']){
 test('entry recreated by Auto Save, '+mode,async t=>{
  const h=await commandFixture(t,'validate');
  const op=mode.endsWith('-build')?'build':mode.endsWith('-run')?'run':'test';
  if(op==='build'){await priorBuild(h);h.confirmations.length=0;}
  const previous=op==='build'&&fs.statSync(h.output).ino;
  const file=path.join(h.f.root,sourceName),doc=h.edit(sourceName,'restored entry');
  if(mode!=='existing')fs.unlinkSync(file);
  let saved=false;
  const save=async()=>{
   if(saved||mode==='missing')return;
   saved=true;
   await doc.save();
   h.notify(sourceName);
   await [...h.commands.states.values()][0].review.settled();
  };
  h.hooks.prompt=async(title,action)=>{
   if(title.startsWith('Confirm ')){
    if(mode.startsWith('during'))h.hooks.enumerate=save;
    else await save();
   }
   if(mode==='accepted'||!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run(op);
  assert.equal(saved,mode!=='missing');
  const started=op==='build'?fs.statSync(h.output).ino!==previous:fs.existsSync(path.join(h.f.root,'started'));
  assert.equal(started,mode==='existing'||mode==='accepted');
  if(saved)assert.equal(h.confirmations.filter(x=>x.startsWith('Project inputs changed')).length,mode==='existing'?0:1);
  if(mode==='accepted')assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'restored entry');
 });
}

// An external editor can move into the project as well as out of it.
// The extension must not try to reverse an editor's independent Auto Save.
for(const mode of ['incoming','unchanged','already inside','incoming build','incoming dirty','incoming then back']){
 test('ownership at command confirmation, '+mode,async t=>{
  const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
  const other=siblingProject(h,'independent'),build=mode==='incoming build';
  h.addFolder(other);
  fs.writeFileSync(path.join(other,sourceName),'original B');
  const inside=mode==='already inside',moved=mode.startsWith('incoming');
  fs.symlinkSync(inside?h.f.root:other,alias);
  if(build){await priorBuild(h);h.confirmations.length=0;}
  const previous=build&&fs.statSync(h.output).ino;
  const doc=h.edit(sourceName,inside?'A draft':'B draft',path.join(alias,sourceName));
  assert.equal(fs.realpathSync(doc.uri.fsPath),path.join(inside?h.f.root:other,sourceName));
  h.hooks.prompt=async(title,action)=>{
   if(title.startsWith('Confirm ')){
    if(moved)retarget(alias,h.f.root);
    if((moved&&mode!=='incoming dirty')||inside){await doc.save();h.notify(sourceName);}
    if(mode==='incoming then back')retarget(alias,other);
   }
   if(!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run(build?'build':'test');
  const started=path.join(h.f.root,'started');
  if(moved){
   assert.match(h.errors.join(''),/destination changed/);
   assert.equal(doc.isDirty,mode==='incoming dirty');
   assert.equal(fs.readFileSync(path.join(h.f.root,sourceName),'utf8'),doc.isDirty?'source snapshot\n':'B draft');
   assert.equal(fs.readFileSync(path.join(other,sourceName),'utf8'),'original B');
  }
  if(build)assert.equal(fs.statSync(h.output).ino,previous);
  else assert.equal(fs.existsSync(started),!moved);
  if(!moved)assert.equal(fs.readFileSync(started,'utf8'),inside?'A draft':'source snapshot\n');
 });
}

for(const via of ['direct','subdirectory','root','deleted','unrelated']){
 test('parent no longer a directory, '+via,async t=>{
  const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
  const project=via==='unrelated'?siblingProject(h,'independent'):h.f.root;
  const file='src/sub/extra.mgn',target=path.join(project,file),dir=path.dirname(target);
  fs.mkdirSync(dir);
  fs.writeFileSync(target,'original');
  fs.symlinkSync(via==='root'?project:dir,alias);
  const editor=via==='direct'?target:path.join(alias,via==='root'?file:'extra.mgn');
  const doc=h.edit(file,'draft',editor);
  assert.equal(fs.realpathSync(editor),target);
  fs.unlinkSync(target);
  fs.rmdirSync(dir);
  if(via!=='deleted')fs.writeFileSync(dir,'now a file');
  await h.commands.run('test');
  assert(doc.isDirty);
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),via==='unrelated');
 });
}

for(const mode of ['second then first','first then second','single','external']){
 test('consecutive Auto Save completions, '+mode,async t=>{
  const h=await commandFixture(t,'validate');
  fs.writeFileSync(path.join(h.f.root,'src','extra.mgn'),'old extra');
  const x=h.edit(sourceName,'new entry'),y=h.edit('src/extra.mgn','new extra');
  const [a,b]=mode==='first then second'?[y,x]:[x,y];
  let seen=false;
  h.hooks.prompt=(title,action)=>{
   if(title==='Save the selected project inputs?'){
    // Delay the editor notification until the extension is verifying the write.
    fs.writeFileSync(b.uri.fsPath,b.getText());
    b.isDirty=false;
    h.hooks.afterRead=async read=>{
     if(read!==b.uri.fsPath||seen)return;
     seen=true;
     if(mode!=='single')await a.save();
     h.hooks.saved(b);
     if(mode==='external')fs.writeFileSync(b.uri.fsPath,'external');
    };
   }
   if(!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run('test');
  assert(seen);
  assert.equal(h.confirmations.some(x=>x.startsWith('Project inputs changed')),mode==='external');
  assert.equal(fs.existsSync(path.join(h.f.root,'started')),mode!=='external');
 });
}

// Check project continuity independently of the diagnostic cache.
async function whileReading(h, file, change) {
 const source=buildSync({entryPoints:['src/session.ts'],bundle:true,platform:'node',format:'cjs',
  external:['vscode','vscode-languageclient/node'],write:false}).outputFiles[0].text;
 const mod=new Module(__filename);
 let armed=true;
 const localFs={...fs,promises:{...fs.promises,open:async(...args)=>{
  const f=await fs.promises.open(...args);
  if (args[0]===file && armed) {
   const read=f.read.bind(f);
   f.read=async(...a)=>{
    if(!armed)return read(...a);
    armed=false;
    const restore=change();
    const result=await read(...a);
    restore?.();
    return result;
   };
  }
  return f;
 }}};
 mod.require=id=>id==='node:fs'?localFs:id==='vscode'?{workspace:h.workspace}:id==='vscode-languageclient/node'?{LanguageClient:class{}}:require(id);
 mod._compile(source,__filename);
 const session=new mod.exports.Session('fixture',h.workspace.workspaceFolders[0],[],{},undefined,
  folder=>h.commands.manifestFor(folder));
 await session.publishManifest({scheme:'file',fsPath:file},()=>true,async()=>[]);
 assert(!armed);
}
for(const mode of ['timestamp','comment','same bytes','unchanged','namespace','reverted','draft comment','draft reverted'])test('history during diagnostic read, '+mode,async t=>{
 const h=await commandFixture(t,'validate'),state=await priorBuild(h);
 const file=path.join(h.f.root,manifestName),text=fs.readFileSync(file,'utf8');
 if(mode.startsWith('draft'))h.edit(manifestName,text+'# draft\n');
 await whileReading(h,file,()=>{
  if(mode.endsWith('comment'))fs.writeFileSync(file,text+'# more\n');
  if(mode==='same bytes')fs.writeFileSync(file,text);
  if(mode==='timestamp')fs.utimesSync(file,1700000000,1700000000);
  if(mode==='namespace'||mode.endsWith('reverted'))fs.writeFileSync(file,text.replace('Demo','Next'));
  if(mode.endsWith('reverted'))return ()=>fs.writeFileSync(file,text);
 });
 await state.settled();
 const changed=mode==='namespace'||mode.endsWith('reverted');
 assert.deepEqual(state.history.args,changed?[]:['previous']);
 assert.equal(!!state.history.previous(h.output),!changed);
});

test('consecutive Auto Save completions in reverse order across three inputs',async t=>{
 const h=await commandFixture(t,'validate');
 const names=[sourceName,'src/other.mgn','src/last.mgn'];
 const docs=names.map((name,i)=>{
  if(i)fs.writeFileSync(path.join(h.f.root,name),'old');
  return h.edit(name,'draft '+i);
 });
 const writes=[];
 h.hooks.prompt=(title,action)=>{
  if(title==='Save the selected project inputs?'){
   const save=i=>{
    writes.push(i);
    fs.writeFileSync(docs[i].uri.fsPath,docs[i].getText());
    docs[i].isDirty=false;
   };
   save(2);
   h.hooks.afterRead=file=>{
    const i=writes.at(-1);
    if(file!==docs[i].uri.fsPath)return;
    if(i)save(i-1);
    else h.hooks.afterRead=undefined;
    h.hooks.saved(docs[i]);
   };
  }
  if(!title.startsWith('Project inputs changed'))return action;
 };
 await h.commands.run('test');
 assert.deepEqual(writes,[2,1,0]);
 assert(!h.confirmations.some(x=>x.startsWith('Project inputs changed')));
 assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'draft 0');
});

for(const phase of ['saveCheck','rename'])test('output parent observed as src before '+phase+' via workspace alias',async t=>{
 const h=await commandFixture(t,phase);
 h.alias();
 const parent=path.dirname(h.output),src=path.join(h.f.root,'src');
 const doc=phase==='saveCheck'?h.edit(sourceName,'draft'):undefined;
 await h.pause('build',()=>{
  fs.renameSync(src,src+'.original');
  fs.renameSync(parent,src);
  try{h.commands.inspectWorkspace();}
  finally{
   fs.renameSync(src,parent);
   fs.renameSync(src+'.original',src);
  }
 },/protected|cancelled/i);
 assert(!fs.existsSync(h.output));
 if(doc)assert(doc.isDirty);
});

for(const conflict of [true,false]){
 test('another project manifest has the previous output identity, conflict='+conflict,async t=>{
  const h=await commandFixture(t,'rename'),other=siblingProject(h,'independent');
  h.addFolder(other);
  await priorBuild(h);
  const previous=fs.statSync(h.output,{bigint:true});
  const file=path.join(other,manifestName),moved=conflict?h.output:path.join(h.f.directory,'temporary');
  if(!conflict)fs.writeFileSync(moved,'unrelated');
  let observed=false;
  await h.pause('build',()=>{
   fs.renameSync(file,file+'.original');
   fs.renameSync(moved,file);
   h.hooks.lstatSync=(name,...args)=>{
    const st=fs.lstatSync(name,...args);
    if(name===file&&st&&BigInt(st.dev)===previous.dev&&BigInt(st.ino)===previous.ino)observed=true;
    return st;
   };
   try{h.commands.inspectWorkspace();}
   finally{
    h.hooks.lstatSync=undefined;
    fs.renameSync(file,moved);
    fs.renameSync(file+'.original',file);
   }
  });
  assert.equal(observed,conflict);
  assert.equal(fs.statSync(h.output,{bigint:true}).ino===previous.ino,conflict);
 });
}

for(const mode of ['create','replace','other name','unchanged']){
 test('output parent observed as a workspace root, '+mode,async t=>{
  const h=await commandFixture(t,'rename'),other=siblingProject(h,'independent');
  h.addFolder(other);
  const parent=path.dirname(h.output);
  h.output=path.join(parent,mode==='other name'?'app':manifestName);
  h.hooks.input=()=>h.output;
  if(mode!=='create')await priorBuild(h);
  const before=fs.statSync(h.output,{throwIfNoEntry:false})?.ino;
  const {dev,ino}=fs.statSync(parent,{bigint:true});
  let observed=false;
  await h.pause('build',()=>{
   if(mode!=='unchanged'){
    fs.renameSync(other,other+'.original');
    fs.renameSync(parent,other);
   }
   try{
    observed=h.commands.inspectWorkspace().observed.some(p=>p?.key===dev+':'+ino);
   }finally{
    if(mode!=='unchanged'){
     fs.renameSync(other,parent);
     fs.renameSync(other+'.original',other);
    }
   }
  });
  assert.equal(observed,mode!=='unchanged');
  assert.equal(fs.statSync(h.output,{throwIfNoEntry:false})?.ino===before,
   mode==='create'||mode==='replace');
 });
}

for(const mode of ['create','replace','independent']){
 test('protection update after rename before result, '+mode,async t=>{
  const h=await commandFixture(t,'validate'),other=siblingProject(h,'independent');
  fs.copyFileSync(path.join(h.f.root,manifestName),path.join(path.dirname(path.dirname(h.output)),manifestName));
  if(mode!=='create')await priorBuild(h);
  const before=fs.statSync(h.output,{throwIfNoEntry:false})?.ino;
  const script=path.join(h.f.directory,'publication.py'),source=fs.readFileSync(script,'utf8');
  const ready=path.join(h.f.directory,'renamed'),resume=path.join(h.f.directory,'continue');
  assert(source.includes('os.fsync(self.parent_fd)'));
  fs.writeFileSync(script,source.replace('os.fsync(self.parent_fd)',`import time
            Path(${JSON.stringify(ready)}).touch()
            until = time.monotonic() + 6
            while not os.path.exists(${JSON.stringify(resume)}):
                if time.monotonic() > until: raise RuntimeError('Gate timeout')
                time.sleep(.005)
            os.fsync(self.parent_fd)`));
  const operation=h.commands.run('build');
  try{
   for(let i=0;i<500&&!fs.existsSync(ready);i++)await wait(10);
   assert(fs.existsSync(ready));
   assert.notEqual(before,fs.statSync(h.output).ino);
   if(mode==='independent')h.addFolder(other);
   else h.addFolder();
   h.removeFolder(1);
  }finally{
   fs.writeFileSync(resume,'');
   await operation;
  }
  assert.notEqual(before,fs.statSync(h.output).ino);
  const state=[...h.commands.states.values()][0];
  assert.equal(!!state?.history.previous(h.output),mode==='independent');
  if(mode!=='independent')assert.match(h.messages.join('')+h.errors.join('')+h.confirmations.join(''),/protect|conflict/i);
 });
}

// Selection precedes the first asynchronous open of the project directory.
for(const mode of ['open','open out','open auto','open auto build','enumerate auto','enumerate out','unchanged']){
 test('draft ownership while opening the selected root, '+mode,async t=>{
  const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
  const other=siblingProject(h,'independent'),out=mode.endsWith('out');
  h.addFolder(other);
  fs.writeFileSync(path.join(other,sourceName),'original B');
  fs.symlinkSync(out?h.f.root:other,alias);
  const doc=h.edit(sourceName,out?'A draft':'B draft',path.join(alias,sourceName));
  let moved=false;
  const move=()=>{
   if(moved)return;
   assert.equal([...h.commands.active.values()][0].project.root,h.f.root);
   assert.equal(fs.realpathSync(doc.uri.fsPath),path.join(out?h.f.root:other,sourceName));
   moved=true;
   retarget(alias,out?other:h.f.root);
  };
  h.hooks.open=async(name,...args)=>{
   const handle=await fs.promises.open(name,...args);
   if(name===h.f.root&&mode.startsWith('open'))move();
   return handle;
  };
  if(mode.startsWith('enumerate'))h.hooks.enumerate=move;
  h.hooks.prompt=async(title,action)=>{
   if(title.startsWith('Confirm ')&&mode.includes('auto')){await doc.save();h.notify(sourceName);}
   if(!title.startsWith('Project inputs changed'))return action;
  };
  const build=mode.endsWith('build');
  await h.commands.run(build?'build':'test');
  assert.equal(moved,mode!=='unchanged');
  assert.equal(fs.existsSync(build?h.output:path.join(h.f.root,'started')),!moved);
  if(!mode.includes('auto'))assert(doc.isDirty);
 });
}

for(const mode of ['test','run','build','watcher first','watcher late','existing','existing late','no watcher','command prompt']){
 test('Auto Save on initial enumeration, '+mode,async t=>{
  const h=await commandFixture(t,'validate'),op=['build','run'].includes(mode)?mode:'test';
  if(op==='build'){await priorBuild(h);h.confirmations.length=0;}
  const before=op==='build'&&fs.statSync(h.output).ino;
  const doc=h.edit(sourceName,'restored input');
  const existing=mode.startsWith('existing');
  if(!existing)fs.unlinkSync(doc.uri.fsPath);
  let done=false;
  const save=async()=>{
   if(done)return;
   done=true;
   const review=[...h.commands.states.values()][0].review;
   if(mode==='watcher first'){
    fs.writeFileSync(doc.uri.fsPath,doc.getText());
    doc.isDirty=false;
    h.notify(sourceName);
    h.hooks.saved(doc);
   }else{
    await doc.save();
    if(mode.endsWith('late'))await review.settled();
    if(mode!=='no watcher')h.notify(sourceName);
   }
   await review.settled();
  };
  if(mode!=='command prompt')h.hooks.enumerate=save;
  h.hooks.prompt=async(title,action)=>{
   if(mode==='command prompt'&&title.startsWith('Confirm '))await save();
   if(!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run(op);
  assert(done);
  const started=op==='build'?before!==fs.statSync(h.output).ino:fs.existsSync(path.join(h.f.root,'started'));
  assert.equal(started,existing);
  assert.equal(h.confirmations.some(m=>m.startsWith('Project inputs changed')),!existing);
  if(!existing)assert.match(h.details.at(-1),/Added: src\/demo\.mgn/);
 });
}

for(const mode of ['three','four','eight','four together','first still dirty']){
 test('Auto Save between final validations, '+mode,async t=>{
  const h=await commandFixture(t,'validate');
  const docs=[h.edit(sourceName,'changed')];
  const total=mode==='three'?3:mode==='first still dirty'?5:mode==='eight'?8:4;
  while(docs.length<total){
   const file='src/doc'+docs.length+'.mgn';
   fs.writeFileSync(path.join(h.f.root,file),'old');
   docs.push(h.edit(file,'new'+docs.length));
  }
  let count=0,i=docs.length;
  h.hooks.prompt=(title,action)=>{
   if(title==='Save the selected project inputs?'){
    // Auto Save the last remaining approved document during the final
    // validation for the first. No edit or unapproved write is involved.
    h.hooks.read=async()=>{
     if(++count%2!==0)return;
     while(i>(mode==='first still dirty'?1:0)){
      const doc=docs[--i];
      await doc.save();
      h.notify(path.relative(h.f.root,doc.uri.fsPath));
      if(mode!=='four together')break;
     }
    };
   }
   if(!title.startsWith('Project inputs changed'))return action;
  };
  await h.commands.run('test');
  assert.equal(i,mode==='first still dirty'?1:0);
  assert.deepEqual(h.errors,[]);
  assert.equal(fs.readFileSync(path.join(h.f.root,'started'),'utf8'),'changed');
  assert(!docs.some(doc=>doc.isDirty));
 });
}

for(const incoming of [true,false])test('draft saved across an alias and restored during directory open, incoming='+incoming,async t=>{
 const h=await commandFixture(t,'validate'),alias=path.join(h.f.directory,'shortcut');
 const other=siblingProject(h,'independent');
 const [first,second]=incoming?[other,h.f.root]:[h.f.root,other];
 fs.symlinkSync(first,alias);
 const doc=h.edit(sourceName,'draft',path.join(alias,sourceName));
 h.hooks.open=async(name,...args)=>{
  const handle=await fs.promises.open(name,...args);
  if(name===h.f.root){
   retarget(alias,second);
   try{await doc.save();}finally{retarget(alias,first);}
  }
  return handle;
 };
 await h.commands.run('test');
 assert(!doc.isDirty);
 assert.match(h.errors.join(''),/save destination changed/i);
 assert(!fs.existsSync(path.join(h.f.root,'started')));
});

for(const mode of ['src','manifest','independent'])test('workspace protection while retaining a published result, '+mode,async t=>{
 const conflict=mode!=='independent';
 const h=await commandFixture(t,'validate'),other=siblingProject(h,'independent');
 if(mode==='manifest')h.addFolder(other);
 const state=await priorBuild(h),previous=fs.statSync(h.output).ino;
 h.confirmations.length=0;
 h.messages.length=0;
 const remember=state.history.remember.bind(state.history);
 state.history.remember=async(...args)=>{
  await remember(...args);
  if(mode==='manifest'){
   const file=path.join(other,manifestName);
   fs.renameSync(file,file+'.original');
   fs.renameSync(h.output,file);
   try{h.commands.inspectWorkspace();}
   finally{fs.renameSync(file,h.output);fs.renameSync(file+'.original',file);}
  }else{
   h.addFolder(conflict?undefined:other);
   h.removeFolder(1);
  }
 };
 await h.commands.run('build');
 assert.deepEqual(h.errors,[]);
 assert.notEqual(fs.statSync(h.output).ino,previous);
 assert.equal(!!state.history.previous(h.output),!conflict);
 assert(h.messages.join('').includes('Built '+h.output));
 assert.match(h.messages.join(''),/finished/);
 assert.equal(h.confirmations.some(text=>text.includes(h.output)&&/protected workspace/i.test(text)),conflict);
});

test('a single manifest stat during discovery revokes replacement even if the next lookup sees the original',async t=>{
 const h=await commandFixture(t,'rename'),other=siblingProject(h,'independent');
 h.addFolder(other);
 await priorBuild(h);
 const before=fs.statSync(h.output).ino,file=path.join(other,manifestName);
 let observed=false;
 await h.pause('build',()=>{
  h.hooks.lstatSync=(name,...args)=>{
   if(name!==file||observed)return fs.lstatSync(name,...args);
   observed=true;
   fs.renameSync(file,file+'.original');
   fs.renameSync(h.output,file);
   try{return fs.lstatSync(name,...args);}
   finally{fs.renameSync(file,h.output);fs.renameSync(file+'.original',file);}
  };
  try{h.commands.inspectWorkspace();}finally{h.hooks.lstatSync=undefined;}
 });
 assert(observed);
 assert.equal(fs.statSync(h.output).ino,before);
 assert.match(h.messages.join(''),/protected workspace/i);
});

for (const phase of ['prompt','standard','source','root','unchanged']) {
 test('save ownership through the selected workspace alias during '+phase,async t=>{
  const h=await commandFixture(t,'validate'),other=siblingProject(h,'foreign');
  const alias=h.alias(),doc=h.edit(sourceName,'edited',path.join(alias,sourceName));
  const original=doc.save.bind(doc);
  const save=async()=>{
   const source=path.join(h.f.root,'src');
   if(phase==='source'){
    fs.renameSync(source,source+'.kept');
    fs.symlinkSync(path.join(other,'src'),source);
   }else if(phase==='root'){
    fs.renameSync(h.f.root,h.f.root+'.kept');
    fs.renameSync(other,h.f.root);
   }else if(phase!=='unchanged')retarget(alias,other);
   try{
    await original();
    await [...h.commands.states.values()][0]?.review.settled();
   }finally{
    if(phase==='source'){
     fs.unlinkSync(source);
     fs.renameSync(source+'.kept',source);
    }else if(phase==='root'){
     fs.renameSync(h.f.root,other);
     fs.renameSync(h.f.root+'.kept',h.f.root);
    }else if(phase!=='unchanged')retarget(alias,h.f.root);
   }
   return true;
  };
  if(phase==='standard')doc.save=save;
  h.hooks.prompt=async(title,action)=>{
   if(phase!=='standard'&&title==='Confirm Test Project')await save();
   return action;
  };
  await h.commands.run('test');
  const started=path.join(h.f.root,'started');
  assert(!doc.isDirty);
  if(phase==='unchanged'){
   assert.equal(fs.readFileSync(started,'utf8'),'edited');
   assert.deepEqual(h.errors,[]);
   return;
  }
  assert.equal(fs.readFileSync(path.join(other,sourceName),'utf8'),'edited');
  assert.equal(fs.readFileSync(path.join(h.f.root,sourceName),'utf8'),'source snapshot\n');
  assert(!fs.existsSync(started),'the selected project must not run with the old input');
  assert.match(h.errors.join(''),/destination changed|project changed/i);
  assert.doesNotMatch(h.errors.concat(h.details).join(''),/Saved: .*demo\.mgn/);
 });
}

for(const phase of ['saveCheck','build','rename'])for(const kind of ['artifact','source','note']){
 test('source identity observed during '+phase+', '+kind,async t=>{
  const conflict=kind==='artifact';
  const h=await commandFixture(t,phase),state=await priorBuild(h);
  const previous=fs.statSync(h.output).ino;
  const draft=phase==='saveCheck'?h.edit(sourceName,'draft'):undefined;
  const name=kind==='note'?'src/note.txt':'src/transient.mgn',file=path.join(h.f.root,name);
  const moved=conflict?h.output:path.join(h.f.directory,'unrelated');
  if(!conflict)fs.writeFileSync(moved,'unrelated');
  await h.pause('build',async()=>{
   fs.renameSync(moved,file);
   try{h.notify(name);await wait(10);}
   finally{fs.renameSync(file,moved);}
  },conflict?/protected|conflict/i:undefined);
  // A different source is not the artifact, but it changes the input set.
  // Before launch we can still reconfirm. Afterwards we must not publish.
  const changed=kind==='source'&&!draft;
  assert.equal(fs.statSync(h.output).ino===previous,conflict||changed);
  if(changed)assert.match(h.messages.join(''),/cancelled.*inputs changed/i);
  if(draft)assert.equal(draft.isDirty,conflict);
  if(!conflict)assert(state.history.previous(h.output));
 });
}

for(const mode of ['single observer','other folder','outside','after publication','scan','diagnostics']){
 test('shared output protection from '+mode,async t=>{
  const h=await commandFixture(t,'rename'),other=siblingProject(h,'additional');
  if(mode==='other folder'||mode==='diagnostics')h.addFolder(other);
  const state=await priorBuild(h),previous=fs.statSync(h.output).ino;
  const file=mode==='other folder'?path.join(other,'src/note.txt'):
   path.join(h.f.root,mode==='outside'?'transient.mgn':'src/transient.mgn');
  const move=fn=>{
   fs.renameSync(h.output,file);
   try{return fn();}finally{fs.renameSync(file,h.output);}
  };
  const notify=()=>move(()=>h.notify(path.relative(h.f.root,file)));
  if(mode==='after publication'){
   const remember=state.history.remember.bind(state.history);
   state.history.remember=async(...args)=>{await remember(...args);notify();};
   await h.commands.run('build');
   assert.deepEqual(h.errors,[]);
   assert.match(h.messages.join(''),/finished/);
   assert.match(h.confirmations.join(''),/not be offered for replacement/);
   assert(!state.history.previous(h.output));
  }else if(mode==='diagnostics'){
   // Only the language session in an unselected folder sees this file.
   await h.pause('build',async()=>{
    const manifest=path.join(other,manifestName);
    fs.renameSync(manifest,manifest+'.kept');
    fs.renameSync(h.output,manifest);
    try{await emptyDiagnostics(h,{uri:{scheme:'file',fsPath:manifest}},h.workspace.workspaceFolders[1]);}
    finally{fs.renameSync(manifest,h.output);fs.renameSync(manifest+'.kept',manifest);}
   },/protected/);
  }else if(mode==='scan'){
   // Deliver only the enumeration result, with the filesystem already restored.
   const source=path.join(h.f.root,sourceName);
   let seen=false;
   h.hooks.prompt=(title,action)=>{
    if(title.startsWith('Confirm '))h.hooks.lstat=async(name,...args)=>{
     if(name!==source||seen)return fs.promises.lstat(name,...args);
     seen=true;
     return move(()=>fs.statSync(file,...args));
    };
    return action;
   };
   await h.commands.run('build');
   assert(seen);
   assert.match(h.errors.join(''),/protected/);
  }else{
   await h.pause('build',()=>{
    if(mode!=='single observer')return notify();
    // Restore immediately after the first observer takes its sample.
    let captured=false;
    h.hooks.lstatSync=(name,...args)=>{
     const value=fs.lstatSync(name,...args);
     if(name===file&&!captured){captured=true;fs.renameSync(file,h.output);}
     return value;
    };
    fs.renameSync(h.output,file);
    h.notify(path.relative(h.f.root,file));
    assert(captured);
   },mode==='outside'?undefined:/protected/);
  }
  assert.equal(fs.statSync(h.output).ino===previous,!['outside','after publication'].includes(mode));
 });
}

for(const change of ['none','edit','add']){
 test('reuse a checked scan between saves, '+change,async t=>{
  const h=await commandFixture(t,'validate'),docs=[];
  const marker=path.join(h.f.root,'started');
  for(const name of [sourceName,'src/second.mgn','src/third.mgn']){
   fs.writeFileSync(path.join(h.f.root,name),'before');
   docs.push(h.edit(name,'after'));
  }
  let scans=0,checks=0;
  const grants=[];
  h.hooks.prompt=(title,action)=>{
   if(title.startsWith('Project inputs changed'))return;
   if(title.startsWith('Save the selected')){
    const {supervisor}=Array.from(h.commands.active.values())[0];
    const validate=supervisor.validate.bind(supervisor);
    h.hooks.enumerate=()=>scans++;
    supervisor.validate=async options=>{
     const reply=await validate(options);
     checks++;
     if(checks===3&&change!=='none')fs.writeFileSync(path.join(h.f.root,change==='edit'?sourceName:'src/new.mgn'),'external');
     return reply;
    };
   }
   return action;
  };
  for(const doc of docs){
   const save=doc.save.bind(doc);
   doc.save=()=>{grants.push(checks);return save();};
  }
  await h.commands.run('test');
  assert.equal(fs.existsSync(marker),change==='none');
  if(change==='none'){
   assert.deepEqual(h.errors,[]);
   assert.deepEqual(grants,[2,3,4]);
   assert.equal(checks,5);
   assert.equal(scans,6);
  }else{
   assert.deepEqual(grants,[2]);
   assert(h.confirmations.some(t=>t.startsWith('Project inputs changed')));
   assert(docs[1].isDirty&&docs[2].isDirty);
  }
 });
}
