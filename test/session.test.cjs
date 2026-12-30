const {test} = require('node:test');
const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL, fileURLToPath} = require('node:url');

const source = process.env.MOGNITIO_TEST_SESSION || 'src/session.ts';
const code = buildSync({entryPoints:[source], bundle:true, platform:'node', format:'cjs',
  external:['vscode','vscode-languageclient/node'], write:false}).outputFiles[0].text;
const deferred = () => {
  let resolve;
  const promise = new Promise(r => {resolve = r;});
  return {promise, resolve};
};
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
};
const uri = value => {
  const parsed = new URL(value);
  return {scheme:parsed.protocol.slice(0,-1), authority:parsed.host,
    fsPath:fileURLToPath(parsed), toString:() => parsed.href};
};

async function fixture(t,manifestFor,onOpen) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mognitio-session-'));
  const manifest = path.join(directory, 'mognitio.toml');
  await fs.promises.writeFile(manifest, 'invalid A');
  const manifestUri = uri(pathToFileURL(manifest).href);
  const document = {uri:manifestUri, isDirty:false, version:1};
  const shown = [], notifications = new Map();
  let closeNumber = 0;
  const holds = new Map();
  const mockFs = {...fs, promises:{...fs.promises, open:async (...args) => {
    const file = await fs.promises.open(...args);
    if (onOpen) await onOpen(manifest,file);
    const close = file.close.bind(file);
    file.close = async () => {
      await close();
      const number = ++closeNumber;
      const hold = holds.get(number);
      if (hold) {hold.held.resolve(); await hold.release.promise;}
    };
    return file;
  }}};
  const disposable = {dispose() {}};
  const vscode = {
    Uri:{parse:uri, joinPath:(root, name) => uri(pathToFileURL(path.join(root.fsPath,name)).href)},
    workspace:{
      textDocuments:[document],
      getConfiguration:() => ({get:() => process.execPath}),
      createFileSystemWatcher:() => ({
        ...disposable, onDidCreate:() => disposable, onDidChange:() => disposable, onDidDelete:() => disposable
      })
    },
    RelativePattern:class {},
    window:{showWarningMessage:async () => {}}
  };
  class LanguageClient {
    state = 1;
    diagnostics = {set:(_uri, diagnostics) => shown.push(diagnostics), clear() {}};
    protocol2CodeConverter = {asDiagnostics:async values => values};
    initializeResult = {serverInfo:{version:'0.15.0'}, capabilities:{
      positionEncoding:'utf-16', textDocumentSync:{openClose:true, change:1},
      semanticTokensProvider:{full:true, legend:{tokenTypes:[], tokenModifiers:[]}}
    }};
    onNotification(type, callback) {notifications.set(type,callback); return disposable;}
    onRequest() {return disposable;}
    async start() {}
    async stop() {}
    async dispose() {}
    getFeature() {return {getProvider:() => undefined};}
  }
  const clientModule = {LanguageClient, State:{Running:1}, ErrorAction:{Shutdown:1},
    CloseAction:{DoNotRestart:1}, SemanticTokensRegistrationType:{method:'semantic'},
    SemanticTokensRefreshRequest:{type:'refresh'}, PublishDiagnosticsNotification:{type:'diagnostics'}};
  const mod = new Module('session-fixture');
  mod.require = name => {
    if (name === 'vscode') return vscode;
    if (name === 'vscode-languageclient/node') return clientModule;
    if (name === 'node:fs') return mockFs;
    if (name === 'node:child_process') {
      const execFile = () => {};
      execFile[require('node:util').promisify.custom] = async () => ({stdout:'mognitio-lsp 0.15.0\n',stderr:''});
      return {execFile};
    }
    return require(name);
  };
  mod._compile(code, 'session-fixture.cjs');
  const session = new mod.exports.Session('fixture',
    {uri:uri(pathToFileURL(directory).href),name:'fixture'}, [], {info() {},error:message => {throw new Error(message);}},
    undefined,manifestFor);
  // Observe completion without making the production notification callback blocking.
  let pending;
  if (session.publishManifest) {
    const publish = session.publishManifest.bind(session);
    session.publishManifest = (...args) => (pending = publish(...args));
  }
  await session.start();
  t.after(async () => {holds.forEach(hold => hold.release.resolve()); await session.stop(); await fs.promises.rm(directory,{recursive:true,force:true});});
  return {
    session, document, shown, manifestUri,
    save:content => fs.promises.writeFile(manifest, content),
    remove:() => fs.promises.unlink(manifest),
    linkManifest:() => fs.promises.link(manifest,path.join(directory,'outside-inputs.toml')),
    publish:diagnostics => {
      notifications.get('diagnostics')({uri:manifestUri.toString(), diagnostics});
      return pending ?? settle();
    },
    holdClose:offset => {
      const hold = {held:deferred(), release:deferred()};
      holds.set(closeNumber + offset, hold);
      return {held:hold.held.promise, release:async () => {hold.release.resolve(); await settle();}};
    },
    async untilShown(predicate) {
      const deadline = Date.now() + 2000;
      while (!predicate(shown.at(-1))) {
        if (Date.now() > deadline) throw new Error('diagnostic application timed out');
        await new Promise(resolve => setTimeout(resolve,5));
      }
    }
  };
}

