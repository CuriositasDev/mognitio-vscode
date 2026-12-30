const v=require('vscode'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const command=(...a)=>v.commands.executeCommand(...a);
const source=expected=>[
 'namespace App;',
 'type Point = product { x: Int; y: Int; };',
 'type State = sum { Empty; Ready(Int); };',
 'let two: Function(): Int = function(): Int { 2 };',
 'let keep: Function(String): String = function(text: String): String { text };',
 'let add: Function(Int, Int): Int = function(a: Int, b: Int): Int { a + b };',
 '@test',
 'let addition: Function(): Unit = function(): Unit { assert add(two(), 3) == '+expected+'; };',
 'let main: Function(List<String>): Int = function(args: List<String>): Int { add(args->length(), two()) };',''
].join('\n');

exports.run=async()=>{
 const untrusted=process.env.MOGNITIO_TEST_UNTRUSTED==='1';
 assert.equal(v.workspace.isTrusted,!untrusted);
 const root=v.workspace.workspaceFolders[0].uri.fsPath;
 const uri=v.Uri.file(path.join(root,'src/demo.mgn'));
 const document=await v.workspace.openTextDocument(uri);
 const editor=await v.window.showTextDocument(document);
 const replace=async text=>{
  assert(await editor.edit(e=>e.replace(new v.Range(document.positionAt(0),document.positionAt(document.getText().length)),text)));
  assert(document.isDirty);
 };
 const invoke=async (op,expect)=>{
  let timer;
  try {
   await Promise.race([command('mognitio.'+op+'Project'),new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('Timeout waiting for '+op)),25000);
   })]);
  }finally{clearTimeout(timer);}
  await wait(500);
  assert(!document.isDirty);
  assert.equal(fs.readFileSync(uri.fsPath,'utf8'),document.getText());
  await command('workbench.action.terminal.focus');
  await command('workbench.action.terminal.selectAll');
  await command('workbench.action.terminal.copySelection');
  await command('workbench.action.terminal.clearSelection');
  const output=await v.env.clipboard.readText();
  console.log('Terminal',op,output.slice(-650));
  if(expect==='cancelled'){
   assert.match(output,/cancelled/);
   assert.match(output,/Saved: src\/demo\.mgn/);
   assert.match(output,/Unsaved: none/);
   assert.doesNotMatch(output,/failed|Error:|Exit code/);
  }else assert.match(output,new RegExp('Exit code '+expect+'\\b'));
  return output;
 };
 const snippets=[
  ['Product',source(5).split('\n')[1]],['Sum',source(5).split('\n')[2]],
  ['Function (0)',source(5).split('\n')[3]],['Function (1)',source(5).split('\n')[4]],
  ['Function (2)',source(5).split('\n')[5]],
  ['Main','let main: Function(List<String>): Int = function(args: List<String>): Int { 0 };'],
  ['Test','@test let addition: Function(): Unit = function(): Unit { assert true; };']
 ];
 for(const [name,expected] of snippets){
  await replace('');
  editor.selection=new v.Selection(0,0,0,0);
  await command('editor.action.insertSnippet',{langId:'mognitio',name:'Mognitio '+name});
  assert.equal(document.getText().replace(/\s+/g,' '),expected,name);
  if(name==='Function (2)'){
   for(const value of ['matches','Int','String','Bool','a','b','a == b->length()']){
    await command('type',{text:value});
    await command('jumpToNextSnippetPlaceholder');
   }
   assert.equal(document.getText(),'let matches: Function(Int, String): Bool = function(a: Int, b: String): Bool { a == b->length() };');
  }
  await command('leaveSnippet');
 }
 assert.equal(fs.readFileSync(uri.fsPath,'utf8'),'namespace App;\n');
 if(untrusted){
  const terminals=v.window.terminals.length;
  const extension=v.extensions.getExtension('mognitio.mognitio');
  assert(extension);
  for(const op of ['test','run','build']){
   await command('mognitio.'+op+'Project',root,['untrusted'],true);
   assert(extension.isActive && document.isDirty);
  }
  assert.equal(v.window.terminals.length,terminals);
  assert.equal(fs.readFileSync(uri.fsPath,'utf8'),'namespace App;\n');
  await command('workbench.action.files.revert');
  return;
 }
 // A save participant changes the approved revision before it reaches disk.
 await replace(source(5));
 const format=v.workspace.onWillSaveTextDocument(event=>{
  if(event.document===document)event.waitUntil(Promise.resolve([v.TextEdit.insert(new v.Position(0,0),'\n')]));
 });
 try{await invoke('test','cancelled');}finally{format.dispose();}
 assert.equal(document.getText(),'\n'+source(5));
 await replace(source(4));
 assert.match(await invoke('test',5),/total=1 passed=0 failed=1/);
 await replace(source(5));
 assert.match(await invoke('test',0),/total=1 passed=1 failed=0/);
 assert.doesNotMatch(await invoke('run',5),/\[(stdout|stderr)\]/);
 assert.match(await invoke('build',0),/Built .*output app/);
 const original=fs.statSync(path.join(root,'output app')).ino;
 assert.match(await invoke('build',0),/Built .*output app/);
 assert.notEqual(fs.statSync(path.join(root,'output app')).ino,original);
 const result=spawnSync(path.join(root,'output app'),['a b','日本語',''],{cwd:root});
 assert.equal(result.status,5);assert.equal(result.stdout.length+result.stderr.length,0);
 const fault=source(5).replace('a + b','a + true');
 await replace(fault);
 for(const op of ['test','run','build']){
  assert.match(await invoke(op,1),/Mognitio compiler locations/);
  for(const text of ['demo.mgn','operator']){
   editor.selection=new v.Selection(0,0,0,0);
   const request=path.join(path.dirname(process.env.MOGNITIO_TEST_REPORT),'click');
   fs.writeFileSync(request,text);
   for(let i=0;i<70 && (fs.existsSync(request)||editor.selection.isEmpty);i++)await wait(100);
   assert.equal(v.window.activeTextEditor?.document.uri.fsPath,uri.fsPath);
   assert.equal(document.offsetAt(editor.selection.start),fault.indexOf('a + true'),op+' / '+text+' at '+document.offsetAt(editor.selection.start));
   assert.equal(document.getText(editor.selection),'a');
   await wait(180);
  }
 }
 assert.equal(spawnSync(path.join(root,'output app'),['a b','日本語',''],{cwd:root}).status,5);
 console.log('PASS installed project commands, saves, literal arguments, build and diagnostic locations');
};
