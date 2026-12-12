const {runTests,downloadAndUnzipVSCode,resolveCliArgsFromVSCodeExecutablePath}=require('@vscode/test-electron');
const {spawnSync}=require('node:child_process'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
(async()=>{
 if(!process.env.MOGNITIO_TEST_VSIX)throw Error('Compatibility acceptance requires an installed VSIX');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mognitio-compatibility-'));
 const root=path.join(directory,'project'),user=path.join(directory,'user'),extensions=path.join(directory,'extensions');
 fs.mkdirSync(path.join(root,'src'),{recursive:true});fs.mkdirSync(path.join(user,'User'),{recursive:true});
 fs.writeFileSync(path.join(root,'mognitio.toml'),'[project]\nname = "compatibility"\nroot_namespace = "Example"\n');
 fs.writeFileSync(path.join(root,'src/sample.mgn'),'namespace Example;\nlet value: Int = 1;\n');
 const config=path.join(directory,'server.json'),trace=path.join(directory,'trace.jsonl');
 fs.writeFileSync(config,'{}');fs.writeFileSync(trace,'');
 const probe=process.env.MOGNITIO_TEST_REJECT_CANDIDATE;
 const server=path.join(directory,'server');
 if(probe){
  fs.writeFileSync(server,[
   '#!/bin/sh',
   'echo "$@" >> "$MOGNITIO_COMPAT_TRACE"',
   'exec "$MOGNITIO_TEST_REJECT_CANDIDATE" "$@"',
   ''
  ].join('\n'));
 }else fs.copyFileSync(path.resolve('test/compatibility-server.py'),server);
 fs.chmodSync(server,0o755);
 fs.writeFileSync(path.join(user,'User/settings.json'),JSON.stringify({'mognitio.serverPath':server,
  'editor.semanticHighlighting.enabled':true,'security.workspace.trust.enabled':false,'workbench.startupEditor':'none'}));
 const executable=await downloadAndUnzipVSCode(process.env.MOGNITIO_TEST_VSCODE||'1.91.0');
 const [cli,...args]=resolveCliArgsFromVSCodeExecutablePath(executable);
 const installed=spawnSync(cli,[...args,'--no-sandbox','--user-data-dir='+user,'--extensions-dir='+extensions,
  '--install-extension',path.resolve(process.env.MOGNITIO_TEST_VSIX),'--force'],{stdio:'inherit'});
 if(installed.status!==0)throw Error('VSIX installation failed');
 const harness=path.join(directory,'harness');fs.mkdirSync(harness);
 fs.writeFileSync(path.join(harness,'package.json'),JSON.stringify({name:'mognitio-compatibility-harness',version:'0.0.0',publisher:'test',engines:{vscode:'^1.91.0'},main:'index.cjs'}));
 fs.writeFileSync(path.join(harness,'index.cjs'),'exports.activate=()=>{};');
 const workspace=path.join(directory,'fixture.code-workspace');fs.writeFileSync(workspace,JSON.stringify({folders:[{path:root}]}));
 let passed=false;
 try{
  await runTests({vscodeExecutablePath:executable,extensionDevelopmentPath:harness,
   extensionTestsPath:path.resolve(probe?'test/reject-candidate.cjs':'test/compatibility.cjs'),launchArgs:[workspace,'--user-data-dir='+user,
    '--extensions-dir='+extensions,'--skip-welcome','--skip-release-notes','--disable-gpu','--no-sandbox'],
   extensionTestsEnv:{MOGNITIO_TEST_REJECT_CANDIDATE:probe||'',MOGNITIO_COMPAT_CONFIG:config,MOGNITIO_COMPAT_TRACE:trace}});
  passed=true;
 }finally{
  if(passed)fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  else console.log('Retained compatibility fixture',directory);
 }
})().catch(error=>{console.error(error);process.exit(1);});
