const {test} = require('node:test');
const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const Module = require('node:module');
const fs = require('node:fs/promises');
const path = require('node:path');
const source = buildSync({entryPoints:['src/projectLinks.ts'],bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false}).outputFiles[0].text;
const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
async function until(condition){for(let i=0;i<300;i++){if(condition())return;await tick();}throw Error('Result timed out');}
function event(){const listeners=new Set();return {on:f=>{listeners.add(f);return {dispose(){listeners.delete(f);}};},fire:value=>{for(const f of listeners)f(value);},get size(){return listeners.size;}};}
async function harness(t,{cols=80,text='😀ab',stderr='mgn: src/a.mgn:1:2: type: invalid value [bytes 4,5)\n',workspaceAlias=false,beforeAttach,beforeInputRead}={}){
 const root=await fs.mkdtemp('/tmp/mognitio-project-links-');await fs.mkdir(path.join(root,'src'));
 await fs.writeFile(path.join(root,'src/a.mgn'),text);await fs.writeFile(path.join(root,'mognitio.toml'),'[project]\n');
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const workspaceRoot=workspaceAlias?path.join(root,'workspace'):root;
 if(workspaceAlias)await fs.symlink(root,workspaceRoot);
 const change=event(),folders=event(),closed=event(),diskChange=event(),diskCreate=event(),diskDelete=event();
 let provider,valid=true,opened=0,shown=0,warning=[],output='',watchDisposed=false,holdOpen;
 const uri=file=>({scheme:'file',fsPath:file,toString(){return 'file:'+file;}});
 class Position{constructor(line,character){this.line=line;this.character=character;}}
 class Range{constructor(a,b,c,d){if(typeof a==='number'){this.start=new Position(a,b);this.end=new Position(c,d);}else{this.start=a;this.end=b;}}}
 const workspace={isTrusted:true,textDocuments:[],onDidChangeTextDocument:change.on,onDidChangeWorkspaceFolders:folders.on,
  getWorkspaceFolder:()=>({uri:uri(workspaceRoot)}),
  createFileSystemWatcher:()=>({onDidChange:diskChange.on,onDidCreate:diskCreate.on,onDidDelete:diskDelete.on,dispose(){watchDisposed=true;}}),
  async openTextDocument(file){opened++;if(holdOpen)await holdOpen;const content=(await fs.readFile(file.fsPath,'utf8')).replace(/^\uFEFF/,'');
   const doc={uri:file,version:1,getText(range){if(!range)return content;const lines=content.split('\n');
    const offset=p=>lines.slice(0,p.line).reduce((a,l)=>a+l.length+1,0)+p.character;
    return content.slice(offset(range.start),offset(range.end));}};workspace.textDocuments.push(doc);return doc;}};
 const editor={selection:null,revealRange(range){this.revealed=range;}};
 const vscode={workspace,Uri:{file:uri},Range,Selection:Range,RelativePattern:class{},
  window:{registerTerminalLinkProvider(p){provider=p;return {dispose(){}};},onDidCloseTerminal:closed.on,
   async showTextDocument(){shown++;return editor;},showWarningMessage(message){warning.push(message);return Promise.resolve();}}};
 const instrumentedFs={...fs,async open(file,...args){
  if(beforeInputRead && file===path.join(root,'src/a.mgn')){
   const hook=beforeInputRead;beforeInputRead=undefined;await hook({root,file});
  }
  return fs.open(file,...args);
 }};
 const mod=new Module('project-links');mod.require=id=>id==='vscode'?vscode:id==='node:fs/promises'?instrumentedFs:require(id);
 mod._compile(source,'project-links.cjs');
 const links=new mod.exports.ProjectLinks(),terminal={name:'owned'},inputs=new Map([['mognitio.toml',Buffer.from('[project]\n')],['src/a.mgn',Buffer.from(text)]]);
 t.after(()=>links.dispose());
 const keyOf=st=>st.dev+':'+st.ino;
 const stamp=st=>[keyOf(st),st.size,st.ctimeNs,st.mtimeNs,st.mode,st.nlink].join(':');
 const launch={key:keyOf(await fs.stat(root,{bigint:true})),stamps:new Map()};
 for(const name of inputs.keys())launch.stamps.set(name,stamp(await fs.lstat(path.join(root,name),{bigint:true})));
 if(beforeAttach)await beforeAttach({root,workspaceRoot,launch});
 links.attach(terminal,root,stderr,inputs,s=>{output+=s;},cols,()=>valid,workspaceRoot,launch);
 return {links,terminal,root,workspaceRoot,workspace,provider,editor,change,folders,closed,diskChange,diskCreate,diskDelete,
  get output(){return output;},get warnings(){return warning;},get opened(){return opened;},get shown(){return shown;},
  get watchDisposed(){return watchDisposed;},set valid(v){valid=v;},set holdOpen(v){holdOpen=v;},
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
