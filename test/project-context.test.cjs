const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const Module = require('node:module');
const {buildSync} = require('esbuild');

const code = buildSync({
  stdin: {resolveDir: process.cwd(), contents: ['Context','History','Prompts','Save','Terminal']
    .map(unit => 'export * from "./src/project'+unit+'";').join('\n')},
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false
}).outputFiles[0].text;
function load(workspace={}, window={}, other={}) {
  const mod = new Module('project');
  mod.require = name => name === 'vscode' ? {workspace,window,...other} : require(name);
  mod._compile(code,'project.cjs');
  return mod.exports;
}
const toml = name => '[project]\nname="'+name+'"\nroot_namespace="App"\n';
const uri = fsPath => ({scheme:'file',fsPath});
async function fixture(t, names=['src/example.mgn','src/other.mgn']) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'mognitio-input-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'src'));
  await fs.writeFile(path.join(root,'mognitio.toml'),toml('example'));
  const state = {project:{root,folder:root,key:load().keyOf(await fs.stat(root,{bigint:true}))},revision:0};
  const saves = [], prompts = [], docs = [];
  for (const name of names) {
    const file = path.join(root,name);
    if (name !== 'mognitio.toml') await fs.writeFile(file,'before');
    docs.push({uri:uri(file),isDirty:true,isClosed:false,version:1,async save(){
      saves.push(name);
      await fs.writeFile(file,name === 'mognitio.toml' ? toml('example') : 'after'+this.version);
      this.isDirty=false;
      return true;
    }});
  }
  const workspace={textDocuments:docs};
  const window={async showWarningMessage(title,options,action){
    prompts.push({title,...options,action});
    return action;
  }};
  const api=load(workspace,window);
  const prepare=(validate=async()=>{},guard=()=>{}) => api.prepareInputs(state,guard,async saved=>{
    await validate(saved);
    return ()=>true;
  },0);
  return {root,api,docs,state,workspace,window,prepare,saves,prompts};
}

test('platform detection requires exact unambiguous Ubuntu release fields',()=>{
  const {supportedOS}=load();
  for(const release of ['ID=ubuntu\nVERSION_ID="24.04"',"VERSION_ID='26.04'\nID=ubuntu"])assert(supportedOS(release));
  for(const release of ['ID=ubuntu\nVERSION_ID="22.04"','ID=other\nID_LIKE=ubuntu\nVERSION_ID=26.04',
    'ID=ubuntu\nID=ubuntu\nVERSION_ID=26.04','ID=ubuntu\nVERSION_ID=$(command)','ID=ubuntu'])assert(!supportedOS(release));
});

test('only exact project roots are offered and duplicate source roots exclude both aliases',async t=>{
  const {root,api}=await fixture(t);
  const second=path.join(root,'nested');
  await fs.mkdir(second);
  await fs.writeFile(path.join(second,'mognitio.toml'),toml('demo'));
  const alias=path.join(root,'alias');
  await fs.symlink(root,alias);
  const {projects,problems}=await api.discover([alias,root,second,path.join(root,'src')]);
  assert.deepEqual(projects.map(p=>p.root),[second]);
  assert.equal(problems.length,3);
});

test('active manifest selects the correct same-named root and the user still confirms',async t=>{
  const {root,window,workspace,api}=await fixture(t);
  const folders=['a','b'].map(dir=>path.join(root,dir,'project'));
  for(const dir of folders){
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'mognitio.toml'),toml('example'));
  }
  workspace.workspaceFolders=folders.map(folder=>({uri:uri(folder)}));
  window.activeTextEditor={document:{uri:uri(path.join(folders[1],'mognitio.toml'))}};
  window.showQuickPick=async items=>{
    assert.deepEqual(items.map(i=>i.detail),[folders[1],folders[0]]);
    return items[1];
  };
  assert.equal((await api.selectProject('test')).root,folders[0]);
});

test('history tracks decoded entry values and a completed switch cannot be reversed',async t=>{
  const {api,root}=await fixture(t);
  const history=new api.Candidates();
  history.observe(toml('example'));
  history.args=['','x'];
  const file=path.join(root,'output');
  await fs.writeFile(file,'app');
  const {dev,ino}=await fs.stat(file,{bigint:true});
  const output={path:file,dev:String(dev),ino:String(ino)};
  const generation=history.generation;
  await history.remember(output,generation);
  history.observe('[project]\nname="');
  assert.equal(history.previous(file),undefined);
  history.observe("# note\n[project]\nroot_namespace='App'\nname = \"ex\\u0061mple\"\n");
  assert.equal(history.previous(file),output);
  assert.deepEqual(history.args,['','x']);
  history.observe(toml('bar'));
  assert.equal(history.entry.name,'bar');
  history.observe(toml('example'));
  await history.remember(output,generation);
  assert.equal(history.previous(file),undefined);
  assert.deepEqual(history.args,[]);
  history.args=['secret'];
  history.observe(toml('example').replace('App','Other'));
  assert.equal(history.retained,false);
  history.args=['new'];
  history.forget();
  history.observe(toml('example'));
  assert.equal(history.retained,false);
});