test('save completed during the second hash close cannot revive an earlier raw diagnostic', async t => {
  const f = await fixture(t), barrier = f.holdClose(2);
  f.publish([{message:'old manifest error'}]);
  await barrier.held; // Both hashes read A; only final close completion is delayed.
  await f.save('valid B');
  await f.session.restoreManifest(f.manifestUri);
  assert.deepEqual(f.shown.at(-1), []);
  const afterSave = f.shown.length;
  await barrier.release();
  assert(f.shown.slice(afterSave).every(values => values.length === 0));
  const beforeFresh = f.shown.length;
  f.publish([]);
  await f.untilShown(values => f.shown.length > beforeFresh && values.length === 0);
  await settle();
});

test('a later disk observation cannot be superseded by an earlier raw conversion', async t => {
  const f = await fixture(t), barrier = f.holdClose(2);
  f.publish([{message:'old manifest error'}]);
  await barrier.held;
  await f.save('external B');
  await f.session.restoreManifest(f.manifestUri);
  f.publish([{message:'new manifest error'}]);
  await f.untilShown(values => values?.[0]?.message === 'new manifest error');
  await barrier.release();
  assert.equal(f.shown.at(-1)[0].message, 'new manifest error');
});

test('a newer raw receipt supersedes an older restore without losing unchanged-disk discard', async t => {
  const f = await fixture(t);
  f.publish([{message:'current error'}]);
  await f.untilShown(values => values?.[0]?.message === 'current error');
  const barrier = f.holdClose(1);
  const restoring = f.session.restoreManifest(f.manifestUri);
  await barrier.held;
  f.publish([{message:'newest error'}]);
  await f.untilShown(values => values?.[0]?.message === 'newest error');
  await barrier.release(); await restoring;
  assert.equal(f.shown.at(-1)[0].message, 'newest error');
  f.document.isDirty = true;
  await f.session.restoreManifest(f.manifestUri);
  assert.deepEqual(f.shown.at(-1), []);
  f.document.isDirty = false;
  await f.session.restoreManifest(f.manifestUri);
  assert.equal(f.shown.at(-1)[0].message, 'newest error');
});

test('disk-unchanged editing retains an in-flight raw diagnostic for discard', async t => {
  const f = await fixture(t), barrier = f.holdClose(2);
  const publishing = f.publish([{message:'valid disk A error'}]);
  await barrier.held;
  f.document.isDirty = true;
  await f.session.restoreManifest(f.manifestUri);
  await barrier.release(); await publishing;
  assert.deepEqual(f.shown.at(-1), []);
  f.document.isDirty = false;
  await f.session.restoreManifest(f.manifestUri);
  assert.equal(f.shown.at(-1)?.[0]?.message, 'valid disk A error');
});

