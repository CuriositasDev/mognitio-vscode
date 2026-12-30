const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('project artifacts pin distributions and preserve publication boundaries', {
  skip: process.platform !== 'linux',
  timeout: 30000,
}, () => {
  const result = spawnSync('python3', ['-B', path.join(__dirname, 'artifacts.test.py')], {
    encoding: 'utf8',
    timeout: 25000,
    maxBuffer: 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
