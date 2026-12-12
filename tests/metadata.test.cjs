const assert = require('node:assert/strict');
const { test } = require('node:test');

test('a version must be a single directive with its value on the same line', async () => {
  const { readVersion } = await import('../scripts/build.mjs');
  const valid = '// @version 1.2.3\n';
  assert.equal(readVersion('//\t@version\t1.2.3\r\n'), '1.2.3');
  for (const invalid of [
    '// @version\n1.2.3\n',
    valid + '// @version\n',
    valid + '// @version 1.2.4 extra\n',
    '// @version 1.2.2\n  ' + valid,
  ]) assert.throws(() => readVersion(invalid), /one @version/);
});