for (const close of [1, 2]) {
  for (const change of ['edit', 'save', 'unreadable', 'changed-back']) {
    test('raw close ' + close + ': ' + change + ' preserves only the confirmed disk generation', {timeout:3000}, async t => {
      const f = await fixture(t), barrier = f.holdClose(close);
      const publishing = f.publish([{message:'disk A error'}]);
      await barrier.held;
      f.document.isDirty = true;
      if (change === 'save' || change === 'changed-back') await f.save('disk B');
      if (change === 'unreadable') await f.remove();
      await f.session.restoreManifest(f.manifestUri);
      if (change === 'changed-back') {
        await f.save('invalid A');
        await f.session.restoreManifest(f.manifestUri);
      }
      await barrier.release(); await publishing;
      assert.deepEqual(f.shown.at(-1), []);
      assert.equal(f.session.cache.has(f.manifestUri.toString()), change === 'edit');
      f.document.isDirty = false;
      await f.session.restoreManifest(f.manifestUri);
      if (change === 'edit') assert.equal(f.shown.at(-1)[0].message, 'disk A error');
      else assert.deepEqual(f.shown.at(-1), []);
    });
  }
}

for (const changed of [false, true]) {
  test('conversion waits for a pending disk observation: changed=' + changed, {timeout:3000}, async t => {
    const f = await fixture(t), raw = f.holdClose(2);
    let completed = false;
    const publishing = f.publish([{message:'disk A error'}]).then(() => {completed = true;});
    await raw.held;
    f.document.isDirty = true;
    if (changed) await f.save('disk B');
    const disk = f.holdClose(1);
    const restoring = f.session.restoreManifest(f.manifestUri);
    await disk.held;
    await raw.release();
    assert.equal(completed, false);
    assert.equal(f.session.cache.has(f.manifestUri.toString()), false);
    await disk.release(); await restoring; await publishing;
    assert.equal(f.session.cache.has(f.manifestUri.toString()), !changed);
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1), changed ? [] : [{message:'disk A error'}]);
  });
}

test('newer empty raw diagnostics defeat an older conversion on unchanged disk', {timeout:3000}, async t => {
  const f = await fixture(t), barrier = f.holdClose(2);
  const older = f.publish([{message:'older error'}]);
  await barrier.held;
  await f.publish([]);
  await barrier.release(); await older;
  assert.deepEqual(f.shown.at(-1), []);
  assert.deepEqual(f.session.cache.get(f.manifestUri.toString()), []);
});

test('session stop defeats an in-flight manifest conversion', {timeout:3000}, async t => {
  const f = await fixture(t), barrier = f.holdClose(2);
  const publishing = f.publish([{message:'old session error'}]);
  await barrier.held;
  await f.session.stop();
  const count = f.shown.length;
  await barrier.release(); await publishing;
  assert.equal(f.shown.length, count);
  assert.equal(f.session.cache.size, 0);
});

for (const heldSave of [false, true]) {
  test('new disk baseline catches up from cached A: pending save=' + heldSave, {timeout:3000}, async t => {
    const f = await fixture(t);
    await f.publish([{message:'A error'}]);
    assert.equal(f.shown.at(-1)[0].message, 'A error');
    await f.save('disk B');
    const saveClose = heldSave ? f.holdClose(1) : undefined;
    const saving = f.session.restoreManifest(f.manifestUri);
    if (saveClose) await saveClose.held;
    else await saving;
    const rawClose = f.holdClose(1);
    const publishing = f.publish([{message:'B error'}]);
    await rawClose.held;
    f.document.isDirty = true;
    await f.session.restoreManifest(f.manifestUri);
    if (saveClose) await saveClose.release();
    await saving;
    await rawClose.release(); await publishing;
    assert.deepEqual(f.shown.at(-1), []);
    assert.equal(f.session.cache.get(f.manifestUri.toString())?.[0]?.message, 'B error');
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.equal(f.shown.at(-1)[0].message, 'B error');
  });
}

for (const history of [['disk B','disk B'], ['disk C','disk B'], [null,'disk B']]) {
  test('baseline catch-up preserves observation history: ' + JSON.stringify(history), {timeout:3000}, async t => {
    const f = await fixture(t);
    await f.publish([{message:'A error'}]);
    await f.save('disk B');
    const barrier = f.holdClose(1);
    const publishing = f.publish([{message:'B error'}]);
    await barrier.held;
    f.document.isDirty = true;
    for (const disk of history) {
      if (disk === null) await f.remove();
      else await f.save(disk);
      await f.session.restoreManifest(f.manifestUri);
    }
    await barrier.release(); await publishing;
    const accepted = history.every(disk => disk === 'disk B');
    assert.equal(f.session.cache.has(f.manifestUri.toString()), accepted);
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1), accepted ? [{message:'B error'}] : []);
  });
}

