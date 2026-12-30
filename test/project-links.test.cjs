const {test} = require('node:test');
const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const Module = require('node:module');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const source = buildSync({entryPoints:['src/projectLinks.ts'],bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false}).outputFiles[0].text;
const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
async function until(condition){for(let i=0;i<300;i++){if(condition())return;await tick();}throw Error('Result timed out');}
function event(){const listeners=new Set();return {on:f=>{listeners.add(f);return {dispose(){listeners.delete(f);}};},fire:value=>{for(const f of listeners)f(value);},get size(){return listeners.size;}};}
async function harness(t,{cols=80,text='😀ab',stderr='mgn: src/a.mgn:1:2: type: invalid value [bytes 4,5)\n',workspaceAlias=false,beforeAttach,beforeInputRead,onMembershipLost}={}){
 const root=await fs.mkdtemp('/tmp/mognitio-project-links-');await fs.mkdir(path.join(root,'src'));
 await fs.writeFile(path.join(root,'src/a.mgn'),text);await fs.writeFile(path.join(root,'mognitio.toml'),'[project]\n');
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const workspaceRoot=workspaceAlias?path.join(root,'workspace'):root;
 if(workspaceAlias)await fs.symlink(root,workspaceRoot);
 const change=event(),folders=event(),closed=event(),diskChange=event(),diskCreate=event(),diskDelete=event();
 let provider,valid=true,opened=0,shown=0,warning=[],output='',watchDisposed=false,holdOpen,holdShow,onStat,onTextRead;
 const uri=file=>({scheme:'file',fsPath:file,toString(){return 'file:'+file;}});
 class Position{constructor(line,character){this.line=line;this.character=character;}}
 class Range{constructor(a,b,c,d){if(typeof a==='number'){this.start=new Position(a,b);this.end=new Position(c,d);}else{this.start=a;this.end=b;}}}
 const workspace={isTrusted:true,textDocuments:[],onDidChangeTextDocument:change.on,onDidChangeWorkspaceFolders:folders.on,
  getWorkspaceFolder:()=>({uri:uri(workspaceRoot)}),
  createFileSystemWatcher:()=>({onDidChange:diskChange.on,onDidCreate:diskCreate.on,onDidDelete:diskDelete.on,dispose(){watchDisposed=true;}}),
  async openTextDocument(file){opened++;if(holdOpen)await holdOpen;const content=(await fs.readFile(file.fsPath,'utf8')).replace(/^\uFEFF/,'');
   const doc={uri:file,version:1,getText(range){onTextRead?.(range);if(!range)return content;const lines=content.split('\n');
    const offset=p=>lines.slice(0,p.line).reduce((a,l)=>a+l.length+1,0)+p.character;
    return content.slice(offset(range.start),offset(range.end));}};workspace.textDocuments.push(doc);return doc;}};
 const editor={selection:null,revealRange(range){this.revealed=range;}};
 const vscode={workspace,Uri:{file:uri},Range,Selection:Range,RelativePattern:class{},
  window:{registerTerminalLinkProvider(p){provider=p;return {dispose(){}};},onDidCloseTerminal:closed.on,
   async showTextDocument(doc){shown++;editor.document=doc;if(holdShow)await holdShow;return editor;},showWarningMessage(message){warning.push(message);return Promise.resolve();}}};
 const instrumentedFs={...fs,async stat(file,...args){
  const value=await fs.stat(file,...args);if(onStat)await onStat(file);return value;
 },async open(file,...args){
  if(beforeInputRead && file===path.join(root,'src/a.mgn')){
   const hook=beforeInputRead;beforeInputRead=undefined;await hook({root,file});
  }
  return fs.open(file,...args);
 }};
 const mod=new Module('project-links');mod.require=id=>id==='vscode'?vscode:id==='node:fs/promises'?instrumentedFs:
  id==='node:fs'?{...fsSync,promises:instrumentedFs}:require(id);
 mod._compile(source,'project-links.cjs');
 const losses=[];const links=new mod.exports.ProjectLinks((root,folder,key)=>{
  losses.push({root,folder,key});onMembershipLost?.(root,folder,key);
 }),terminal={name:'owned'},inputs=new Map([['mognitio.toml',Buffer.from('[project]\n')],['src/a.mgn',Buffer.from(text)]]);
 t.after(()=>links.dispose());
 const keyOf=st=>st.dev+':'+st.ino;
 const stamp=st=>[keyOf(st),st.size,st.ctimeNs,st.mtimeNs,st.mode,st.nlink].join(':');
 const launch={key:keyOf(await fs.stat(root,{bigint:true})),stamps:new Map()};
 for(const name of inputs.keys())launch.stamps.set(name,stamp(await fs.lstat(path.join(root,name),{bigint:true})));
 if(beforeAttach)await beforeAttach({root,workspaceRoot,launch});
 links.attach(terminal,root,stderr,inputs,s=>{output+=s;},cols,()=>valid,workspaceRoot,launch);
 function attachResult(options={}){
  const terminal={name:'additional'},selectedRoot=options.root??root,folder=options.workspaceRoot??workspaceRoot;
  let output='';
  links.attach(terminal,selectedRoot,stderr,options.inputs??inputs,value=>{output+=value;},cols,()=>valid,folder,options.launch??launch);
  return {terminal,get output(){return output;},
   async ready(){await until(()=>output.includes('Mognitio compiler locations'));},
   async link(){const line=output.split('\r\n').filter(value=>value.startsWith('M')&&!value.startsWith('Mognitio')).at(-1);
    return (await provider.provideTerminalLinks({terminal,line}))[0];}};
 }
 return {links,terminal,root,workspaceRoot,workspace,provider,launch,inputs,losses,attachResult,editor,change,folders,closed,diskChange,diskCreate,diskDelete,
  get output(){return output;},get warnings(){return warning;},get opened(){return opened;},get shown(){return shown;},
  get watchDisposed(){return watchDisposed;},set valid(v){valid=v;},set holdOpen(v){holdOpen=v;},set holdShow(v){holdShow=v;},set onStat(v){onStat=v;},set onTextRead(v){onTextRead=v;},set beforeInputRead(v){beforeInputRead=v;},
  async ready(){await until(()=>output.includes('Mognitio compiler locations'));},
  lines(){return output.split('\r\n').filter(line=>line.startsWith('M')&&!line.startsWith('Mognitio'));},
  async link(line){return (await provider.provideTerminalLinks({terminal,line:line??this.lines().at(-1)}))[0];}};
}
test('only owned terminal registered rows link; click opens exact UTF-16 selection without command or save',async t=>{
 const h=await harness(t);await h.ready();
 assert.deepEqual(await h.provider.provideTerminalLinks({terminal:{},line:h.lines()[0]}),[]);
 assert.deepEqual(await h.provider.provideTerminalLinks({terminal:h.terminal,line:'mgn: src/a.mgn:1:2: type: invalid value [bytes 4,5)'}),[]);
 const link=await h.link();assert.match(link.tooltip,/Mognitio compiler: src\/a.mgn \(1, 2\)/);
 const {tooltip,...identity}=link;assert(!JSON.stringify(identity).includes(h.root));
 assert(tooltip.includes(h.root));await h.provider.handleTerminalLink(link);
 assert.equal(h.opened,1);assert.equal(h.shown,1);
 assert.deepEqual({...h.editor.selection.start},{line:0,character:2});
 assert.deepEqual({...h.editor.selection.end},{line:0,character:3});
});
test('input edit then changed-back permanently retires links and clears source references',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();
 const doc={uri:{scheme:'file',fsPath:path.join(h.root,'src/a.mgn')}};
 h.change.fire({document:doc,contentChanges:[{text:'changed'}]});
 h.change.fire({document:doc,contentChanges:[{text:'😀ab'}]});
 await h.provider.handleTerminalLink(link);assert.equal(h.opened,0);assert.equal(h.shown,0);
 assert.match(h.warnings[0],/edited.*Run the command again/);
 const state=h.links.results.get(h.terminal);
 assert.equal(state.root,undefined);assert.equal(state.targets,undefined);assert.equal(state.inputs,undefined);
 assert(h.watchDisposed);assert(state.rows.size>0);assert(!JSON.stringify([...state.rows.values()]).includes('src/a.mgn'));
});
test('late unchanged save events preserve links but changed-back disk writes retire them',async t=>{
 const h=await harness(t);await h.ready();
 h.diskChange.fire({scheme:'file',fsPath:path.join(h.root,'src/a.mgn')});
 const link=await h.link();await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);
 await fs.writeFile(path.join(h.root,'src/a.mgn'),'other');await fs.writeFile(path.join(h.root,'src/a.mgn'),'😀ab');
 h.diskChange.fire({scheme:'file',fsPath:path.join(h.root,'src/a.mgn')});
 await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);assert.match(h.warnings.at(-1),/no longer match/);
});
test('same bytes at a replaced inode and a symlink are refused',async t=>{
 for(const mode of ['replace','symlink']){
  const h=await harness(t);await h.ready();const link=await h.link(),file=path.join(h.root,'src/a.mgn');
  await fs.rename(file,file+'.old');
  if(mode==='replace')await fs.writeFile(file,'😀ab');else await fs.symlink(file+'.old',file);
  await h.provider.handleTerminalLink(link);assert.equal(h.opened,0);assert.equal(h.shown,0);
 }
});
test('an unrelated workspace removal is harmless; original membership loss is permanent',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();
 h.folders.fire({removed:[{uri:{fsPath:'/unrelated-project'}}],added:[]});
 await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);
 h.folders.fire({removed:[{uri:{fsPath:h.root}}],added:[]});
 await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);assert.match(h.warnings.at(-1),/workspace was removed/);
});
test('trust loss does not access source and regrant cannot restore old links',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();
 h.workspace.isTrusted=false;await h.provider.handleTerminalLink(link);
 assert.equal(h.opened,0);assert.match(h.warnings[0],/trust/);
 h.workspace.isTrusted=true;await h.provider.handleTerminalLink(link);assert.equal(h.opened,0);
});
test('invalidating while openTextDocument is pending prevents showing or selecting it',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();
 let resolve;h.holdOpen=new Promise(r=>{resolve=r;});
 const click=h.provider.handleTerminalLink(link);await until(()=>h.opened===1);
 h.links.invalidate(h.root);resolve();await click;assert.equal(h.shown,0);assert.equal(h.editor.selection,null);
});
test('unknown initial dimensions defer results; resize replaces old links and retains all fragments',async t=>{
 const h=await harness(t,{cols:undefined,stderr:'mgn: src/a.mgn:1:2: type: '+ '語😀'.repeat(500)+' [bytes 4,5)\n'});
 // The default in harness is bypassed explicitly to exercise unknown dimensions.
 const state=h.links.results.get(h.terminal);state.cols=undefined;
 await until(()=>state.targets);assert.equal(h.output,'');
 h.links.resize(h.terminal,80);await h.ready();const old=await h.link(),before=h.output.length;
 h.links.resize(h.terminal,40);await until(()=>h.output.length>before);
 await h.provider.handleTerminalLink(old);assert.equal(h.shown,0);assert.match(h.warnings.at(-1),/latest Mognitio/);
 const fresh=await h.link();await h.provider.handleTerminalLink(fresh);assert.equal(h.shown,1);
 for(const row of state.rows.values())if(row.generation===state.generation)assert(row.cells<=38 && row.units<=960);
});
test('terminal closure removes metadata; validity loss cannot be revived by resize',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();h.valid=false;
 h.links.resize(h.terminal,40);await h.provider.handleTerminalLink(link);assert.equal(h.shown,0);
 h.valid=true;h.links.resize(h.terminal,80);await tick();assert.equal(h.links.results.get(h.terminal).targets,undefined);
 h.closed.fire(h.terminal);assert.equal(h.links.results.size,0);
 assert.deepEqual(await h.provider.provideTerminalLinks({terminal:h.terminal,line:h.lines()[0]}),[]);
});
test('a prior document edit during attachment is observed before asynchronous reads',async t=>{
 const h=await harness(t);
 h.change.fire({document:{uri:{scheme:'file',fsPath:path.join(h.root,'src/a.mgn')}},contentChanges:[{text:'change'}]});
 await tick();assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).targets,undefined);
});

