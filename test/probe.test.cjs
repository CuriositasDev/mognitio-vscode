const {test}=require('node:test'),assert=require('node:assert/strict');
const {buildSync}=require('esbuild'),Module=require('node:module');
const source=buildSync({entryPoints:['src/session.ts'],bundle:true,platform:'node',format:'cjs',external:['vscode','vscode-languageclient/node'],write:false}).outputFiles[0].text;
function fixture(probe){
 let clients=0;
 class LanguageClient{constructor(){clients++;}}
 const execFile=()=>{};execFile[require('node:util').promisify.custom]=async()=>{
  if(probe instanceof Error)throw probe;return probe;
 };
 const vscode={workspace:{getConfiguration:()=>({get:()=>process.execPath})}};
 const mod=new Module('session-probe');mod.require=name=>name==='vscode'?vscode:name==='vscode-languageclient/node'?{LanguageClient}:name==='node:child_process'?{execFile}:require(name);
 mod._compile(source,'session-probe.cjs');
 return {session:new mod.exports.Session('probe',undefined,[],{info(){}},undefined),clients:()=>clients};
}
for(const probe of [
 {stdout:'mognitio-lsp 1.9.0\n\n',stderr:''},{stdout:'mognitio-lsp 1.9.0\r\n',stderr:''},
 {stdout:'mognitio-lsp 01.9.0\n',stderr:''},{stdout:'mognitio-lsp 1.09.0\n',stderr:''},
 {stdout:'mognitio-lsp 1.9.00\n',stderr:''},{stdout:'mognitio-lsp 1.9.0\n',stderr:'unexpected stderr'},
 {stdout:'mognitio-lsp 2.0.0-beta\n',stderr:''},{stdout:'mognitio-lsp 1.9.0+build\n',stderr:''},
 {stdout:'mognitio-lsp 1.9.0',stderr:''},Error('nonzero exit')
])test('failed probe never constructs a stdio client: '+JSON.stringify(probe),async()=>{
 const f=fixture(probe);await assert.rejects(f.session.start());assert.equal(f.clients(),0);
});