test('the project observer receives the exact manifest read for diagnostics, even across a delayed close',async t=>{
  const observations=[];
  const f=await fixture(t,folder=>contents=>observations.push({folder,contents}));
  const text='[project]\nname="demo"\n#'+'語'.repeat(24000)+'\nroot_namespace="Other"\n';
  await f.save(text);
  const barrier=f.holdClose(1),pending=f.session.restoreManifest(f.manifestUri);
  await barrier.held;
  try {
    await f.save(text.replace('Other','Demo'));
    assert.equal(observations.length,1);
    assert.equal(observations[0].folder,path.dirname(f.manifestUri.fsPath));
  } finally {await barrier.release();await pending;}
  assert.equal(await observations[0].contents,text);
});

for (const observed of [false, true]) {
  test('a hard-linked manifest retains saved diagnostics and restores them after discard: observer=' + observed, async t => {
    const observations = [];
    const f = await fixture(t,observed ? () => contents => {
      observations.push(Promise.resolve(contents).then(text => ({text}),error => ({error})));
    } : undefined);
    await f.linkManifest();
    const diagnostics = [{message:'saved manifest error'}];
    await f.publish(diagnostics);
    assert.deepEqual(f.shown.at(-1),diagnostics);
    f.document.isDirty = true;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1),[]);
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1),diagnostics);
    if (observed) {
      assert.equal(observations.length,4);
      for (const result of await Promise.all(observations)) {
        assert(result.error instanceof Error);
        assert.equal(result.text,undefined);
      }
    }
  });
}

for (const mode of ['replace','delete','hardlink','unchanged']) {
  test('restore diagnostics after opening the manifest, '+mode, async t => {
    let armed = false, links;
    const f = await fixture(t,undefined,async (manifest,file) => {
      if (!armed) return;
      armed = false;
      if (mode === 'replace') {
        await fs.promises.writeFile(manifest+'.tmp','valid B');
        await fs.promises.rename(manifest+'.tmp',manifest);
      }
      if (mode === 'delete') await fs.promises.unlink(manifest);
      if (mode === 'hardlink') await fs.promises.link(manifest,manifest+'.bak');
      links = (await file.stat()).nlink;
    });
    await f.publish([{message:'invalid A'}]);
    assert.equal(f.shown.at(-1).length,1);
    f.document.isDirty = true;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1),[]);
    armed = true;
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.equal(links,mode === 'hardlink' ? 2 : mode === 'unchanged' ? 1 : 0);
    assert.deepEqual(f.shown.at(-1),links ? [{message:'invalid A'}] : []);
  });
}

for (const mode of ['replace-linked','replace-during-read','symlink-during-read','change-during-read']) {
  test('restore rejects an obsolete or unstable manifest: ' + mode, async t => {
    let armed = false;
    const f = await fixture(t,undefined,async (manifest,file) => {
      if (!armed) return;
      armed = false;
      const replace = async () => {
        await fs.promises.writeFile(manifest+'.tmp','valid B');
        await fs.promises.rename(manifest+'.tmp',manifest);
      };
      if (mode === 'replace-linked') {
        await fs.promises.link(manifest,manifest+'.bak');
        await replace();
        assert.equal((await file.stat()).nlink,1);
      } else {
        const read = file.read.bind(file);
        let changed = false;
        file.read = async (...args) => {
          const result = await read(...args);
          if (!changed && result.bytesRead) {
            changed = true;
            if (mode === 'replace-during-read') await replace();
            else if (mode === 'symlink-during-read') {
              await fs.promises.rename(manifest,manifest+'.original');
              await fs.promises.symlink(manifest+'.original',manifest);
            } else await fs.promises.writeFile(manifest,'valid B!!');
          }
          return result;
        };
      }
    });
    await f.publish([{message:'invalid A'}]);
    assert.deepEqual(f.shown.at(-1),[{message:'invalid A'}]);
    f.document.isDirty = true;
    await f.session.restoreManifest(f.manifestUri);
    armed = true;
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1),[]);
    assert.equal(f.session.cache.has(f.manifestUri.toString()),false);
  });
}