test('queued editor notifications capture a short-lived entry change even before the next command',async t=>{
  const {root,workspace}=await fixture(t,['mognitio.toml']);
  const listeners={}, watch={dispose(){}};
  const track=(o,key)=>o[key]=fn=>{listeners[key]=fn;return {dispose(){delete listeners[key];}};};
  for(const key of ['onDidChangeTextDocument','onDidSaveTextDocument','onDidOpenTextDocument','onDidCloseTextDocument'])track(workspace,key);
  for(const key of ['onDidChange','onDidCreate','onDidDelete'])track(watch,key);
  workspace.createFileSystemWatcher=()=>watch;
  const api=load(workspace,{}, {Uri:{file:uri},RelativePattern:class{}});
  const doc=workspace.textDocuments[0];
  let text=toml('example');
  doc.getText=()=>text;
  const state=new api.ProjectState((await api.discover([root])).projects[0],await fs.open(root,'r'));
  try {
    await state.refresh();
    state.history.args=['a'];
    for(const name of ['bar','example']){
      text=toml(name);
      listeners.onDidChangeTextDocument({document:doc,contentChanges:[{}]});
    }
    await state.refresh();
    assert.equal(state.history.entry.name,'example');
    assert.deepEqual(state.history.args,[]);
    state.history.args=['b'];
    listeners.onDidDelete(doc.uri);
    await state.refresh();
    assert.deepEqual(state.history.args,[]);
  } finally {state.dispose();}
  assert.deepEqual(Object.keys(listeners),[]);
});