test('resize during document opening rejects the acquired old display link',async t=>{
 const h=await harness(t,{stderr:'mgn: src/a.mgn:1:2: type: '+'語'.repeat(100)+' [bytes 4,5)\n'});
 await h.ready();const link=await h.link();let resolve;
 h.holdOpen=new Promise(r=>{resolve=r;});
 const click=h.provider.handleTerminalLink(link);await until(()=>h.opened===1);
 h.links.resize(h.terminal,35);resolve();await click;
 assert.equal(h.shown,0);assert.equal(h.editor.selection,null);assert.match(h.warnings.at(-1),/latest Mognitio/);
});
test('source creation and input deletion retire links; unrelated generated output does not',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();
 h.diskCreate.fire({scheme:'file',fsPath:path.join(h.root,'output')});
 await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);
 h.diskCreate.fire({scheme:'file',fsPath:path.join(h.root,'src/new.mgn')});
 await h.provider.handleTerminalLink(link);assert.equal(h.shown,1);assert.match(h.warnings.at(-1),/source collection/);
 const second=await harness(t);await second.ready();const secondLink=await second.link();
 await fs.unlink(path.join(second.root,'src/a.mgn'));
 second.diskDelete.fire({scheme:'file',fsPath:path.join(second.root,'src/a.mgn')});
 await second.provider.handleTerminalLink(secondLink);assert.equal(second.shown,0);
});