for(const mode of ['touch','rewrite','change','unchanged']){
 test('discarding edits during a manifest read, '+mode,async t=>{
  let armed=false;
  const f=await fixture(t,undefined,async (file,fd)=>{
   if(!armed)return;
   armed=false;
   const read=fd.read.bind(fd);
   fd.read=async(...args)=>{
    fd.read=read;
    if(mode==='touch')fs.utimesSync(file,1700000000,1700000000);
    if(mode==='rewrite')fs.writeFileSync(file,'invalid A');
    if(mode==='change')fs.writeFileSync(file,'invalid B');
    return read(...args);
   };
  });
  const diagnostics=[{message:'A error'}];
  await f.publish(diagnostics);
  assert.deepEqual(f.shown.at(-1),diagnostics);
  f.document.isDirty=true;
  await f.session.restoreManifest(f.manifestUri);
  assert.deepEqual(f.shown.at(-1),[]);
  armed=true;
  f.document.isDirty=false;
  await f.session.restoreManifest(f.manifestUri);
  assert(!armed);
  assert.deepEqual(f.shown.at(-1),mode==='change'?[]:diagnostics);
 });
}

for (const observed of [false, true]) {
  test('timestamp churn on a hard-linked manifest restores diagnostics: observer=' + observed, async t => {
    const observations = [];
    let armed = false;
    const f = await fixture(t,observed ? () => contents => {
      observations.push(Promise.resolve(contents).then(text => ({text}),error => ({error})));
    } : undefined,async (manifest,file) => {
      if (!armed) return;
      armed = false;
      const read = file.read.bind(file);
      file.read = async (...args) => {
        file.read = read;
        await fs.promises.utimes(manifest,1700000000,1700000000);
        return read(...args);
      };
    });
    await f.linkManifest();
    const diagnostics = [{message:'saved manifest error'}];
    await f.publish(diagnostics);
    f.document.isDirty = true;
    await f.session.restoreManifest(f.manifestUri);
    armed = true;
    f.document.isDirty = false;
    await f.session.restoreManifest(f.manifestUri);
    assert.deepEqual(f.shown.at(-1),diagnostics);
    if (observed) {
      for (const result of await Promise.all(observations)) assert(result.error instanceof Error);
    }
  });
}

test('manifest retries retain every observed semantic entry after a reversal and expire old diagnostics', async t => {
  const original = '[project]\nname="demo"\nroot_namespace="Demo"\n';
  const changed = original.replace('Demo','Else');
  const observations = [];
  let armed = false, attempts = 0;
  const f = await fixture(t,() => contents => {
    observations.push(Promise.resolve(contents));
  },async (manifest,file) => {
    if (!armed) return;
    armed = false;
    const read = file.read.bind(file);
    file.read = async (...args) => {
      const result = await read(...args);
      if (result.bytesRead) {
        ++attempts;
        if (attempts === 1) await fs.promises.writeFile(manifest,changed);
        if (attempts === 2) await fs.promises.writeFile(manifest,original);
      }
      return result;
    };
  });
  await f.save(original);
  const diagnostics = [{message:'old entry error'}];
  await f.publish(diagnostics);
  f.document.isDirty = true;
  await f.session.restoreManifest(f.manifestUri);
  observations.length = 0;
  armed = true;
  f.document.isDirty = false;
  await f.session.restoreManifest(f.manifestUri);
  assert.equal(attempts,3);
  assert.deepEqual(await Promise.all(observations),[original,changed,original]);
  assert.deepEqual(f.shown.at(-1),[]);
  assert.equal(f.session.cache.has(f.manifestUri.toString()),false);
  await f.session.restoreManifest(f.manifestUri);
  assert.deepEqual(f.shown.at(-1),[]);
});

test('continuous timestamp churn exhausts a bounded manifest retry and reports observation failure', async t => {
  const observations = [];
  let armed = false, attempts = 0;
  const f = await fixture(t,() => contents => {
    observations.push(Promise.resolve(contents).then(text => ({text}),error => ({error})));
  },async (manifest,file) => {
    if (!armed) return;
    armed = false;
    const read = file.read.bind(file);
    file.read = async (...args) => {
      const result = await read(...args);
      if (result.bytesRead) {
        ++attempts;
        await fs.promises.utimes(manifest,1700000000 + attempts,1700000000 + attempts);
      }
      return result;
    };
  });
  await f.publish([{message:'old error'}]);
  observations.length = 0;
  armed = true;
  await f.session.restoreManifest(f.manifestUri);
  assert.equal(attempts,3);
  const results = await Promise.all(observations);
  assert.deepEqual(results.slice(0,3),[{text:'invalid A'},{text:'invalid A'},{text:'invalid A'}]);
  assert(results.at(-1).error instanceof Error);
  assert.deepEqual(f.shown.at(-1),[]);
  assert.equal(f.session.cache.has(f.manifestUri.toString()),false);
});

