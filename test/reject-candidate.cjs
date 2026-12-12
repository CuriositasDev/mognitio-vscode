const assert = require('node:assert/strict');
const fs = require('node:fs');
const vscode = require('vscode');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

exports.run = async () => {
  const uri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'src/sample.mgn');
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  const extension = vscode.extensions.getExtension('mognitio.mognitio');
  assert(extension);
  await extension.activate();
  assert.equal(doc.languageId, 'mognitio');
  const calls = () => fs.readFileSync(process.env.MOGNITIO_COMPAT_TRACE, 'utf8').trim().split('\n');
  const deadline = Date.now() + 10000;
  while (!calls().includes('--version') && Date.now() < deadline) await delay(40);
  await delay(800);
  assert(calls().includes('--version'));
  assert(calls().every(arg => arg === '--version'), 'Production must reject the candidate before stdio');
  assert(!await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', uri));
  assert(!vscode.languages.getDiagnostics(uri).some(d => d.source === 'Mognitio'));
  console.log('PASS installed VSIX rejected the real candidate before document synchronization');
};