test('initialization rejects a same-content source inode replaced after the launch snapshot',async t=>{
 const h=await harness(t,{beforeAttach:async({root})=>{
  const file=path.join(root,'src/a.mgn');await fs.rename(file,file+'.original');await fs.writeFile(file,'😀ab');
 }});
 await until(()=>h.output || h.links.results.get(h.terminal)?.reason);
 assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).targets,undefined);
});
test('initialization rejects a replacement root with identical input contents',async t=>{
 const h=await harness(t,{beforeAttach:async({root})=>{
  const old=root+'.original';await fs.rename(root,old);t.after(()=>fs.rm(old,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'src'),{recursive:true});
  await fs.writeFile(path.join(root,'mognitio.toml'),'[project]\n');await fs.writeFile(path.join(root,'src/a.mgn'),'😀ab');
 }});
 await until(()=>h.output || h.links.results.get(h.terminal)?.reason);
 assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).targets,undefined);
});
async function retargetWorkspace(h) {
 const other=path.join(h.root,'other');await fs.mkdir(path.join(other,'src'),{recursive:true});
 await fs.writeFile(path.join(other,'mognitio.toml'),'[project]\n');await fs.writeFile(path.join(other,'src/a.mgn'),'😀ab');
 await fs.unlink(h.workspaceRoot);await fs.symlink(other,h.workspaceRoot);
}
test('initialization rejects a workspace alias that no longer resolves to the launch root',async t=>{
 const h=await harness(t,{workspaceAlias:true,beforeAttach:retargetWorkspace});
 await until(()=>h.output || h.links.results.get(h.terminal)?.reason);
 assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).targets,undefined);
});
test('retargeted workspace aliases cannot reuse a document from another project',async t=>{
 for(const reuse of [true,false]){
  const h=await harness(t,{workspaceAlias:true});await h.ready();const link=await h.link();
  await retargetWorkspace(h);
  if(reuse)h.workspace.textDocuments.push({uri:{scheme:'file',fsPath:path.join(h.workspaceRoot,'src/a.mgn')},
   version:1,getText:range=>range?'a':'😀ab'});
  await h.provider.handleTerminalLink(link);
  assert.equal(h.opened,0);assert.equal(h.shown,0);assert.equal(h.editor.selection,null);
  assert.equal(h.links.results.get(h.terminal).workspaceRoot,undefined);
  await fs.unlink(h.workspaceRoot);await fs.symlink(h.root,h.workspaceRoot);
  await h.provider.handleTerminalLink(link);
  assert.equal(h.opened,0);assert.equal(h.shown,0);
 }
});
test('workspace alias retargeting during document opening prevents navigation',async t=>{
 const h=await harness(t,{workspaceAlias:true});await h.ready();const link=await h.link();let resolve;
 h.holdOpen=new Promise(r=>{resolve=r;});const click=h.provider.handleTerminalLink(link);
 await until(()=>h.opened===1);await retargetWorkspace(h);resolve();await click;
 assert.equal(h.shown,0);assert.equal(h.editor.selection,null);
});