for (const operation of ['restore','publish']) {
  test('a superseded ' + operation + ' retry cannot invalidate newer manifest diagnostics', async t => {
    const held = deferred(), release = deferred();
    let armed = false;
    const f = await fixture(t,undefined,async (manifest,file) => {
      if (!armed) return;
      armed = false;
      const read = file.read.bind(file);
      file.read = async (...args) => {
        file.read = read;
        const result = await read(...args);
        await fs.promises.writeFile(manifest,'invalid B');
        held.resolve();
        await release.promise;
        return result;
      };
    });
    t.after(() => release.resolve());
    await f.publish([{message:'A error'}]);
    armed = true;
    const older = operation === 'restore' ? f.session.restoreManifest(f.manifestUri) : f.publish([{message:'older error'}]);
    await held.promise;
    const diagnostics = [{message:'B error'}];
    try {
      await f.publish(diagnostics);
      assert.deepEqual(f.shown.at(-1),diagnostics);
    } finally {release.resolve(); await older;}
    assert.deepEqual(f.shown.at(-1),diagnostics);
    assert.deepEqual(f.session.cache.get(f.manifestUri.toString()),diagnostics);
  });
}

test('an entry reversal during the final raw read clears displayed obsolete diagnostics before early return', async t => {
  const original = '[project]\nname="demo"\nroot_namespace="Demo"\n';
  const changed = original.replace('Demo','Else');
  let armed = false, attempts = 0;
  const f = await fixture(t,undefined,async (manifest,file) => {
    if (!armed) return;
    armed = false;
    const read = file.read.bind(file);
    file.read = async (...args) => {
      const result = await read(...args);
      if (result.bytesRead) {
        ++attempts;
        if (attempts === 1) await fs.promises.writeFile(manifest,changed);
        if (attempts === 2) await fs.promises.writeFile(manifest,original);
      }
      return result;
    };
  });
  await f.save(original);
  await f.publish([{message:'old error'}]);
  f.session.client.protocol2CodeConverter.asDiagnostics = async values => {armed = true; return values;};
  await f.publish([{message:'obsolete error'}]);
  assert.equal(attempts,3);
  assert.deepEqual(f.shown.at(-1),[]);
  assert.equal(f.session.cache.has(f.manifestUri.toString()),false);
});

test('a manifest change during the first raw read clears diagnostics for the earlier contents', async t => {
  let armed = false;
  const f = await fixture(t,undefined,async (manifest,file) => {
    if (!armed) return;
    armed = false;
    const read = file.read.bind(file);
    file.read = async (...args) => {
      file.read = read;
      const result = await read(...args);
      await fs.promises.writeFile(manifest,'invalid B');
      return result;
    };
  });
  await f.publish([{message:'A error'}]);
  armed = true;
  await f.publish([{message:'obsolete error'}]);
  assert(!armed);
  assert.deepEqual(f.shown.at(-1),[]);
  assert.equal(f.session.cache.has(f.manifestUri.toString()),false);
});

for(const mode of ['overwrite','same size','with event','after first read','rewrite','touch','unchanged','fresh result']){
 test('manifest at first diagnostic read, '+mode,async t=>{
  let armed=false;
  const initial='invalid A';
  const changed=mode==='same size'?'# saved B':'[project]\nname="demo"\nroot_namespace="Demo"\n';
  const f=await fixture(t,undefined,async(manifest,file)=>{
   if(!armed)return;
   armed=false;
   const read=file.read.bind(file);
   file.read=async(...args)=>{
    file.read=read;
    const early=mode==='after first read'?await read(...args):undefined;
    if(mode==='touch')fs.utimesSync(manifest,1700000000,1700000000);
    else if(mode==='rewrite')fs.writeFileSync(manifest,initial);
    else if(mode!=='unchanged')fs.writeFileSync(manifest,changed);
    if(mode==='with event')await f.session.restoreManifest(f.manifestUri);
    return early||read(...args);
   };
  });
  const previous=[{message:'prior A'}], next=[{message:'another error for A'}];
  await f.publish(previous);
  assert.deepEqual(f.shown.at(-1),previous);
  armed=true;
  await f.publish(next);
  assert(!armed);
  const retain=['rewrite','touch','unchanged'].includes(mode);
  assert.equal(fs.readFileSync(f.manifestUri.fsPath,'utf8'),retain?initial:changed);
  if(mode==='fresh result')await f.publish([]);
  await f.session.restoreManifest(f.manifestUri);
  assert.deepEqual(f.shown.at(-1),retain?next:[]);
  if(!retain&&mode!=='fresh result') assert(!f.session.cache.has(f.manifestUri.toString()));
 });
}

