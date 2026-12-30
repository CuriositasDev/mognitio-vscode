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
  {beforePublication:async()=>{requested=true;assert.equal(fs.existsSync(output),false);return [f.root];},published(){published=true;}});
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
  {beforePublication:async()=>{await supervisor.cancel();return true;}});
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
  {beforePublication:async()=>[f.root,added]});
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
   {beforePublication:async()=>assert.fail()});
 assert.equal(result.exitCode,0);
 assert.equal(result.status,'failed');
 assert.match(result.error,/descendants/);
 assert(!result.artifact);
});