test('initialization cannot adopt a same-content input replacement during its asynchronous reads',async t=>{
 const h=await harness(t,{beforeInputRead:async({file})=>{
  await fs.rename(file,file+'.original');await fs.writeFile(file,'😀ab');
 }});
 await until(()=>h.output || h.links.results.get(h.terminal)?.reason);
 assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).inputs,undefined);
});
test('launch manifest identity and complete input identity coverage are required',async t=>{
 for(const mode of ['replace-manifest','missing-stamp','extra-stamp']){
  const h=await harness(t,{beforeAttach:async({root,launch})=>{
   if(mode==='missing-stamp')launch.stamps.delete('src/a.mgn');
   else if(mode==='extra-stamp')launch.stamps.set('src/other.mgn','unused');
   else{
    const file=path.join(root,'mognitio.toml');await fs.rename(file,file+'.original');await fs.writeFile(file,'[project]\n');
   }
  }});
  await until(()=>h.output || h.links.results.get(h.terminal)?.reason);
  assert.equal(h.output,'');assert.equal(h.links.results.get(h.terminal).inputs,undefined);
 }
});
test('an unchanged workspace alias can reuse its matching open source document',async t=>{
 const h=await harness(t,{workspaceAlias:true});await h.ready();
 h.workspace.textDocuments.push({uri:{scheme:'file',fsPath:path.join(h.workspaceRoot,'src/a.mgn')},
  version:1,getText:range=>range?'a':'😀ab'});
 await h.provider.handleTerminalLink(await h.link());
 assert.equal(h.opened,0);assert.equal(h.shown,1);
 assert.deepEqual({...h.editor.selection.start},{line:0,character:2});
});