for (const anchor of ['no prior', 'restored']) {
  for (const mode of ['unchanged', 'touch', 'rewrite', 'overwrite']) {
    test('first diagnostic receipt with ' + anchor + ' evidence: ' + mode, async t => {
      let armed = false;
      const f = await fixture(t,undefined,async (manifest,file) => {
        if (!armed) return;
        armed = false;
        const read = file.read.bind(file);
        file.read = async (...args) => {
          file.read = read;
          if (mode === 'touch') await fs.promises.utimes(manifest,1700000000,1700000000);
          if (mode === 'rewrite') await fs.promises.writeFile(manifest,'invalid A');
          if (mode === 'overwrite') await fs.promises.writeFile(manifest,'invalid B');
          return read(...args);
        };
      });
      if (anchor === 'restored') await f.session.restoreManifest(f.manifestUri);
      const diagnostics = [{message:'first A error'}];
      armed = true;
      await f.publish(diagnostics);
      assert(!armed);
      const accepted = mode === 'unchanged' || (anchor === 'restored' && mode !== 'overwrite');
      assert.deepEqual(f.shown.at(-1),accepted ? diagnostics : []);
      assert.equal(f.session.cache.has(f.manifestUri.toString()),accepted);
      // A later stable receipt establishes its own baseline and catches up.
      const fresh = [{message:'fresh stable result'}];
      await f.publish(fresh);
      assert.deepEqual(f.shown.at(-1),fresh);
    });
  }
}

for (const timing of ['before open resolves', 'before first stat']) {
  for (const mode of ['first overwrite', 'cached overwrite', 'rewrite', 'touch', 'unchanged', 'earlier silent change', 'earlier silent reversal']) {
    test('receipt freshness ' + timing + ': ' + mode, async t => {
      let armed = false;
      const observations = [];
      const f = await fixture(t,() => contents => {
        observations.push(Promise.resolve(contents));
      },async (manifest,file) => {
        if (!armed) return;
        armed = false;
        const change = () => {
          if (mode.endsWith('overwrite')) fs.writeFileSync(manifest,'invalid B');
          if (mode === 'rewrite' || mode === 'earlier silent reversal') fs.writeFileSync(manifest,'invalid A');
          if (mode === 'touch') fs.utimesSync(manifest,1700000000,1700000000);
        };
        if (timing === 'before open resolves') change();
        else {
          const stat = file.stat.bind(file);
          file.stat = (...args) => {
            file.stat = stat;
            change();
            return stat(...args);
          };
        }
      });
      if (!['first overwrite','unchanged'].includes(mode)) await f.publish([{message:'prior A'}]);
      if (mode.startsWith('earlier silent')) await f.save('invalid B');
      observations.length = 0;
      armed = true;
      const diagnostics = [{message:'receipt result'}];
      await f.publish(diagnostics);
      assert(!armed);
      const accepted = !mode.endsWith('overwrite') && mode !== 'earlier silent reversal';
      assert.deepEqual(f.shown.at(-1),accepted ? diagnostics : []);
      assert.equal(f.session.cache.has(f.manifestUri.toString()),accepted);
      // Rejected diagnostics must still expose the exact read to command tracking.
      assert.equal((await Promise.all(observations))[0],
        mode.endsWith('overwrite') || mode === 'earlier silent change' ? 'invalid B' : 'invalid A');
      const fresh = [{message:'fresh result'}];
      await f.publish(fresh);
      assert.deepEqual(f.shown.at(-1),fresh);
    });
  }
}
