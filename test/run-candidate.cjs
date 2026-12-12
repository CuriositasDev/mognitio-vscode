// Run after packaging. Supply the native payload directory, its independently
// recorded payload.json SHA-256, and the production VSIX on the command line.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const [directory, expected, vsix] = process.argv.slice(2);
assert(directory && /^[0-9a-f]{64}$/.test(expected) && vsix);
const root = fs.realpathSync(directory);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = fs.readFileSync(path.join(root, 'payload.json'));
assert.equal(hash(manifest), expected, 'Unexpected candidate manifest');
const {identity, files} = JSON.parse(manifest);
assert.equal(identity.version, '2.0.0-beta');
for (const [file, record] of Object.entries(files)) {
  const target = path.resolve(root, file);
  assert(target.startsWith(root + path.sep) && fs.realpathSync(target) === target && fs.statSync(target).isFile());
  assert.equal(hash(fs.readFileSync(target)), record.sha256, file);
}
const server = path.join(root, 'bin/mognitio-lsp');
const pinned = path.join(root, 'identity.json');
assert(files['bin/mognitio-lsp'] && files['identity.json'] && files['runtime/compiler']);
assert.deepEqual(JSON.parse(fs.readFileSync(pinned)), identity);
assert.equal(execFileSync(server, ['--version'], {encoding: 'utf8'}), 'mognitio-lsp ' + identity.version + '\n');
const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('MOGNITIO_')));
function run(script, args, env) {
  execFileSync(process.execPath, [path.join(__dirname, script), ...args], {env: {...base, ...env}, stdio: 'inherit'});
}
run('run-compatibility.cjs', [], {MOGNITIO_TEST_VSIX: path.resolve(vsix), MOGNITIO_TEST_REJECT_CANDIDATE: server});
run('live-server.cjs', [server], {MOGNITIO_LIVE_EXPECTED_VERSION: identity.version});
run('run.cjs', [], {MOGNITIO_TEST_SERVER: server, MOGNITIO_EXPECTED_IDENTITY: pinned});
console.log('PASS isolated candidate', identity.version, identity.build, expected);