test('delete and create after the last input read prevent stale selection and report refusal',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let checks=0,changed=false;
 h.onStat=async file=>{
  if(file!==h.root || h.shown!==1 || ++checks!==2)return;
  h.onStat=undefined;const input=path.join(h.root,'src/a.mgn');
  await fs.rename(input,input+'.original');await fs.writeFile(input,'😀ab');changed=true;
  h.diskDelete.fire({scheme:'file',fsPath:input});h.diskCreate.fire({scheme:'file',fsPath:input});
 };
 await h.provider.handleTerminalLink(link);
 assert(changed);assert.equal(h.editor.selection,null);assert.equal(h.editor.revealed,undefined);
 assert.match(h.warnings.at(-1),/Run the command again/);
});
test('a replacement change event during the final check is drained before selection',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let checks=0,changed=false;
 h.onStat=async file=>{
  if(file!==h.root || h.shown!==1 || ++checks!==2)return;
  h.onStat=undefined;const input=path.join(h.root,'src/a.mgn');
  await fs.rename(input,input+'.original');await fs.writeFile(input,'😀ab');changed=true;
  h.diskChange.fire({scheme:'file',fsPath:input});
 };
 await h.provider.handleTerminalLink(link);
 assert(changed);assert.equal(h.editor.selection,null);assert.equal(h.editor.revealed,undefined);
 assert.match(h.warnings.at(-1),/Run the command again/);
});
test('relevant deletion is synchronous even while attachment initialization is pending',async t=>{
 let resume;const held=new Promise(resolve=>{resume=resolve;});let entered=false;
 const h=await harness(t,{beforeInputRead:async()=>{entered=true;await held;}});
 await until(()=>entered);
 h.diskDelete.fire({scheme:'file',fsPath:path.join(h.root,'src/a.mgn')});
 const state=h.links.results.get(h.terminal);
 assert(state.reason);assert.equal(state.root,undefined);resume();
 await tick();assert.equal(h.output,'');
});
test('deletion delivered by document validation prevents the show side effect',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let reads=0;
 h.onTextRead=range=>{
  if(h.shown || range || ++reads!==2)return;
  h.onTextRead=undefined;h.diskDelete.fire({scheme:'file',fsPath:path.join(h.root,'src/a.mgn')});
 };
 await h.provider.handleTerminalLink(link);
 assert.equal(h.shown,0);assert.equal(h.editor.selection,null);assert.match(h.warnings.at(-1),/Run the command again/);
});

