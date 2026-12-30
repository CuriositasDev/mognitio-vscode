// Run only with the isolated test profile created below. Drive the workbench
// controls through the same loopback renderer debugger as the editor tests.
const {downloadAndUnzipVSCode,resolveCliArgsFromVSCodeExecutablePath}=require('@vscode/test-electron');
const {spawnSync,spawn}=require('node:child_process');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), net=require('node:net');
const assert=require('node:assert/strict');
const wait=ms=>new Promise(r=>setTimeout(r,ms));

function locate(needle){
 for(const row of document.querySelectorAll('.xterm-rows > div')){
  if(!row.offsetWidth || !row.textContent.includes(needle) || !/^M[0-9a-f]+\./.test(row.textContent))continue;
  const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
  let index=row.textContent.indexOf(needle)+Math.floor(needle.length/2), node;
  while((node=walker.nextNode())){
   if(index>=node.length){index-=node.length;continue;}
   const range=document.createRange();
   range.setStart(node,index);range.setEnd(node,index+1);
   const rect=range.getBoundingClientRect();
   return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
  }
 }
}

async function drive(port,work,done) {
 let socket, serial=0;
 const pending=new Map();
 const deadline=Date.now()+100000;
 while(!socket && Date.now()<deadline && !done.finished) {
  try {
   const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
   const page=pages.find(p=>p.type==='page'&&p.url.includes('workbench'));
   if(page) socket=new WebSocket(page.webSocketDebuggerUrl);
  } catch {}
  await wait(120);
 }
 if(!socket)throw new Error('Renderer unavailable');
 if(socket.readyState!==1)await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j;});
 socket.onmessage=e=>{const msg=JSON.parse(e.data),cb=pending.get(msg.id);if(cb){pending.delete(msg.id);cb(msg.result);}};
 socket.onclose=()=>{for(const cb of pending.values())cb(undefined);};
 const call=(method,params)=>new Promise(resolve=>{
  if(socket.readyState!==1)return resolve();
  const id=++serial; pending.set(id,resolve); socket.send(JSON.stringify({id,method,params}));
 });
 const evaluate=async expression=>(await call('Runtime.evaluate',{expression,returnByValue:true}))?.result?.value;
 const key=async (key,code,windowsVirtualKeyCode,modifiers=0)=>{
  for(const type of ['keyDown','keyUp'])await call('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode,modifiers});
 };
 const enter=()=>key('Enter','Enter',13);
 const down=()=>key('ArrowDown','ArrowDown',40);
 let previous='',arg=0,builds=0;
 try {
  while(!done.finished && Date.now()<deadline && socket.readyState===1) {
   const request = path.join(work,'click');
   if(fs.existsSync(request)){
    const needle=fs.readFileSync(request,'utf8');
    const point=await evaluate("("+locate.toString()+")("+JSON.stringify(needle)+")");
    if(point) {
     console.log('Clicking',needle,point);
     for(const type of ['mouseMoved','mousePressed','mouseReleased']){
      await call('Input.dispatchMouseEvent',{type,...point,button:type==='mouseMoved'?'none':'left',buttons:type==='mousePressed'?1:0,
        clickCount:type==='mouseMoved'?0:1,modifiers:2});
      await wait(type==='mouseMoved'?450:50);
     }
     fs.unlinkSync(request);
    }
   }
   const state=await evaluate("(()=>{const q=document.querySelector('.quick-input-widget'),m=document.querySelector('.monaco-dialog-box');return {modal:m?.innerText,quick:q?.offsetHeight?q.innerText:''}})()");
   if(!state){await wait(75);continue;}
   const text=(state.modal||state.quick||'').trim();
   if(text && text!==previous) {
    console.log('Workbench',text.slice(0,110).replaceAll('\n',' '));
    if(state.modal) {
     if(!/Confirm (Test|Run|Build) Project|Save the selected project inputs|Project inputs changed/.test(text))
       throw new Error('Unexpected confirmation '+text);
     if(process.env.MOGNITIO_TEST_NO_LSP==='1' && text.includes('Confirm '))assert.match(text,/Language server · not connected/);
     if(text.includes('Confirm Run Project')) assert(text.includes('Arguments (3) ["a b","日本語",""]'),text);
     if(text.includes('Confirm Build Project') && builds++>0) {
       assert.match(text,/Replace previous build/);
       assert.match(text,/another path to keep both/);
     }
     if(text.includes('Project inputs changed')){
       assert.match(text,/Modified: src\/demo\.mgn/);
       await key('Escape','Escape',27);
     }else await enter();
    } else if(text.includes('Select one project folder') || /Mognitio · (Test|Run|Build) Project/.test(text)) {await wait(250);await enter();}
    else if(text.includes('Run Project ·')) {
     if(arg<3) {await down(); if(arg===2) {await down();arg++;}}
     await enter();
    } else if(/Argument [12]/.test(text)) {
     await call('Input.insertText',{text:['a b','日本語'][arg++]});await enter();
    } else if(text.includes('Output executable')) {
     await call('Input.insertText',{text:'output app'});await enter();
    }
    await wait(150);
   }
   previous=text;
   await wait(75);
  }
 } finally {socket.close();}
}

