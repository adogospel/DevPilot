import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

for (const phase of process.argv.slice(2)) {
  assert.match(phase, /^[a-z]+$/u);
  assert.equal(await readFile(join('proof', phase + '.txt'), 'utf8'), 'verified ' + phase + '\n');
}
