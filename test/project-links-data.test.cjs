const {test} = require('node:test');
const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const Module = require('node:module');
const source = buildSync({entryPoints:['src/projectLinkData.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const mod = new Module('project-link-data');mod._compile(source,'project-link-data.cjs');
const {sourceSpan,parseCompilerDiagnostics,compilerEscape,fragments,cells} = mod.exports;
const span = (s,a,b,l,c) => sourceSpan(Buffer.from(s),a,b,l,c);
test('scalar columns and UTF-16 positions differ for non-BMP and retain tabs and combining marks',()=>{
 const text='first\nsecond\n'+ 'a'.repeat(100)+'語😀\t́1';
 const start=Buffer.byteLength(text.slice(0,-1));
 const location=span(text,start,start+1,3,105);
 assert.deepEqual(location,{start:{line:2,character:105},end:{line:2,character:106},selected:'1'});
 assert.equal(span(text,start,start+1,3,104),undefined);
});
test('strict byte boundaries reject continuation bytes, reversal, overflow, and invalid UTF-8',()=>{
 for(const [a,b] of [[1,4],[0,1],[4,0],[-1,4],[0,5]]) assert.equal(span('😀',a,b,1,1),undefined);
 assert.equal(sourceSpan(Buffer.from([0xff]),0,1,1,1),undefined);
 assert.equal(sourceSpan(Buffer.from('a'),NaN,1,1,1),undefined);
 assert.equal(sourceSpan(Buffer.from('a'),0,1,1.1,1),undefined);
});
test('LF, whole CRLF, and EOF cursor are exact; CRLF middle is never rounded',()=>{
 assert.deepEqual(span('a\nb',1,2,1,2),{start:{line:0,character:1},end:{line:1,character:0},selected:'\n'});
 assert.deepEqual(span('a\r\nb',1,3,1,2),{start:{line:0,character:1},end:{line:1,character:0},selected:'\r\n'});
 assert.equal(span('a\r\nb',1,2,1,2),undefined);
 assert.equal(span('a\r\nb',2,3,1,3),undefined);
 assert.deepEqual(span('a\r\nb',4,4,2,2),{start:{line:1,character:1},end:{line:1,character:1},selected:''});
});
test('a BOM cannot masquerade as the first visible character',()=>{
 assert.equal(span('\uFEFFa',0,3,1,1),undefined);
 assert.equal(span('\uFEFFa',0,0,1,1),undefined);
 assert.deepEqual(span('\uFEFFa',3,4,1,2),{start:{line:0,character:0},end:{line:0,character:1},selected:'a'});
});
test('compiler escapes are identical to one_line for paths and messages',()=>{
 assert.equal(compilerEscape('src/a\\b\n\r\t\x7f\u2028😀.mgn'),'src/a\\\\b\\n\\r\\u0009\\u007F\\u2028😀.mgn');
 const file='src/a\nb.mgn',inputs=new Map([[file,Buffer.from('😀x')]]);
 const stderr='mgn: '+compilerEscape(file)+':1:2: type: escaped \\n \\u0009 [bytes 4,5)\n';
 const result=parseCompilerDiagnostics(stderr,inputs);
 assert.equal(result.length,1);assert.equal(result[0].file,file);
 assert.equal(result[0].message,'escaped \n \t');
});
test('main and related locations have separate source ranges',()=>{
 const inputs=new Map([['src/a.mgn',Buffer.from('ab')],['src/b.mgn',Buffer.from('c')]]);
 const result=parseCompilerDiagnostics('mgn: src/a.mgn:1:2: semantic: duplicate [bytes 1,2)\nsrc/b.mgn:1:1: semantic: previous [bytes 0,1)\n',inputs);
 assert.equal(result.length,2);assert.equal(result[1].related,true);
 assert.equal(result[1].span.selected,'c');
});
test('only exact raw compiler output is accepted; no control-normalized searching',()=>{
 const inputs=new Map([['src/a.mgn',Buffer.from('a')]]);
 const line='mgn: src/a.mgn:1:1: type: bad [bytes 0,1)\n';
 for(const raw of [line.trimEnd(),'text\n'+line,'\x1b[31m'+line,line.replace('\n','\r\n'),line+'user output\n',
   line.replace('type:','assertion:'),line.replace('type:','test:'),line.replace('src/a.mgn','../src/a.mgn'),
   line.replace('src/a.mgn','file:///src/a.mgn'),line.replace('1:1','01:1'),line.replace('bad','bad\\q'),
   line.replace('[bytes 0,1)','[bytes 0,1) (read / failed)')]) {
   assert.deepEqual(parseCompilerDiagnostics(raw,inputs),[],JSON.stringify(raw));
 }
 assert.equal(parseCompilerDiagnostics(line,inputs).length,1);
});
test('unknown source, wrong scalar coordinate, and nonselectable ranges get no links',()=>{
 const inputs=new Map([['src/a.mgn',Buffer.from('😀')]]);
 for(const line of ['src/other.mgn:1:1: type: bad [bytes 0,4)',
   'src/a.mgn:1:2: type: bad [bytes 0,4)','src/a.mgn:1:1: type: bad [bytes 0,1)']) {
   assert.deepEqual(parseCompilerDiagnostics('mgn: '+line+'\n',inputs),[]);
 }
});
test('invalid related ranges do not erase a valid main diagnostic',()=>{
 const inputs=new Map([['src/a.mgn',Buffer.from('a')]]);
 const lines='mgn: src/a.mgn:1:1: type: main [bytes 0,1)\nsrc/a.mgn:1:1: type: unknown [bytes 0,7)\n';
 assert.equal(parseCompilerDiagnostics(lines,inputs).length,1);
});
test('wide short and long rows satisfy both limits with bracket-covered trailing text',()=>{
 for(const cols of [40,80,140,1200]) {
  const value='語😀é '.repeat(1500)+': ';
  const result=fragments('Mop.1.1pm.',value,cols);
  assert.equal(result.ascii,false);
  assert(result.rows.length>1);
  for(const row of result.rows) {
   assert(row.text.length<=960);
   assert(cells(row.text)<=cols-2);
   assert.equal(row.text.slice(row.startIndex,row.startIndex+row.length).at(-1),']');
   assert.equal(row.text[row.startIndex],'[');
   assert(!/[\uD800-\uDBFF]$/.test(row.text.slice(0,-1)));
  }
 }
});
test('an oversized grapheme splits at scalar boundaries without losing any source text',()=>{
 const value='a'+'́'.repeat(5000)+'😀';
 const result=fragments('M1.',value,30);
 const reconstructed=result.rows.map(row=>row.text.slice(row.startIndex+1,-1)).join('');
 assert.equal(reconstructed,value);
 for(const row of result.rows) assert(row.cells<=28 && row.text.length<=960);
});
test('narrow fallback contains no spaces in linked payload and preserves complete scalar escapes',()=>{
 for(const cols of [1,2,5,12,20]) {
  const result=fragments('Moperation.1.', '語😀 :\\'.repeat(500),cols);
  assert.equal(result.ascii,true);
  for(const row of result.rows) {
   assert(row.text.length<=960);
   assert(/^[\x21-\x7e]+$/.test(row.text));
   const payload=row.text.slice(row.startIndex+1).replace(/\]+$/,'');
   assert(!payload.includes(' '));
   assert(!/\\u\{[^}]*$/.test(payload));
   if(cols>1) assert.notEqual(row.text.length%cols,cols-1);
  }
 }
});

test('literal backslashes and punctuation in a Unix source filename are matched without unescaping a URI',()=>{
 if(process.platform==='win32')return;
 const file='src/a\\b:1:2.mgn';
 const result=parseCompilerDiagnostics('mgn: '+compilerEscape(file)+':1:1: type: value [bytes 0,1)\n',new Map([[file,Buffer.from('x')]]));
 assert.equal(result.length,1);assert.equal(result[0].file,file);
});
