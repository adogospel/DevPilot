import assert from 'node:assert/strict';
import { toFahrenheit } from './convert.mjs';

switch (process.argv[2]) {
  case 'contract':
    assert.equal(typeof toFahrenheit, 'function');
    break;
  case 'conversion':
    assert.equal(toFahrenheit(0), 32);
    assert.equal(toFahrenheit(100), 212);
    assert.equal(toFahrenheit(-40), -40);
    break;
  case 'invalid-input':
    for (const invalid of ['32', NaN, Infinity, null, undefined]) {
      assert.throws(() => toFahrenheit(invalid), TypeError);
    }
    break;
  default:
    throw new Error('Unknown validation case.');
}