test('save scope includes hidden project inputs and excludes unrelated files',async t=>{
  const selected=['mognitio.toml','src/example.mgn','src/hidden.mgn','src/unreachable.mgn'];
  const f=await fixture(t,[...selected,'notes.txt','other.mgn']);
  const inputs=await f.prepare();
  assert.deepEqual(f.saves,selected);
  assert.equal(f.prompts.length,1);
  assert(!f.prompts[0].detail.includes('notes.txt'));
  assert.equal(inputs.files.get('src/hidden.mgn').toString(),'after1');
  assert(f.docs[4].isDirty && f.docs[5].isDirty);
});
test('declining save never calls a participant or validates execution',async t=>{
  const f=await fixture(t);
  f.window.showWarningMessage=async()=>undefined;
  await assert.rejects(f.prepare(()=>assert.fail()),f.api.Cancelled);
  assert.deepEqual(f.saves,[]);
});
test('a cancelled second save reports both the saved and remaining files',async t=>{
  const f=await fixture(t);
  f.docs[1].save=async()=>false;
  await assert.rejects(f.prepare(),/Saved: src\/example.mgn\nUnsaved: src\/other.mgn/);
  assert(!f.docs[0].isDirty && f.docs[1].isDirty);
});
test('a version change immediately before save invalidates the entire approval',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.prepare(async()=>{
    f.docs[0].version++;
    f.window.showWarningMessage=async()=>undefined;
  }),f.api.Cancelled);
  assert.deepEqual(f.saves,[]);
});
for(const count of [1,2])test('an edit during standard save stops before the next save or launch, remaining '+(count-1),async t=>{
  const f=await fixture(t,['src/example.mgn','src/other.mgn'].slice(0,count));
  const original=f.docs[0].save;
  f.docs[0].save=async function(){
    this.version++;
    f.state.revision++;
    f.window.showWarningMessage=async(title,{detail},action)=>{
      assert.match(title,/changed/);
      assert.match(detail,/Saved: src\/example.mgn/);
      assert.equal(action,count===1?'Continue':'Save and Continue');
    };
    return original.call(this);
  };
  await assert.rejects(f.prepare(async saved=>assert(!saved)),/Operation cancelled/);
  assert.deepEqual(f.saves,['src/example.mgn']);
  assert.equal(await fs.readFile(f.docs[0].uri.fsPath,'utf8'),'after2');
});
test('Auto Save during confirmation skips the clean document and preserves its bytes',async t=>{
  const f=await fixture(t);
  let calls=0;
  f.window.showWarningMessage=async()=>{
    calls++;
    await fs.writeFile(f.docs[1].uri.fsPath,'autosaved');
    f.docs[1].isDirty=false;
    return 'Save and Continue';
  };
  assert.equal((await f.prepare()).files.get('src/other.mgn').toString(),'autosaved');
  assert.deepEqual(f.saves,['src/example.mgn']);
  assert.equal(calls,1);
});
test('a symlink swapped in after approval blocks save and execution',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.prepare(async()=>{
    await fs.unlink(f.docs[0].uri.fsPath);
    await fs.symlink(f.docs[1].uri.fsPath,f.docs[0].uri.fsPath);
  }),/link/);
  assert.deepEqual(f.saves,[]);
});
test('arguments can be reordered or cleared without mutating history, invalid Unicode is rejected',async()=>{
  const choices=['0','Move down','empty','confirm','none'];
  const window={showQuickPick:async items=>{const choice=choices.shift();return items.find(i=>(i.id||i)===choice);}};
  const api=load({},window), history=['a b','日本語'];
  assert.deepEqual(await api.argumentsForRun(history,{}),['日本語','a b','']);
  assert.deepEqual(await api.argumentsForRun(history,{}),[]);
  assert.deepEqual(history,['a b','日本語']);
  assert(api.argumentError('\0') && api.argumentError('\udc00'));
  assert.equal(api.argumentError('🧪'),undefined);
});
test('pseudoterminal separates streaming UTF-8, control escapes, line input, EOF and stop',async()=>{
  let output='',pty,stops=0;
  const lines=[];
  class Emitter {fire(s){output+=s;}dispose(){}}
  const window={createTerminal(opts){assert(opts.isTransient);pty=opts.pty;return {show(){}};}};
  const {ProjectTerminal}=load({},window,{EventEmitter:Emitter});
  const terminal=new ProjectTerminal('test',{close(){}},{async writeInput(s){lines.push(s);},endInput(){lines.push(null);}},()=>stops++);
  pty.open();await terminal.ready;
  const bytes=Buffer.from('語\n');
  terminal.stream('stdout',bytes.subarray(0,2));terminal.stream('stdout',bytes.subarray(2));
  terminal.stream('stderr',Buffer.from('\x1b[2J'));
  terminal.enableInput();
  pty.handleInput('aX\b b\r\n日本語\x04');
  pty.handleInput('ignored\r');
  pty.handleInput('\x03');
  terminal.finish({status:'finished',exitCode:5,outputComplete:true});
  pty.close();
  assert.equal(stops,1);
  assert.deepEqual(lines,['a b\n','日本語',null]);
  assert.match(output,/\[stdout\] 語\r\n\[stderr\] \\u\{1b\}\[2J/);
  assert.match(output,/Exit code 5/);
  assert(!output.includes('compiler'));
});
for(const dirty of [false,true])test('a stale workspace after validation blocks '+(dirty?'save':'snapshot approval'),async t=>{
  const f=await fixture(t,['src/example.mgn']);
  f.docs[0].isDirty=dirty;
  let checks=0;
  await assert.rejects(f.api.prepareInputs(f.state,()=>{},async()=>{
    if(++checks===2)throw Error('Overlap on rediscovery');
    return ()=>false;
  },0),/Overlap on rediscovery/);
  assert.equal(checks,2);
  assert.deepEqual(f.saves,[]);
  assert.equal(f.prompts.length,dirty?1:0);
});

test('a retargeted workspace alias cannot redirect the approved document save',async t=>{
  const f=await fixture(t,['src/example.mgn']);
  const alias=path.join(f.root,'workspace'),other=path.join(f.root,'other');
  await fs.mkdir(path.join(other,'src'),{recursive:true});
  const foreign=path.join(other,'src/example.mgn');
  await fs.writeFile(foreign,'unrelated');
  await fs.symlink(f.root,alias);
  f.state.project.folder=alias;
  const history=f.state.history=new f.api.Candidates();
  history.observe(toml('example'));
  history.args=['previous'];
  const file=path.join(f.root,'app');
  await fs.writeFile(file,'artifact');
  const {dev,ino}=await fs.stat(file,{bigint:true});
  await history.remember({path:file,dev:String(dev),ino:String(ino)},history.generation);
  t.after(()=>history.forget());
  const doc=f.docs[0];
  doc.uri=uri(path.join(alias,'src/example.mgn'));
  doc.save=async()=>{f.saves.push(doc.uri.fsPath);await fs.writeFile(doc.uri.fsPath,'edited');doc.isDirty=false;return true;};
  const attempt=f.prepare(async saved=>{
    if(!saved){await fs.unlink(alias);await fs.symlink(other,alias);}
  });
  const [result]=await Promise.allSettled([attempt]);
  assert.equal(await fs.readFile(foreign,'utf8'),'unrelated');
  assert.deepEqual(f.saves,[]);
  assert.equal(result.status,'rejected');
  assert.match(result.reason.message,/destination|project changed/i);
  await fs.unlink(alias);
  await fs.symlink(f.root,alias);
  history.observe(toml('example'));
  assert.deepEqual([history.args,history.previous(file)],[[],undefined]);
});
