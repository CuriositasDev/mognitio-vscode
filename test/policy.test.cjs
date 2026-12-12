const {test} = require('node:test');
const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const Module = require('node:module');
const text = buildSync({entryPoints:['src/policy.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const mod = new Module('policy'); mod._compile(text, 'policy.cjs');
const p = mod.exports;
const good = () => ({positionEncoding:'utf-16',textDocumentSync:{openClose:true,change:1,save:{includeText:false}},
  semanticTokensProvider:{full:true,legend:{tokenTypes:['type'],tokenModifiers:[]}}});
const result = (version, experimental) => ({serverInfo:{name:'mognitio-lsp',version},
  capabilities:{...good(),...(experimental === undefined ? {} : {experimental})}});
test('formal version parsing admits future majors without numeric precision loss', () => {
  for (const value of ['0.15.0','0.15.1','1.0.0','1.9.0','1.10.0','2.0.0','999999999999999999999.0.0']) {
    assert.equal(p.compatibleVersion(value), true, value);
  }
});
test('development and malformed identities cannot enter the production handshake', () => {
  for (const value of ['1.0.0-dev.0','1.0.0+wrong','2.0.0-beta','1.1.0-rc.1','1.1.0-dev.0+g1',
    '1.00.0','01.0.0','1.01.0','1.1.00','v1.1.0','1.1.0\n',' 1.1.0','1.1.0 ',
    '0.15.00','0.15.0\r','',null,undefined,110,{}]) assert.equal(p.compatibleVersion(value), false, String(value));
});
test('absent declarations use only the fixed legacy migration versions', () => {
  for (const version of ['0.15.0','0.15.1','0.15.999999999999999999999',...Array.from({length:10},(_,i)=>`1.${i}.0`)]) {
    assert.deepEqual(p.compatibility(result(version),version),{accepted:true,basis:'legacy migration version'});
  }
  for (const version of ['0.16.0','1.0.1','1.9.1','1.10.0','2.0.0','999999999999999999999.0.0']) {
    assert.equal(p.compatibility(result(version),version).accepted,false,version);
  }
  for (const experimental of [{},{other:true},{mognitio:{other:1}}]) {
    assert.equal(p.compatibility(result('1.9.0',experimental),'1.9.0').accepted,true);
    assert.equal(p.compatibility(result('2.0.0',experimental),'2.0.0').accepted,false);
  }
});
test('valid profile 1 declarations cross language majors', () => {
  for (const version of ['0.16.0','1.0.1','1.10.0','2.0.0','999999999999999999999.0.0']) {
    for (const editorProfiles of [[1],[2,1],[1,2147483647]]) {
      assert.deepEqual(p.compatibility(result(version,{mognitio:{editorProfiles}}),version),{accepted:true,basis:'editor profile 1'});
    }
  }
});
test('invalid or unsupported declarations never fall back to migration compatibility', () => {
  const invalid = [[2],[],[1,1],[0,1],[-1,1],[1.5,1],[2147483648,1],['1'],null,{},1,'1',true];
  for (const version of ['1.9.0','2.0.0']) for (const editorProfiles of invalid) {
    assert.equal(p.compatibility(result(version,{mognitio:{editorProfiles}}),version).accepted,false,JSON.stringify(editorProfiles));
  }
  for (const experimental of [null,[],1,'1',true,{mognitio:null},{mognitio:[]},{mognitio:1},{mognitio:'invalid'}]) {
    assert.equal(p.compatibility(result('1.9.0',experimental),'1.9.0').accepted,false,JSON.stringify(experimental));
  }
});
test('name, probe identity and all mandatory standard capabilities are independently checked', () => {
  const r=result('1.9.0');
  for (const serverInfo of [undefined,{name:'other',version:'1.9.0'},{name:'mognitio-lsp',version:'1.9.1'},{}]) {
    assert.equal(p.compatibility({...r,serverInfo},'1.9.0').accepted,false);
  }
  const mutations = [c=>delete c.positionEncoding,c=>c.positionEncoding='utf-8',c=>c.textDocumentSync=1,
    c=>c.textDocumentSync.openClose=false,c=>c.textDocumentSync.change=2,c=>delete c.textDocumentSync.save,
    c=>c.textDocumentSync.save=false,c=>c.textDocumentSync.save=null,c=>c.textDocumentSync.save=[],
    c=>c.textDocumentSync.save={includeText:true},c=>c.textDocumentSync.save={includeText:1},
    c=>delete c.semanticTokensProvider,c=>delete c.semanticTokensProvider.legend,
    c=>c.semanticTokensProvider.legend.tokenTypes=[1],c=>c.semanticTokensProvider.legend.tokenModifiers=[null],
    c=>c.semanticTokensProvider.legend.tokenModifiers='readonly'];
  for (const mutate of mutations) {
    const capabilities=good();mutate(capabilities);
    assert.equal(p.compatibleCapabilities(capabilities),false,String(mutate));
    assert.equal(p.compatibility({...r,capabilities},'1.9.0').accepted,false,String(mutate));
  }
  for (const save of [true,{}, {includeText:false}]) assert(p.compatibleCapabilities({...good(),textDocumentSync:{openClose:true,change:1,save}}));
});
test('full object forms are accepted but malformed and range-only providers are rejected', () => {
  for (const full of [true,{}, {delta:true}, {delta:false}, {future:'ignored'}]) {
    const c=good();Object.assign(c.semanticTokensProvider,{full,range:true,documentSelector:[{language:'other'}]});c.hoverProvider=true;
    assert(p.compatibleCapabilities(c));
    assert.deepEqual(p.selectedCapabilities(c),good());
  }
  for (const full of [undefined,false,null,[],1,'true',{delta:1},{delta:null}]) {
    const c=good();Object.assign(c.semanticTokensProvider,{full,range:true});assert(!p.compatibleCapabilities(c),JSON.stringify(full));
  }
});
test('outgoing capabilities expose only protected synchronization, push diagnostics and full tokens', () => {
  const original={textDocument:{semanticTokens:{tokenTypes:['keyword'],tokenModifiers:['readonly'],requests:{range:true,full:{delta:true}},dynamicRegistration:true},hover:{}},workspace:{applyEdit:true}};
  const c=p.selectedClientCapabilities(original);
  assert.deepEqual(c.textDocument.semanticTokens.requests,{full:true});
  assert.deepEqual(c.textDocument.semanticTokens.tokenTypes,['keyword']);
  assert.deepEqual(c.textDocument.semanticTokens.tokenModifiers,['readonly']);
  assert.deepEqual(c.general.positionEncodings,['utf-16']);
  assert.deepEqual(Object.keys(c.textDocument).sort(),['publishDiagnostics','semanticTokens','synchronization']);
  assert.deepEqual(c.workspace,{semanticTokens:{refreshSupport:true}});
  assert(!JSON.stringify(c).includes('dynamicRegistration'));
});
test('development identities require exact match and retain profile and capability checks', () => {
  const expected='2.0.0-beta';
  assert(p.compatibleVersion(expected,expected));
  assert(p.compatibility(result(expected,{mognitio:{editorProfiles:[1]}}),expected,expected).accepted);
  assert(!p.compatibility(result(expected),expected,expected).accepted);
  assert(p.compatibility(result('1.1.0-dev.0'), '1.1.0-dev.0', '1.1.0-dev.0').accepted);
  assert(!p.compatibility(result(expected,{mognitio:{editorProfiles:[2]}}),expected,expected).accepted);
  for (const version of ['2.0.0-beta.1','2.0.0','1.9.0']) assert(!p.compatibility(result(version),version,expected).accepted);
});
test('all overlap members are rejected; independent source roots remain', () => {
  assert.deepEqual([...p.conflicts(['/a/src','/a/src/nested/src','/other/src','/a/src'])].sort(),[0,1,3]);
  assert.deepEqual([...p.conflicts(['/a/src','/a/nested/src'])],[]);
});
