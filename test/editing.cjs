const vscode=require('vscode'),assert=require('node:assert/strict');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
exports.run=async document=>{
 const original=document.getText();await vscode.window.showTextDocument(document);
 async function replace(text){
  const edit=new vscode.WorkspaceEdit();edit.replace(document.uri,new vscode.Range(document.positionAt(0),document.positionAt(document.getText().length)),text);
  assert(await vscode.workspace.applyEdit(edit));
  const editor=await vscode.window.showTextDocument(document);editor.selection=new vscode.Selection(0,0,0,0);return editor;
 }
 try{
  for(const semantic of [true,false]){
   await vscode.workspace.getConfiguration('editor').update('semanticHighlighting.enabled',semantic,vscode.ConfigurationTarget.Global);
   await replace('let value: Int = 1;');await vscode.commands.executeCommand('editor.action.commentLine');
   const commented=document.getText();assert(/^\/\/\s*let value: Int = 1;$/.test(commented));
   // A synthetic future '#' comment rule must fail the bundled compatibility
   // check; this is a negative fixture, not a Mognitio language declaration.
   assert(!/^#\s*let value: Int = 1;$/.test(commented));
   await vscode.commands.executeCommand('editor.action.commentLine');assert.equal(document.getText(),'let value: Int = 1;');
   for(const [open,close] of [['(',')'],['[',']'],['{','}'],['"','"']]){
    await replace('');await vscode.commands.executeCommand('type',{text:open});
    assert.equal(document.getText(),open+close,'bundled pair '+open+' semantic='+semantic);
   }
  }
 }finally{
  await replace(original);await vscode.workspace.getConfiguration('editor').update('semanticHighlighting.enabled',true,vscode.ConfigurationTarget.Global);
  // Allow final document synchronization before callers alter session ownership.
  await delay(100);
 }
 console.log('PASS bundled editor operations: line comment/uncomment, brackets/quotes, semantic on/off, synthetic comment-rule mismatch detected');
};