test('replacement events while open or show is pending stop subsequent navigation',async t=>{
 for(const stage of ['open','show']){
  const h=await harness(t);await h.ready();const link=await h.link();let resume;
  const held=new Promise(resolve=>{resume=resolve;});
  if(stage==='open')h.holdOpen=held;else h.holdShow=held;
  const click=h.provider.handleTerminalLink(link);await until(()=>stage==='open'?h.opened===1:h.shown===1);
  const input=path.join(h.root,'src/a.mgn');
  await fs.rename(input,input+'.original');await fs.writeFile(input,'😀ab');
  h.diskDelete.fire({scheme:'file',fsPath:input});h.diskCreate.fire({scheme:'file',fsPath:input});
  resume();await click;
  if(stage==='open')assert.equal(h.shown,0);
  assert.equal(h.editor.selection,null);assert.equal(h.editor.revealed,undefined);
  assert.match(h.warnings.at(-1),/Run the command again/);
 }
});
test('change delivered during final document validation requires another fresh input check',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let reads=0,replaced=false;
 h.onTextRead=range=>{
  if(h.shown!==1 || range || ++reads!==2)return;
  h.onTextRead=undefined;const input=path.join(h.root,'src/a.mgn');
  fsSync.renameSync(input,input+'.original');fsSync.writeFileSync(input,'😀ab');replaced=true;
  h.diskChange.fire({scheme:'file',fsPath:input});
 };
 await h.provider.handleTerminalLink(link);
 assert(replaced);assert.equal(h.editor.selection,null);assert.equal(h.editor.revealed,undefined);
 assert.match(h.warnings.at(-1),/Run the command again/);
});
test('unchanged delayed saves arriving during final checks remain usable after draining',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let checks=0,notified=false;
 h.onStat=file=>{
  if(file!==h.root || h.shown!==1 || ++checks!==2)return;
  h.onStat=undefined;notified=true;h.diskChange.fire({scheme:'file',fsPath:path.join(h.root,'src/a.mgn')});
 };
 await h.provider.handleTerminalLink(link);
 assert(notified);assert(h.editor.selection);assert(h.editor.revealed);assert.deepEqual(h.warnings,[]);
 assert.equal(h.links.results.get(h.terminal).reason,undefined);
});
test('unrelated output notifications preserve result navigation',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link(),state=h.links.results.get(h.terminal);
 const revision=state.revision,pending=state.pending;
 for(const relative of ['output','src/generated.bin']){
  const uri={scheme:'file',fsPath:path.join(h.root,relative)};
  h.diskDelete.fire(uri);h.diskCreate.fire(uri);h.diskChange.fire(uri);
  if(relative==='output'){assert.equal(state.revision,revision);assert.equal(state.pending,pending);}
 }
 await h.provider.handleTerminalLink(link);
 assert(h.editor.selection);assert.deepEqual(h.warnings,[]);
});
test('deletion of input ancestors and workspace alias inputs retires synchronously',async t=>{
 for(const relative of ['src','src/a.mgn']){
  const h=await harness(t,{workspaceAlias:true});await h.ready();
  h.diskDelete.fire({scheme:'file',fsPath:path.join(h.workspaceRoot,relative)});
  const state=h.links.results.get(h.terminal);
  assert(state.reason);assert.equal(state.root,undefined);assert.equal(state.inputNames.size,0);
 }
});

test('a directory-only source notification during the last check requires a fresh source-set check',async t=>{
 const h=await harness(t);await h.ready();const link=await h.link();let checks=0,created=false;
 h.onStat=async file=>{
  if(file!==h.root || h.shown!==1 || ++checks!==2)return;
  h.onStat=undefined;const directory=path.join(h.root,'src/nested');
  await fs.mkdir(directory);await fs.writeFile(path.join(directory,'b.mgn'),'0');created=true;
  h.diskCreate.fire({scheme:'file',fsPath:directory});
 };
 await h.provider.handleTerminalLink(link);
 assert(created);assert.equal(h.editor.selection,null);assert.equal(h.editor.revealed,undefined);
 assert.match(h.warnings.at(-1),/Run the command again/);
});