(async()=>{
 const untrusted=process.env.MOGNITIO_TEST_UNTRUSTED==='1';
 const vsix=process.env.MOGNITIO_TEST_VSIX, cli=process.env.MOGNITIO_TEST_CLI;
 assert(vsix && cli && path.isAbsolute(cli),'Set MOGNITIO_TEST_VSIX and an absolute MOGNITIO_TEST_CLI.');
 const executable=await downloadAndUnzipVSCode('1.91.0');
 const work=fs.mkdtempSync(path.join(os.tmpdir(),'mognitio-projects-'));
 const project=path.join(work,'demo'),user=path.join(work,'profile'),extensions=path.join(work,'extensions'),harness=path.join(extensions,'test.project-tests-0.0.1');
 fs.mkdirSync(path.join(user,'User'),{recursive:true});fs.mkdirSync(harness,{recursive:true});
 fs.mkdirSync(path.join(project,'src'),{recursive:true});
 fs.writeFileSync(path.join(project,'mognitio.toml'),'[project]\nname = "demo"\nroot_namespace = "App"\n');
 fs.writeFileSync(path.join(project,'src/demo.mgn'),'namespace App;\n');
 fs.writeFileSync(path.join(user,'User/settings.json'),JSON.stringify({
  'window.dialogStyle':'custom','workbench.startupEditor':'none','security.workspace.trust.enabled':untrusted,
  'security.workspace.trust.startupPrompt':'never',
  'mognitio.cliPath':cli,'mognitio.serverPath':process.env.MOGNITIO_TEST_NO_LSP==='1' ? path.join(work,'missing-lsp') : process.env.MOGNITIO_TEST_SERVER || '/usr/bin/mognitio-lsp',
  'terminal.integrated.gpuAcceleration':'off','terminal.integrated.fontSize':12,'telemetry.telemetryLevel':'off'
 }));
 fs.writeFileSync(path.join(harness,'package.json'),JSON.stringify({name:'project-tests',publisher:'test',version:'0.0.1',engines:{vscode:'^1.91.0'},main:'index.cjs',capabilities:{untrustedWorkspaces:{supported:true}},activationEvents:['onStartupFinished']}));
 fs.copyFileSync('test/project-editor.cjs',path.join(harness,'checks.cjs'));
 fs.writeFileSync(path.join(harness,'index.cjs'),`exports.activate=async()=>{
   try {await require('./checks.cjs').run();require('fs').writeFileSync(process.env.MOGNITIO_TEST_REPORT,'PASS');}
   catch(e){require('fs').writeFileSync(process.env.MOGNITIO_TEST_REPORT,String(e.stack));}
   finally {await require('vscode').commands.executeCommand('workbench.action.quit');}
 };`);
 const [bin,...flags]=resolveCliArgsFromVSCodeExecutablePath(executable);
 const profile=['--no-sandbox','--user-data-dir='+user,'--extensions-dir='+extensions];
 assert.equal(spawnSync(bin,[...flags,...profile,'--install-extension',path.resolve(vsix),'--force'],{stdio:'inherit'}).status,0);
 const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
 const done={finished:false};
 const driver=drive(port,work,done);
 try {
  const report=path.join(work,'report');
  const app=spawn(executable,[project,...profile,'--skip-welcome','--skip-release-notes','--disable-gpu','--remote-debugging-port='+port],
    {env:{...process.env,MOGNITIO_TEST_REPORT:report},stdio:'inherit'});
  const watchdog=setTimeout(()=>app.kill('SIGTERM'),105000);
  try {
    await Promise.all([driver,new Promise(r=>app.once('exit',()=>{done.finished=true;r();}))]);
    assert.equal(fs.readFileSync(report,'utf8'),'PASS');
    if(untrusted) console.log('PASS Restricted Mode snippets and project command refusal');
    else console.log('PASS installed project commands, snippets, saves, literal arguments, replacement and compiler navigation');
  } finally {clearTimeout(watchdog);if(app.exitCode===null)app.kill('SIGTERM');}
  fs.rmSync(work,{recursive:true,force:true,maxRetries:4});
 } catch(error) {console.error('Retained fixture',work);throw error;}
})().catch(error=>{console.error(error);process.exit(1);});