async function replaceRoot(h,t) {
 const old=h.root+'.original';await fs.rename(h.root,old);t.after(()=>fs.rm(old,{recursive:true,force:true}));
 await fs.mkdir(path.join(h.root,'src'),{recursive:true});await fs.writeFile(path.join(h.root,'mognitio.toml'),'[project]\n');
 await fs.writeFile(path.join(h.root,'src/a.mgn'),'😀ab');
 return async()=>{await fs.rm(h.root,{recursive:true,force:true});await fs.rename(old,h.root);};
}
test('one click detecting root identity loss retires sibling terminals before restoration',async t=>{
 const h=await harness(t);await h.ready();const sibling=h.attachResult();await sibling.ready();
 const originalLink=await h.link(),siblingLink=await sibling.link(),restore=await replaceRoot(h,t);
 await h.provider.handleTerminalLink(originalLink);
 assert(h.links.results.get(sibling.terminal).reason);
 assert.deepEqual(h.losses,[{root:h.root,folder:h.workspaceRoot,key:h.launch.key}]);
 await restore();await h.provider.handleTerminalLink(siblingLink);
 assert.equal(h.shown,0);assert.equal(h.opened,0);
});
test('alias identity loss retires exactly its membership and preserves other projects and aliases',async t=>{
 const h=await harness(t,{workspaceAlias:true});await h.ready();const sibling=h.attachResult();await sibling.ready();
 const direct=h.attachResult({workspaceRoot:h.root});await direct.ready();
 const other=await harness(t);await other.ready();
 const distinct=h.attachResult({root:other.root,workspaceRoot:other.root,launch:other.launch,inputs:other.inputs});await distinct.ready();
 const link=await h.link();await retargetWorkspace(h);await h.provider.handleTerminalLink(link);
 assert(h.links.results.get(sibling.terminal).reason);
 assert.equal(h.links.results.get(direct.terminal).reason,undefined);
 assert.equal(h.links.results.get(distinct.terminal).reason,undefined);
 assert.deepEqual(h.losses,[{root:h.root,folder:h.workspaceRoot,key:h.launch.key}]);
 await h.provider.handleTerminalLink(await direct.link());await h.provider.handleTerminalLink(await distinct.link());
 assert.equal(h.shown,2);
});
test('initialization identity loss retires older results and notifies the host once',async t=>{
 const h=await harness(t);await h.ready();await replaceRoot(h,t);
 const pending=h.attachResult();await until(()=>h.links.results.get(pending.terminal).reason);
 assert(h.links.results.get(h.terminal).reason);
 assert.deepEqual(h.losses,[{root:h.root,folder:h.workspaceRoot,key:h.launch.key}]);
});
test('root deletion notifies the host only after siblings are synchronously retired',async t=>{
 let h,sibling,callback=false;
 h=await harness(t,{onMembershipLost:()=>{
  callback=true;assert(h.links.results.get(h.terminal).reason);assert(h.links.results.get(sibling.terminal).reason);
 }});
 await h.ready();sibling=h.attachResult();await sibling.ready();
 h.diskDelete.fire({scheme:'file',fsPath:h.root});
 assert(callback);assert.equal(h.losses.length,1);
 assert.equal(h.links.results.get(h.terminal).root,undefined);assert.equal(h.links.results.get(sibling.terminal).root,undefined);
});
test('ordinary input edits and deletion do not notify project history invalidation',async t=>{
 for(const mode of ['edit','delete','replace']){
  const h=await harness(t);await h.ready();const link=await h.link(),input=path.join(h.root,'src/a.mgn');
  if(mode==='edit')h.change.fire({document:{uri:{scheme:'file',fsPath:input}},contentChanges:[{text:'new'}]});
  else if(mode==='delete')h.diskDelete.fire({scheme:'file',fsPath:input});
  else{await fs.rename(input,input+'.original');await fs.writeFile(input,'😀ab');await h.provider.handleTerminalLink(link);}
  assert(h.links.results.get(h.terminal).reason);assert.deepEqual(h.losses,[]);
 }
});

test('root replacement discovered through an initialization input mismatch retires siblings',async t=>{
 const h=await harness(t);await h.ready();let replaced=false;
 h.beforeInputRead=async()=>{await replaceRoot(h,t);replaced=true;};
 const pending=h.attachResult();await until(()=>h.links.results.get(pending.terminal).reason);
 assert(replaced);assert(h.links.results.get(h.terminal).reason);
 assert.deepEqual(h.losses,[{root:h.root,folder:h.workspaceRoot,key:h.launch.key}]);
});
test('a root lost while opening one result invalidates other terminals and notifies once',async t=>{
 const h=await harness(t);await h.ready();const sibling=h.attachResult();await sibling.ready();
 const link=await h.link();let resume;h.holdOpen=new Promise(resolve=>{resume=resolve;});
 const click=h.provider.handleTerminalLink(link);await until(()=>h.opened===1);
 const old=h.root+'.original';await fs.rename(h.root,old);t.after(()=>fs.rm(old,{recursive:true,force:true}));
 resume();await click;
 assert(h.links.results.get(sibling.terminal).reason);assert.equal(h.shown,0);
 assert.deepEqual(h.losses,[{root:h.root,folder:h.workspaceRoot,key:h.launch.key}]);
});
test('a root event can expose membership loss while another terminal is initializing',async t=>{
 const h=await harness(t);await h.ready();let entered=false,resume;
 const held=new Promise(resolve=>{resume=resolve;});
 h.beforeInputRead=async()=>{entered=true;await held;};
 const pending=h.attachResult();await until(()=>entered);await replaceRoot(h,t);
 h.diskChange.fire({scheme:'file',fsPath:h.root});
 await until(()=>h.losses.length===1);
 assert(h.links.results.get(h.terminal).reason);assert(h.links.results.get(pending.terminal).reason);
 resume();await tick();assert.equal(pending.output,'');assert.equal(h.losses.length,1);
});
test('membership loss prevents a pending sibling open from reviving after root restoration',async t=>{
 const h=await harness(t);await h.ready();const sibling=h.attachResult();await sibling.ready();
 const firstLink=await h.link(),siblingLink=await sibling.link();let resume;
 h.holdOpen=new Promise(resolve=>{resume=resolve;});
 const pending=h.provider.handleTerminalLink(siblingLink);await until(()=>h.opened===1);
 const restore=await replaceRoot(h,t);await h.provider.handleTerminalLink(firstLink);
 await restore();resume();await pending;
 assert.equal(h.shown,0);assert.equal(h.editor.selection,null);assert.equal(h.losses.length,1);
});

for(const when of ['before display','during display','before selection','unchanged']){
 test('selected editor alias must still identify the launch input, '+when,async t=>{
  const h=await harness(t);await h.ready();
  const alias=path.join(h.root,'editor'),other=path.join(h.root,'other');
  await fs.mkdir(path.join(other,'src'),{recursive:true});
  await fs.writeFile(path.join(other,'src/a.mgn'),'😀ab');
  await fs.symlink(h.root,alias);
  let moved=false;
  const move=()=>{
   if(!moved){fsSync.unlinkSync(alias);fsSync.symlinkSync(other,alias);moved=true;}
  };
  const doc={uri:{scheme:'file',fsPath:path.join(alias,'src/a.mgn')},version:1,
   getText(range){
    if(range&&(when==='before display'||when==='before selection'&&h.shown))move();
    return range?'a':'😀ab';
   }};
  h.workspace.textDocuments.push(doc);
  let resume;
  if(when==='during display')h.holdShow=new Promise(resolve=>{resume=resolve;});
  const click=h.provider.handleTerminalLink(await h.link());
  if(resume){await until(()=>h.shown===1);move();resume();}
  await click;
  assert.equal(moved,when!=='unchanged');
  assert.equal(h.shown,when==='before display'?0:1);
  assert.equal(!!h.editor.selection,!moved);
  assert.equal(!!h.editor.revealed,!moved);
  if(moved)assert.match(h.warnings.at(-1),/Run the command again/);
 });
}

for(const aliasFirst of [true,false])test('navigate to an unchanged canonical editor, aliasFirst='+aliasFirst,async t=>{
 const h=await harness(t);
 await h.ready();
 const link=await h.link(),direct=path.join(h.root,'src','a.mgn'),alias=path.join(h.root,'shortcut.mgn');
 await fs.symlink(direct,alias);
 for(const file of aliasFirst?[alias,direct]:[direct,alias]){
  await h.workspace.openTextDocument({scheme:'file',fsPath:file});
 }
 await h.provider.handleTerminalLink(link);
 assert(h.editor.selection);
 assert.equal(h.editor.document.uri.fsPath,direct);
});

test('a direct link cannot mask a matching editor under a directory alias',async t=>{
 const h=await harness(t,{workspaceAlias:true});
 await h.ready();
 const direct=path.join(h.root,'src/a.mgn'),alias=path.join(h.root,'shortcut.mgn');
 await fs.symlink(direct,alias);
 await h.workspace.openTextDocument({scheme:'file',fsPath:alias});
 const existing=await h.workspace.openTextDocument({scheme:'file',fsPath:path.join(h.workspaceRoot,'src/a.mgn')});
 await h.provider.handleTerminalLink(await h.link());
 assert(h.editor.selection);
 assert.equal(h.editor.document,existing);
});
